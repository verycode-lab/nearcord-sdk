import Foundation
import XCTest

@testable import NearcordSDK

private let liveSDP = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"

/// The test chooses the exact point where a dispatched request is completed or interrupted.
private actor LifecycleWire: SessionTransport {
    private let paused: Set<String>
    private var blocked: [String: CheckedContinuation<JSONObject, Error>] = [:]
    private var recorded: [String: [JSONObject]] = [:]
    private var pending: [String: [XCTestExpectation]] = [:]
    private var observers: [AsyncStream<ConnectionState>.Continuation] = []
    private var state: ConnectionState = .connectedRelay
    init(paused: Set<String> = []) { self.paused = paused }

    func waitFor(_ event: String) async throws {
        if recorded[event] != nil { return }
        let expectation = XCTestExpectation(description: event)
        pending[event, default: []].append(expectation)
        guard await XCTWaiter.fulfillment(of: [expectation], timeout: 5) == .completed else {
            throw NearcordError("test_timeout", event)
        }
    }

    private func record(_ event: String, _ body: JSONObject = [:]) {
        recorded[event, default: []].append(body)
        for e in pending.removeValue(forKey: event) ?? [] { e.fulfill() }
    }

    func bodies(_ path: String) -> [JSONObject] { recorded[path] ?? [] }
    func forget() { record("forget") }
    func complete(_ path: String, with reply: JSONObject) {
        blocked.removeValue(forKey: path)?.resume(returning: reply)
    }
    private func cancel(_ path: String) { blocked.removeValue(forKey: path)?.resume(throwing: CancellationError()) }

    func states() -> AsyncStream<ConnectionState> {
        let (stream, sink) = AsyncStream<ConnectionState>.makeStream()
        sink.yield(state)
        observers.append(sink)
        record("observing")
        return stream
    }

    func revoke() {
        state = .pairingRevoked
        for observer in observers { observer.yield(state) }
    }

    func close() {
        record("closed")
        for path in Array(blocked.keys) { cancel(path) }
        for observer in observers { observer.finish() }
        observers.removeAll()
    }

    func request(_ path: String, body: JSONObject, options: RPCOptions) async throws -> JSONObject {
        try Task.checkCancellation()
        options.onDispatched?()
        if paused.contains(path) {
            guard blocked[path] == nil else { throw NearcordError("duplicate_request", path) }
            return try await withTaskCancellationHandler {
                try Task.checkCancellation()
                return try await withCheckedThrowingContinuation {
                    blocked[path] = $0
                    record(path, body)
                }
            } onCancel: {
                Task { await self.cancel(path) }
            }
        }
        record(path, body)
        switch path {
        case "/v1/threads": return ["threadId": "chat", "access": "chat"]
        case "/v1/threads/chat/interrupt": return ["interrupted": true]
        case "/v1/threads/chat/live": return ["sdp": .string(liveSDP)]
        case "/v1/threads/chat/live/stop": return ["stopped": true]
        case "/v1/disconnect": return ["disconnected": true]
        default: throw NearcordError("unexpected_request", path)
        }
    }
}

@MainActor
final class LifecycleTests: XCTestCase {
    func testSendTaskCancellationAndExplicitStopUseScopedTurnID() async throws {
        let sendPath = "/v1/threads/chat/messages"
        let stopPath = "/v1/threads/chat/interrupt"
        for taskCancellation in [false, true] {
            let wire = LifecycleWire(paused: [sendPath])
            let session = NearcordSession(transport: wire)
            let task = Task { try await session.send(threadId: "chat", text: "Hello") }
            try await wire.waitFor(sendPath)
            if taskCancellation { task.cancel() } else { await session.cancelCurrentTurn() }
            try await wire.waitFor(stopPath)
            switch await task.result {
            case .success: XCTFail("Cancelled send completed")
            case .failure: break
            }
            let started = await wire.bodies(sendPath)
            let stopped = await wire.bodies(stopPath)
            XCTAssertEqual(stopped.count, 1)
            XCTAssertNotNil(started.first?["clientTurnId"]?.string)
            XCTAssertEqual(started.first?["clientTurnId"], stopped.first?["clientTurnId"])
            await session.detach()
        }
    }

    func testLiveCancellationAndExplicitStopDiscardLateAnswer() async throws {
        let path = "/v1/threads/chat/live"
        let stop = path + "/stop"
        for taskCancellation in [false, true] {
            let wire = LifecycleWire(paused: [path])
            let session = NearcordSession(transport: wire)
            let id = UUID().uuidString.lowercased()
            let task = Task { try await session.startLive(sessionId: id, offerSdp: liveSDP) }
            try await wire.waitFor(path)
            if taskCancellation {
                task.cancel()
            } else {
                _ = try await session.stopLive(sessionId: id)
                await wire.complete(path, with: ["sdp": .string(liveSDP)])
            }
            try await wire.waitFor(stop)
            switch await task.result {
            case .success: XCTFail("Cancelled Live offer returned a usable answer")
            case .failure: break
            }
            let stopped = await wire.bodies(stop)
            XCTAssertEqual(stopped, [["sessionId": .string(id)]])
            let current = await session.activeLiveSessionId
            XCTAssertNil(current)
            await session.detach()
        }
    }

    func testStopBeforeAutoCreatedThreadIsReady() async throws {
        let wire = LifecycleWire(paused: ["/v1/threads"])
        let session = NearcordSession(transport: wire)
        let id = UUID().uuidString.lowercased()
        let task = Task { try await session.startLive(sessionId: id, offerSdp: liveSDP) }
        try await wire.waitFor("/v1/threads")
        _ = try await session.stopLive(sessionId: id)
        await wire.complete("/v1/threads", with: ["threadId": "chat", "access": "chat"])
        switch await task.result {
        case .success: XCTFail("Stopped automatic offer reached Bridge")
        case .failure(let error): XCTAssertEqual((error as? NearcordError)?.code, "live_closed")
        }
        let offers = await wire.bodies("/v1/threads/chat/live")
        XCTAssertTrue(offers.isEmpty)
        let current = await session.activeLiveSessionId
        XCTAssertNil(current)
        await session.detach()
    }

    func testDetachStopsOnlyItsLiveCallAndKeepsPairing() async throws {
        let wire = LifecycleWire()
        let session = NearcordSession(transport: wire, onForget: { await wire.forget() })
        let id = UUID().uuidString.lowercased()
        _ = try await session.startLive(sessionId: id, offerSdp: liveSDP)
        await session.detach()
        let closed = await wire.bodies("closed")
        let forgotten = await wire.bodies("forget")
        let revoked = await wire.bodies("/v1/disconnect")
        let stops = await wire.bodies("/v1/threads/chat/live/stop")
        XCTAssertEqual(stops, [["sessionId": .string(id)]])
        XCTAssertTrue(forgotten.isEmpty)
        XCTAssertTrue(revoked.isEmpty)
        XCTAssertEqual(closed.count, 1)
    }

    func testDisconnectRevokesAndClosesWhenVaultFails() async throws {
        let wire = LifecycleWire()
        let session = NearcordSession(transport: wire, onForget: { throw NearcordError("vault_locked") })
        do {
            try await session.disconnect()
            XCTFail("The vault error was lost")
        } catch let e as NearcordError { XCTAssertEqual(e.code, "vault_locked") }
        let disconnected = await wire.bodies("/v1/disconnect")
        let closed = await wire.bodies("closed")
        XCTAssertEqual(disconnected.count, 1)
        XCTAssertEqual(closed.count, 1)
    }

    func testAccessChangesCannotRace() async throws {
        let path = "/v1/session/access"
        let wire = LifecycleWire(paused: [path])
        let session = NearcordSession(transport: wire, grantedAccess: .chat)
        let first = Task { try await session.requestAccess(.workspace) }
        try await wire.waitFor(path)
        do {
            _ = try await session.requestAccess(.fullAgent)
            XCTFail("Concurrent access change reached Bridge")
        } catch let e as NearcordError { XCTAssertEqual(e.code, "access_changed") }
        await wire.complete(path, with: ["access": "workspace"])
        let confirmed = try await first.value
        let actual = await session.grantedAccess
        let requests = await wire.bodies(path)
        XCTAssertEqual(requests, [["access": "workspace"]])
        XCTAssertEqual(confirmed, .workspace)
        XCTAssertEqual(actual, .workspace)
        await session.detach()
    }

    func testIdleSessionForgetsRevokedGrant() async throws {
        let wire = LifecycleWire()
        let session = NearcordSession(transport: wire, grantedAccess: .fullAgent, onForget: { await wire.forget() })
        try await wire.waitFor("observing")
        await wire.revoke()
        try await wire.waitFor("closed")
        let status = try await session.verifyPairing()
        let access = await session.grantedAccess
        let forgotten = await wire.bodies("forget")
        let verifications = await wire.bodies("/v1/session")
        XCTAssertNil(access)
        XCTAssertEqual(status, .revoked)
        XCTAssertEqual(forgotten.count, 1)
        XCTAssertTrue(verifications.isEmpty)
    }
}
