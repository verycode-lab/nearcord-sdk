import CryptoKit
import Foundation
import XCTest

@testable import NearcordSDK

/// Unlike a cable pull, a WebSocket close on the original connection tells Relay to
/// destroy its session. Detect a premature close during an initiated network migration.
private actor ControllableRelay {
    let identity = try! NearcordProto.generateIdentity()
    let sid = UUID().uuidString.lowercased()
    let token = String(repeating: "A", count: 43)
    private var current: LoopbackSocket?
    private var crypto: PqClientSession?
    private var clientSeq: UInt64 = 0
    private var serverSeq: UInt64 = 0
    private(set) var ready = false
    private(set) var resumes = 0
    private(set) var requests = 0
    private(set) var closedBeforeReplacement = false

    func control(_ message: JSONObject) async throws {
        guard let current, ready else { throw URLError(.notConnectedToInternet) }
        try await current.json(message)
    }

    func revoke(_ bearer: String) async throws {
        let session = try XCTUnwrap(crypto)
        let digest = Data(SHA256.hash(data: Data(bearer.utf8)))
        let notice = try NearcordProto.encodeMuxFrame(type: 0x31, requestID: 0, meta: 0, body: digest)
        serverSeq += 1
        let payload = try session.seal(flags: 1, seq: serverSeq, payload: notice)
        try await current?.send(NearcordProto.encodeClientFrame(flags: 1, seq: serverSeq, payload: payload))
    }

    func serve(_ ws: LoopbackSocket, headers: [String: String]) async {
        let resume = headers["x-nearcord-session"] != nil
        if resume { resumes += 1 }
        current = ws
        do {
            try await ws.json([
                "type": "session_ready", "sessionId": .string(sid), "resumeToken": .string(token),
                "resumed": .bool(resume), "lastBridgeSeq": .integer(Int64(serverSeq)),
                "lastClientSeq": .integer(Int64(clientSeq)),
            ])
            if !resume {
                let frame = try NearcordProto.decodeClientFrame(try await ws.receive())
                let handshake = try PqClientSession.serverAccept(
                    clientHello: frame.payload, secretKey: identity.secretKey)
                crypto = handshake.session
                try await ws.send(NearcordProto.encodeClientFrame(flags: 0, seq: 0, payload: handshake.hello))
                let final = try NearcordProto.decodeClientFrame(try await ws.receive())
                _ = try handshake.session.serverFinalize(clientFinish: final.payload)
                ready = true
            }
            while true {
                let frame = try NearcordProto.decodeClientFrame(try await ws.receive())
                if frame.flags == 4 { continue }
                let session = try XCTUnwrap(crypto)
                guard let plain = try session.open(flags: frame.flags, seq: frame.seq, payload: frame.payload) else {
                    continue
                }
                clientSeq = frame.seq
                let mux = try NearcordProto.decodeMuxFrame(plain)
                requests += 1
                try await ws.send(NearcordProto.encodeClientFrame(flags: 4, seq: clientSeq, payload: Data()))
                let reply = try NearcordProto.encodeMuxFrame(
                    type: 0x20, requestID: mux.requestID,
                    meta: 0x8000 | 200, body: Data("{}".utf8))
                serverSeq += 1
                let payload = try session.seal(flags: 1, seq: serverSeq, payload: reply)
                try await ws.send(NearcordProto.encodeClientFrame(flags: 1, seq: serverSeq, payload: payload))
            }
        } catch {
            if ready, resumes == 0 { closedBeforeReplacement = true }
            ws.connection.cancel()
        }
    }
}

private final class ChannelLifetime: @unchecked Sendable {
    weak var channel: RelayV2Transport?
    init(_ channel: RelayV2Transport) { self.channel = channel }
}

final class TransportLifecycleTests: XCTestCase, @unchecked Sendable {
    private func waitFor(_ predicate: @escaping @Sendable () async -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(3))
        while !(await predicate()) {
            guard ContinuousClock.now < deadline else { throw URLError(.timedOut) }
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    private func state(_ transport: RelayV2Transport) async -> ConnectionState? {
        var iterator = await transport.states().makeAsyncIterator()
        return await iterator.next()
    }

    func testPauseMigrationAndIdleRevocation() async throws {
        let relay = ControllableRelay()
        let listener = try LoopbackListener { ws, headers in await relay.serve(ws, headers: headers) }
        let url = try await listener.start()
        defer { listener.close() }
        let device = try NearcordProto.generateIdentity()
        let peer = relay.identity.publicKey
        let transport = try RelayV2Transport(
            endpoint: url, appId: "test.nearcord", bridgeId: NearcordProto.bridgeID(publicKey: peer),
            bridgePublicKey: peer, deviceSecret: device.secretKey, devicePublicKey: device.publicKey,
            grant: nil, authorization: nil, allowLoopbackTests: true)
        let sas = try await transport.connect()
        let channel: any SessionTransport = transport
        let proof = await channel.pairingProof()
        XCTAssertEqual(proof?.sasCode, sas)
        XCTAssertEqual(proof?.transcript.count, 32)
        try await waitFor { await relay.ready }
        try await relay.control(["type": "bridge_disconnected", "graceSec": 30])
        try await waitFor { await self.state(transport) == .reconnecting }
        let request = Task {
            try await transport.request("/v1/capabilities", body: [:], options: RPCOptions(timeout: 3))
        }
        try await Task.sleep(for: .milliseconds(120))
        let paused = await relay.requests
        XCTAssertEqual(paused, 0)
        try await relay.control(["type": "bridge_reconnected"])
        _ = try await request.value
        let resumedSas = try await transport.reconnect()
        XCTAssertEqual(resumedSas, sas)
        let resumed = await relay.resumes
        let closedEarly = await relay.closedBeforeReplacement
        XCTAssertEqual(resumed, 1)
        XCTAssertFalse(closedEarly)
        let bearer = String(repeating: "B", count: 42) + "A"
        try await transport.setBearer(bearer)
        try await relay.revoke(String(repeating: "A", count: 43))
        _ = try await transport.request("/v1/session", body: [:], options: RPCOptions(timeout: 3))
        try await relay.revoke(bearer)
        try await waitFor { await self.state(transport) == .pairingRevoked }
        do {
            _ = try await transport.connect()
            XCTFail("Revoked channel was reopened")
        } catch let e as NearcordError { XCTAssertEqual(e.code, "pairing_revoked") }
        await transport.close()
        let final = await state(transport)
        let closedProof = await channel.pairingProof()
        XCTAssertEqual(final, .pairingRevoked)
        XCTAssertNil(closedProof)
    }

    func testDroppingIdleChannelReleasesActorAndClosesSocket() async throws {
        let relay = ControllableRelay()
        let listener = try LoopbackListener { ws, headers in await relay.serve(ws, headers: headers) }
        let url = try await listener.start()
        defer { listener.close() }
        func connected() async throws -> ChannelLifetime {
            let device = try NearcordProto.generateIdentity()
            let peer = relay.identity.publicKey
            let channel = try RelayV2Transport(
                endpoint: url, appId: "test.nearcord", bridgeId: NearcordProto.bridgeID(publicKey: peer),
                bridgePublicKey: peer, deviceSecret: device.secretKey, devicePublicKey: device.publicKey,
                grant: nil, authorization: nil, allowLoopbackTests: true)
            _ = try await channel.connect()
            try await waitFor { await relay.ready }
            return ChannelLifetime(channel)
        }
        let lifetime = try await connected()
        try await waitFor { lifetime.channel == nil }
        try await waitFor { await relay.closedBeforeReplacement }
    }

    func testUnverifiedLANCloseCannotRevokeGrant() async throws {
        let listener = try LoopbackListener { socket, _ in
            try? await socket.send(Data("pairing_revoked".utf8), opcode: .close, close: 4403)
        }
        let url = try await listener.start()
        defer { listener.close() }
        let device = try NearcordProto.generateIdentity()
        let peer = try NearcordProto.generateIdentity().publicKey
        let transport = try RelayV2Transport(
            endpoint: url, appId: "test.nearcord", bridgeId: NearcordProto.bridgeID(publicKey: peer),
            bridgePublicKey: peer, deviceSecret: device.secretKey, devicePublicKey: device.publicKey,
            grant: nil, authorization: nil, lan: true, allowLoopbackTests: true)
        do {
            _ = try await transport.connect()
            XCTFail("Unverified connection succeeded")
        } catch let e as NearcordError {
            XCTAssertEqual(e.code, "handshake_failed")
            XCTAssertEqual(e.wsCode, 4403)
        }
        await transport.close()
    }
}
