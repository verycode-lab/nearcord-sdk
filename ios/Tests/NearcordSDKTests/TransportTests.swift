import Foundation
import XCTest

@testable import NearcordSDK

private final class Recorded<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [Value] = []
    func add(_ value: Value) { lock.withLock { values.append(value) } }
    var all: [Value] { lock.withLock { values } }
}

final class TransportTests: XCTestCase, @unchecked Sendable {
    func testUploadAndFragmentedEventAcrossTwoSocketLosses() async throws {
        let relay = try LoopbackRelay()
        let listener = try LoopbackListener { ws, headers in await relay.serve(ws, headers: headers) }
        let url = try await listener.start()
        defer { listener.close() }
        let hints = Recorded<JSONObject>()
        let transport = try await relay.makeTransport(url, onRoute: { hints.add($0) })
        let sas = try await transport.connect()
        let deltas = Recorded<String>()
        let events = Recorded<TurnEvent>()
        // Exercise the full 8 MiB PDF budget (over 10 MiB on the wire) across two resumptions.
        let bytes = Data("%PDF-1.7".utf8) + Data(repeating: 0xff, count: (8 << 20) - 8)
        let attachments = [try Attachment.pdf(bytes, filename: "large.pdf")]
        let session = NearcordSession(transport: transport)
        let result = try await withThrowingTaskGroup(of: String.self) { group in
            group.addTask {
                try await session.send(
                    threadId: "test", text: "read these", options: SendOptions(stream: true, attachments: attachments),
                    onDelta: { deltas.add($0) }, onEvent: { events.add($0) })
            }
            group.addTask {
                try await Task.sleep(for: .seconds(20))
                throw URLError(.timedOut)
            }
            defer { group.cancelAll() }
            return try await group.next()!
        }
        let body = try await muxObject(relay.body)
        let actualSas = await relay.sas
        let handshakes = await relay.fresh
        let resumes = await relay.resumes
        let peak = await relay.peak
        let heads = await relay.requestHeads
        let headers = await relay.headers
        let event = relay.event
        let id = try NearcordProto.bridgeID(publicKey: relay.bridge.publicKey)
        let hash = try NearcordProto.deviceMAUHash(appID: "test.nearcord", publicKey: relay.device.publicKey)
        XCTAssertEqual(headers[0]["x-nearcord-target"], id)
        XCTAssertEqual(headers[0]["x-nearcord-device"], hash)
        XCTAssertEqual(headers[0]["x-nearcord-app"], "test.nearcord")
        XCTAssertEqual(headers[0]["x-nearcord-bundle"], "test.bundle")
        XCTAssertEqual(headers.last?["x-nearcord-last-seq"], "4")
        XCTAssertEqual(body["attachments"], .array(try Attachment.upload(attachments)))
        XCTAssertEqual(body["text"], "read these")
        XCTAssertEqual(body["events"], true)
        XCTAssertNotNil(body["clientTurnId"]?.string)
        XCTAssertEqual(sas, actualSas)
        XCTAssertEqual(handshakes, 1)
        XCTAssertEqual(resumes, 2)
        XCTAssertEqual(heads, 1)
        XCTAssertGreaterThan(peak, 768 * 1024)
        XCTAssertLessThanOrEqual(peak, 1_048_576)
        XCTAssertEqual(result, "final")
        XCTAssertEqual(deltas.all, ["one"])
        XCTAssertEqual(events.all, [.diffUpdated(event)])
        XCTAssertEqual(hints.all, [["lastLanEndpoint": "192.168.0.5:7799"]])
        await session.detach()
    }

    func testLostLANRequestDoesNotResumeOrRepeatTheMutation() async throws {
        // The peer closes the socket after receiving the first request. A retry
        // using Relay headers would elicit 4410 and an unwanted second channel.
        let peer = try LoopbackRelay(expiry: true)
        let listener = try LoopbackListener { ws, headers in await peer.serve(ws, headers: headers) }
        let url = try await listener.start()
        defer { listener.close() }
        let transport = try await peer.makeTransport(url, lan: true)
        do {
            _ = try await transport.request("/v1/threads/create", body: [:], options: RPCOptions(timeout: 4))
            XCTFail("An interrupted LAN mutation has no confirmed result")
        } catch let error as NearcordError {
            XCTAssertEqual(error.code, "bridge_offline")
            XCTAssertNil(error.httpStatus)
        }
        let attempts = await peer.headers
        let heads = await peer.requestHeads
        let proof = await transport.pairingProof()
        var states = await transport.states().makeAsyncIterator()
        let current = await states.next()
        XCTAssertEqual(current, .bridgeOffline)
        XCTAssertEqual(attempts.count, 1)
        XCTAssertEqual(heads, 1)
        XCTAssertNil(proof)
        await transport.close()
    }

    func testExpiredSessionRehandshakesWithoutResubmittingDispatchedMutation() async throws {
        let relay = try LoopbackRelay(expiry: true)
        let listener = try LoopbackListener { ws, headers in await relay.serve(ws, headers: headers) }
        let url = try await listener.start()
        defer { listener.close() }
        let transport = try await relay.makeTransport(url)
        do {
            _ = try await transport.request("/v1/threads/create", body: [:], options: RPCOptions(timeout: 8))
            XCTFail("Expected ambiguous request to fail on expiry")
        } catch let error as NearcordError {
            XCTAssertEqual(error.code, "session_expired")
            XCTAssertEqual(error.wsCode, 4410)
            XCTAssertNil(error.httpStatus)
        }
        let reply = try await transport.request("/v1/capabilities", body: [:], options: RPCOptions(timeout: 8))
        let handshakes = await relay.fresh
        let heads = await relay.requestHeads
        XCTAssertEqual(reply, [:])
        XCTAssertEqual(handshakes, 2)
        XCTAssertEqual(heads, 2)
        await transport.close()
    }

    func testRelayControlAndWebSocketCloseCodes() async throws {
        for (status, code) in [
            (4400, "invalid_request"), (4401, "app_unauthorized"), (4402, "quota_exceeded"),
            (4403, "pairing_revoked"), (4403, "origin_not_allowed"), (4404, "bridge_offline"), (4429, "bridge_busy"),
        ] {
            let relay = try LoopbackRelay()
            let listener = try LoopbackListener { ws, _ in
                do {
                    try await ws.send(Data(code.utf8), opcode: .close, close: UInt16(status))
                } catch { ws.connection.cancel() }
            }
            let url = try await listener.start()
            let transport = try await relay.makeTransport(url)
            do {
                _ = try await transport.connect()
                XCTFail("Expected relay refusal")
            } catch let error as NearcordError {
                XCTAssertEqual(error.code, code == "pairing_revoked" ? "bridge_offline" : code)
                XCTAssertEqual(error.wsCode, status)
                XCTAssertNil(error.httpStatus)
            }
            await transport.close()
            listener.close()
        }
        XCTAssertEqual(relayControlError(nil, status: 4429).code, "rate_limited")
        XCTAssertEqual(relayControlError(nil, status: 4403).code, "bridge_offline")
        XCTAssertEqual(relayControlError("pairing_revoked").code, "bridge_offline")
    }

    func testHTTPStatusesPreserveTerminalOriginAndEmptyReply() throws {
        for (status, code) in [
            (409, "thread_busy"), (415, "unsupported_media_type"), (415, "model_unsupported"),
            (413, "file_too_large"), (501, "workspace_unavailable"),
        ] {
            let call = try MuxCall(id: 1, path: "/v1/action", body: [:], bearer: nil, options: RPCOptions())
            let encoded = try JSONEncoder().encode(["error": code, "mediaType": "application/pdf"])
            XCTAssertThrowsError(try call.accept(type: 0x20, meta: 0x8000 | UInt16(status), bytes: encoded)) { error in
                let error = error as? NearcordError
                XCTAssertEqual(error?.code, code)
                XCTAssertEqual(error?.httpStatus, status)
                XCTAssertEqual(error?.mediaType, "application/pdf")
                XCTAssertNil(error?.wsCode)
            }
        }
        for body in [Data(), Data("<gateway error>".utf8)] {
            let call = try MuxCall(id: 1, path: "/v1/action", body: [:], bearer: nil, options: RPCOptions())
            XCTAssertThrowsError(try call.accept(type: 0x20, meta: 0x8000 | 503, bytes: body)) { error in
                XCTAssertEqual((error as? NearcordError)?.httpStatus, 503)
            }
        }
        let deltas = Recorded<String>()
        let silent = try MuxCall(
            id: 1, path: "/v1/threads/test/messages", body: [:], bearer: nil,
            options: RPCOptions(onDelta: { deltas.add($0) }))
        _ = try silent.accept(type: 0x22, meta: 200, bytes: Data())
        _ = try silent.accept(type: 0x23, meta: 0, bytes: Data("partial".utf8))
        XCTAssertTrue(deltas.all.isEmpty)
        let call = try MuxCall(id: 1, path: "/v1/send", body: [:], bearer: nil, options: RPCOptions(stream: true))
        let reply = try call.accept(type: 0x24, meta: 0x8000 | 200, bytes: Data(#"{"type":"done","reply":""}"#.utf8))
        XCTAssertEqual(reply?["reply"], "")
    }
}
