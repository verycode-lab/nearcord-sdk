import CryptoKit
import Foundation
import Network
import XCTest

@testable import NearcordSDK

/// Network.framework performs a real HTTP upgrade, WebSocket masking and TCP I/O on loopback.
private final class UpgradeHeaders: @unchecked Sendable {
    let lock = NSLock()
    var values: [String: String] = [:]
}

final class LoopbackListener: @unchecked Sendable {
    private let queue = DispatchQueue(label: "nearcord.test.relay")
    private let listener: NWListener
    private let lock = NSLock()
    private var connections: [NWConnection] = []

    init(accept: @escaping @Sendable (LoopbackSocket, [String: String]) async -> Void) throws {
        let options = NWProtocolWebSocket.Options()
        options.autoReplyPing = true
        options.maximumMessageSize = 262_144
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let upgrade = UpgradeHeaders()
        options.setClientRequestHandler(queue) { _, fields in
            upgrade.lock.withLock {
                upgrade.values = Dictionary(
                    fields.map { ($0.name.lowercased(), $0.value) }, uniquingKeysWith: { _, b in b })
            }
            return NWProtocolWebSocket.Response(status: .accept, subprotocol: nil)
        }
        params.defaultProtocolStack.applicationProtocols.insert(options, at: 0)
        listener = try NWListener(using: params)
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else {
                connection.cancel()
                return
            }
            self.lock.withLock { self.connections.append(connection) }
            connection.stateUpdateHandler = { [weak connection] state in
                guard case .ready = state, let connection else { return }
                let fields = upgrade.lock.withLock { upgrade.values }
                Task { await accept(LoopbackSocket(connection: connection), fields) }
            }
            connection.start(queue: self.queue)
        }
    }

    func start() async throws -> URL {
        try await withCheckedThrowingContinuation { output in
            listener.stateUpdateHandler = { [weak listener] state in
                switch state {
                case .ready:
                    guard let listener, let port = listener.port else { return }
                    listener.stateUpdateHandler = nil
                    output.resume(returning: URL(string: "ws://127.0.0.1:" + String(port.rawValue) + "/v2/client")!)
                case .failed(let error):
                    listener?.stateUpdateHandler = nil
                    output.resume(throwing: error)
                default: break
                }
            }
            listener.start(queue: queue)
        }
    }

    func close() {
        listener.cancel()
        lock.withLock {
            for connection in connections { connection.cancel() }
            connections.removeAll()
        }
    }
}

struct LoopbackSocket: Sendable {
    let connection: NWConnection

    func send(_ bytes: Data, opcode: NWProtocolWebSocket.Opcode = .binary, close: UInt16? = nil) async throws {
        let metadata = NWProtocolWebSocket.Metadata(opcode: opcode)
        if let close { metadata.closeCode = try .init(rawValue: close) }
        let context = NWConnection.ContentContext(identifier: "relay", metadata: [metadata])
        try await withCheckedThrowingContinuation { (reply: CheckedContinuation<Void, any Error>) in
            connection.send(
                content: bytes, contentContext: context, isComplete: true,
                completion: .contentProcessed {
                    if let error = $0 { reply.resume(throwing: error) } else { reply.resume() }
                })
        }
    }

    func json(_ object: JSONObject) async throws {
        try await send(JSONEncoder().encode(object), opcode: .text)
    }

    func receive() async throws -> Data {
        try await withCheckedThrowingContinuation { result in
            connection.receiveMessage { bytes, context, _, error in
                if let error {
                    result.resume(throwing: error)
                    return
                }
                let metadata =
                    context?.protocolMetadata(definition: NWProtocolWebSocket.definition)
                    as? NWProtocolWebSocket.Metadata
                guard metadata?.opcode == .binary, let bytes else {
                    result.resume(throwing: URLError(.networkConnectionLost))
                    return
                }
                result.resume(returning: bytes)
            }
        }
    }
}

/// A scripted server which retains the real Rust session across transport reconnects.
actor LoopbackRelay {
    let bridge: (secretKey: Data, publicKey: Data)
    let device: (secretKey: Data, publicKey: Data)
    let sid = UUID().uuidString.lowercased()
    let token = String(repeating: "A", count: 43)
    let testsExpiry: Bool
    typealias Dispatcher = @Sendable (String, JSONObject, String?) async throws -> JSONObject
    let dispatcher: Dispatcher?
    var fresh = 0
    var resumes = 0
    var peak = 0
    var requestHeads = 0
    var sas: String?
    var headers: [[String: String]] = []
    var body = Data()
    let event: JSONObject = ["type": "diff_updated", "diff": .string(String(repeating: "d", count: 86_000))]

    private var clientSeq: UInt64 = 0
    private var serverSeq: UInt64 = 0
    private var pendingBytes = 0
    private var ackTimer: Task<Void, Never>?
    private var crypto: PqClientSession?
    private var current: NWConnection?
    private var didDropUpload = false
    private var cutAt: UInt64?
    private var split: (UInt32, Data)?
    private var expirySent = false
    private var replies: [UInt64: Data] = [:]

    init(expiry: Bool = false, bridgeIdentity: (secretKey: Data, publicKey: Data)? = nil, dispatcher: Dispatcher? = nil)
        throws
    {
        bridge = try bridgeIdentity ?? NearcordProto.generateIdentity()
        device = try NearcordProto.generateIdentity()
        testsExpiry = expiry
        self.dispatcher = dispatcher
    }

    func makeTransport(_ url: URL, lan: Bool = false, onRoute: @escaping @Sendable (JSONObject) -> Void = { _ in })
        throws -> RelayV2Transport
    {
        try RelayV2Transport(
            endpoint: url, appId: "test.nearcord", bundleId: "test.bundle",
            bridgeId: NearcordProto.bridgeID(publicKey: bridge.publicKey),
            bridgePublicKey: bridge.publicKey, deviceSecret: device.secretKey, devicePublicKey: device.publicKey,
            grant: nil, authorization: nil, lan: lan, allowLoopbackTests: true, onRouteHint: onRoute)
    }

    func serve(_ ws: LoopbackSocket, headers h: [String: String]) async {
        current = ws.connection
        headers.append(h)
        do {
            let resume = h["x-nearcord-session"] != nil
            if resume {
                resumes += 1
                XCTAssertEqual(h["x-nearcord-session"], sid)
                XCTAssertEqual(h["x-nearcord-resume-token"], token)
                if testsExpiry, !expirySent {
                    expirySent = true
                    // Notify exactly as the production relay, with both a text control and matching close.
                    try await ws.json(["type": "error", "code": "session_expired"])
                    try await ws.send(Data("session_expired".utf8), opcode: .close, close: 4410)
                    return
                }
            } else {
                fresh += 1
                clientSeq = 0
                serverSeq = 0
                pendingBytes = 0
                replies.removeAll()
                crypto?.close()
            }
            let cursor = UInt64(h["x-nearcord-last-seq"] ?? "0")!
            try await ws.json([
                "type": "session_ready", "sessionId": .string(sid), "resumeToken": .string(token),
                "resumed": .bool(resume), "lastClientSeq": .integer(Int64(clientSeq)),
                "lastBridgeSeq": .integer(Int64(serverSeq)),
            ])
            if resume {
                for seq in replies.keys.sorted() where seq > cursor { try await ws.send(replies[seq]!) }
                if let (id, tail) = split {
                    split = nil
                    try await outgoing(ws, type: 0x23, id: id, meta: 3, bytes: tail)
                    try await end(ws, id)
                }
                try await ack(ws)
            } else {
                let hello = try NearcordProto.decodeClientFrame(try await ws.receive())
                XCTAssertEqual(hello.flags, 0)
                XCTAssertEqual(hello.payload.count, 3233)
                let peer = try PqClientSession.serverAccept(clientHello: hello.payload, secretKey: bridge.secretKey)
                crypto = peer.session
                if dispatcher == nil { XCTAssertEqual(peer.devicePublicKey, device.publicKey) }
                try await ws.send(NearcordProto.encodeClientFrame(flags: 0, seq: 0, payload: peer.hello))
                let finish = try NearcordProto.decodeClientFrame(try await ws.receive())
                XCTAssertEqual(finish.payload.count, 3422)
                _ = try peer.session.serverFinalize(clientFinish: finish.payload)
                sas = try peer.session.sasCode()
            }
            var requestPath = ""
            var authorization: String?
            while true {
                let wire = try await ws.receive()
                let frame = try NearcordProto.decodeClientFrame(wire)
                if frame.flags == 4 {
                    if cutAt == frame.seq {
                        cutAt = nil
                        ws.connection.forceCancel()
                        return
                    }
                    continue
                }
                XCTAssertEqual(frame.flags, 1)
                guard let plain = try crypto!.open(flags: frame.flags, seq: frame.seq, payload: frame.payload) else {
                    continue
                }
                XCTAssertEqual(frame.seq, clientSeq + 1)
                clientSeq = frame.seq
                pendingBytes += wire.count
                peak = max(peak, pendingBytes)
                XCTAssertLessThanOrEqual(pendingBytes, 1_048_576)
                let mux = try NearcordProto.decodeMuxFrame(plain)
                if mux.type == 0x10 {
                    requestHeads += 1
                    let count = Int(mux.body[0]) * 256 + Int(mux.body[1])
                    let pos = count + 2
                    let length = Int(mux.body[pos]) * 256 + Int(mux.body[pos + 1])
                    requestPath = String(decoding: mux.body[2..<pos], as: UTF8.self)
                    let requestHeaders = try muxObject(Data(mux.body[(pos + 2)..<(pos + 2 + length)]))
                    authorization = requestHeaders["authorization"]?.string
                    body = Data(mux.body.dropFirst(pos + 2 + length))
                } else if mux.type == 0x11 {
                    body.append(mux.body)
                }
                if testsExpiry, !expirySent {
                    ws.connection.forceCancel()
                    return
                }
                if dispatcher == nil, !testsExpiry, !didDropUpload, clientSeq == 25 {
                    didDropUpload = true
                    ackTimer?.cancel()
                    ackTimer = nil
                    ws.connection.forceCancel()
                    return
                }
                if ackTimer == nil {
                    // Withhold ACK while continuing to receive. An unbounded sender would overflow here.
                    ackTimer = Task {
                        do {
                            try await Task.sleep(for: .milliseconds(90))
                            try await ack(ws)
                        } catch {}
                    }
                }
                if mux.meta & 2 != 0 {
                    if let dispatcher {
                        let reply = try await dispatcher(requestPath, try muxObject(body), authorization)
                        try await outgoing(
                            ws, type: 0x20, id: mux.requestID, meta: 0x8000 | 200, bytes: JSONEncoder().encode(reply))
                    } else if testsExpiry {
                        try await outgoing(
                            ws, type: 0x20, id: mux.requestID, meta: 0x8000 | 200, bytes: Data("{}".utf8))
                    } else {
                        try await outgoing(
                            ws, type: 0x30, id: 0, meta: 0, bytes: Data(#"{"lastLanEndpoint":"192.168.0.5:7799"}"#.utf8)
                        )
                        try await outgoing(ws, type: 0x22, id: mux.requestID, meta: 200, bytes: Data())
                        try await outgoing(ws, type: 0x23, id: mux.requestID, meta: 0, bytes: Data("one".utf8))
                        let bytes = try JSONEncoder().encode(event)
                        split = (mux.requestID, Data(bytes.dropFirst(65_529)))
                        cutAt = serverSeq + 1
                        try await outgoing(
                            ws, type: 0x23, id: mux.requestID, meta: 2, bytes: Data(bytes.prefix(65_529)))
                    }
                }
            }
        } catch { ws.connection.cancel() }
    }

    func revokeActive(bearer: String) async throws {
        let connection = try XCTUnwrap(current)
        let ws = LoopbackSocket(connection: connection)
        try await outgoing(ws, type: 0x31, id: 0, meta: 0, bytes: Data(SHA256.hash(data: Data(bearer.utf8))))
        try await ws.json(["type": "error", "code": "pairing_revoked"])
        try await ws.send(Data("pairing_revoked".utf8), opcode: .close, close: 4403)
    }

    private func ack(_ ws: LoopbackSocket) async throws {
        guard current === ws.connection, clientSeq > 0 else { return }
        ackTimer = nil
        pendingBytes = 0
        try await ws.send(NearcordProto.encodeClientFrame(flags: 4, seq: clientSeq, payload: Data()))
    }

    private func end(_ ws: LoopbackSocket, _ id: UInt32) async throws {
        try await outgoing(
            ws, type: 0x24, id: id, meta: 0x8000 | 200, bytes: Data(#"{"type":"done","reply":"final"}"#.utf8))
    }

    private func outgoing(_ ws: LoopbackSocket, type: UInt8, id: UInt32, meta: UInt16, bytes: Data) async throws {
        serverSeq += 1
        let plain = try NearcordProto.encodeMuxFrame(type: type, requestID: id, meta: meta, body: bytes)
        let wire = try NearcordProto.encodeClientFrame(
            flags: 1, seq: serverSeq, payload: crypto!.seal(flags: 1, seq: serverSeq, payload: plain))
        replies[serverSeq] = wire
        try await ws.send(wire)
    }
}
