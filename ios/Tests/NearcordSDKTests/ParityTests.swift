import Foundation
import XCTest

@testable import NearcordSDK

@MainActor
final class ParityTests: XCTestCase {
    private let sdp = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"

    func testCapabilitiesIncludeLiveSpeechLiveFunctionsAndAccessPermits() async throws {
        XCTAssertTrue(AccessLevel.fullAgent.permits(.workspace))
        XCTAssertTrue(AccessLevel.workspace.permits(.chat))
        XCTAssertFalse(AccessLevel.chat.permits(.workspace))

        let mock = MockNearcordSession(access: .workspace, liveAnswerSDP: sdp)
        let status = try await mock.session.verifyPairing()
        XCTAssertEqual(status, .connected)

        let caps = try await mock.session.capabilities()
        let codex = try XCTUnwrap(caps.harnesses.first)
        XCTAssertTrue(codex.capabilities.voiceLive)
        XCTAssertTrue(codex.capabilities.liveSpeech)
        XCTAssertTrue(codex.capabilities.liveFunctions)
        XCTAssertEqual(codex.capabilities.liveTransport, "openai-webrtc-sdp")
    }

    func testConcurrentTurnsTurnHandleAndBackgroundThreadDuringVoice() async throws {
        let mock = MockNearcordSession(
            access: .workspace,
            liveAnswerSDP: sdp,
            turnHandler: { request in
                let threadId = request.threadId
                let text = request.text
                try await Task.sleep(nanoseconds: 40_000_000)
                return MockTurnOutcome(
                    reply: "\(threadId):\(text)",
                    updatedFiles: request.threadAccess == .chat ? [:] : ["out-\(text).txt": Data(text.utf8)])
            }
        )
        let session = mock.session
        let t1 = try await session.newThread(ThreadOptions(title: "One", access: .workspace))
        let t2 = try await session.newBackgroundThread(ThreadOptions(title: "Two", access: .workspace))
        let selected = await session.currentThreadId
        XCTAssertEqual(selected, t1)

        // Two independent chats run concurrently via TurnHandle
        let h1 = try await session.startTurn(threadId: t1, text: "alpha")
        let h2 = try await session.startTurn(threadId: t2, text: "beta")
        try await h1.steer(text: "alpha-steer")
        let r1 = try await h1.result()
        let r2 = try await h2.result()
        let repeatedR1 = try await h1.result()
        XCTAssertEqual(r1, "\(t1):alpha")
        XCTAssertEqual(r2, "\(t2):beta")
        XCTAssertEqual(repeatedR1, r1)
        XCTAssertTrue(h1.isDone)
        let first = await mock.readMockWorkspaceFiles(threadId: t1)
        let second = await mock.readMockWorkspaceFiles(threadId: t2)
        XCTAssertEqual(first, ["out-alpha.txt": Data("alpha".utf8)])
        XCTAssertEqual(second, ["out-beta.txt": Data("beta".utf8)])

        // Stale TurnHandle cannot steer or cancel a newer turn on the same thread
        let h3 = try await session.startTurn(threadId: t1, text: "gamma")
        do {
            try await h1.steer(text: "stale")
            XCTFail("Stale TurnHandle steered a new turn")
        } catch let e as NearcordError {
            XCTAssertEqual(e.code, "no_active_turn")
        }
        await h1.cancel()
        let r3 = try await h3.result()
        XCTAssertEqual(r3, "\(t1):gamma")

        // Background thread creation and text turns remain allowed while voice Live is active
        let callId = UUID().uuidString.lowercased()
        _ = try await session.startLive(sessionId: callId, offerSdp: sdp)
        let bgDuringLive = try await session.newBackgroundThread(ThreadOptions(title: "BgDuringVoice", access: .chat))
        XCTAssertFalse(bgDuringLive.isEmpty)
        let bgReply = try await session.send(threadId: bgDuringLive, text: "bg-send")
        XCTAssertEqual(bgReply, "\(bgDuringLive):bg-send")
        let bgHandle = try await session.startTurn(threadId: bgDuringLive, text: "bg-handle")
        let bgHandleReply = try await bgHandle.result()
        XCTAssertEqual(bgHandleReply, "\(bgDuringLive):bg-handle")

        // Targeting the active voice thread with send/startTurn still fails with live_busy
        do {
            _ = try await session.send(threadId: t1, text: "voice-blocked")
            XCTFail("Expected live_busy on active voice thread")
        } catch let e as NearcordError {
            XCTAssertEqual(e.code, "live_busy")
        }
        do {
            _ = try await session.startTurn(threadId: t1, text: "voice-blocked-handle")
            XCTFail("Expected live_busy on active voice thread")
        } catch let e as NearcordError {
            XCTAssertEqual(e.code, "live_busy")
        }
        _ = try await session.stopLive(sessionId: callId)
    }

    func testLiveFunctionsFunctionSpeechAppInvokeOncePerTurnAndDiagnostics() async throws {
        let mock = MockNearcordSession(access: .chat, liveAnswerSDP: sdp)
        let session = mock.session

        let functions = try LiveFunctions(maxConcurrentCalls: 2)
        try functions.register(
            name: "toggle_stock",
            description: "Toggle sold out flag for a menu item",
            parameters: ["sku": "Product SKU"],
            oncePerTurn: true
        ) { call in
            let sku = call.arguments["sku"] ?? ""
            return try LiveFunctionResult.success([
                "sku": .string(sku), "soldOut": .bool(true), "speech": .string("Item moved to out-of-stock list."),
            ])
        }

        let threadId = try await session.newThread(
            ThreadOptions(mode: "voice", access: .chat, liveFunctions: functions))
        let callStream = functions.observeCalls()
        let liveSessionId = UUID().uuidString.lowercased()

        let answer = try await session.startLive(
            sessionId: liveSessionId,
            offerSdp: sdp,
            options: LiveStartOptions(
                liveFunctions: functions,
                functionSpeech: { call, result, _ in
                    guard call.name == "toggle_stock" else { return nil }
                    return result.structuredContent?["speech"]?.string
                }
            )
        )
        XCTAssertEqual(answer, sdp)

        // Enqueue a native Codex tool request and wait for CONFIRMED delivery
        _ = try await mock.enqueueLiveFunctionCall(
            threadId: threadId, name: "toggle_stock", arguments: ["sku": "croissant_01"], turnId: "turn-1")

        var confirmedSeen = false
        for await status in callStream {
            if status.origin == .codex && status.delivery == .confirmed {
                XCTAssertEqual(status.state, .succeeded)
                confirmedSeen = true
                break
            }
        }
        XCTAssertTrue(confirmedSeen)

        // Verify oncePerTurn rejects a duplicate native call in the same turn-1
        _ = try await mock.enqueueLiveFunctionCall(
            threadId: threadId, name: "toggle_stock", arguments: ["sku": "croissant_01"], turnId: "turn-1")
        for await status in callStream {
            if status.origin == .codex && status.state == .failed && status.delivery == .confirmed {
                break
            }
        }

        // Verify app-origin invoke() + explicit speakLive()
        let appExpectation = XCTestExpectation(description: "app invoke")
        _ = try functions.invoke("toggle_stock", arguments: ["sku": "latte_02"]) { res in
            if res.success { appExpectation.fulfill() }
        }
        await fulfillment(of: [appExpectation], timeout: 2.0)

        try await session.speakLive(sessionId: liveSessionId, text: "Signage updated.")
        let stats = try await functions.diagnostics()
        XCTAssertEqual(stats.issued, 2)
        XCTAssertEqual(stats.handlerRuns, 1)
        XCTAssertEqual(stats.succeeded, 1)
        XCTAssertEqual(stats.failed, 1)

        // Give async functionSpeech task a brief tick before stopping
        try await Task.sleep(nanoseconds: 30_000_000)
        let spoken = await mock.spokenLivePhrases(threadId: threadId)
        XCTAssertTrue(spoken.contains("Item moved to out-of-stock list."))
        XCTAssertTrue(spoken.contains("Signage updated."))

        _ = try await session.stopLive(sessionId: liveSessionId)
    }

    func testLiveFunctionsSerializeConcurrentSteerAndSpeechPerTurn() async throws {
        let transport = SteerSerializingTransport(sdp: sdp)
        let session = NearcordSession(transport: transport, grantedAccess: .chat)
        let functions = try LiveFunctions(maxConcurrentCalls: 2)

        let call1Entered = AsyncStream<Void>.makeStream()
        let call2Entered = AsyncStream<Void>.makeStream()
        let call1Release = AsyncStream<Void>.makeStream()
        let call2Release = AsyncStream<Void>.makeStream()

        try functions.register(
            name: "op",
            description: "Concurrent op",
            parameters: ["slot": "slot id"]
        ) { call in
            if call.arguments["slot"] == "1" {
                call1Entered.continuation.yield()
                for await _ in call1Release.stream { break }
            } else {
                call2Entered.continuation.yield()
                for await _ in call2Release.stream { break }
            }
            return try LiveFunctionResult.success(["slot": .string(call.arguments["slot"] ?? "")])
        }

        let threadId = try await session.newThread(
            ThreadOptions(mode: "voice", access: .chat, liveFunctions: functions))
        let liveSessionId = UUID().uuidString.lowercased()

        let speechCalls = LockBox<[(String, String?)]>([])
        _ = try await session.startLive(
            sessionId: liveSessionId,
            offerSdp: sdp,
            options: LiveStartOptions(
                liveFunctions: functions,
                functionSpeech: { call, result, correction in
                    let slot = result.structuredContent?["slot"]?.string ?? ""
                    speechCalls.withLock { $0.append((slot, correction)) }
                    try? await Task.sleep(nanoseconds: 25_000_000)
                    return "Spoken \(slot): \(correction ?? "none")"
                }
            )
        )

        let req1Id = UUID().uuidString.lowercased()
        let req2Id = UUID().uuidString.lowercased()
        await transport.pushFunctionRequest([
            "id": .string(req1Id), "name": "op", "arguments": .object(["slot": "1"]),
            "turnId": "turn-race", "callId": .string(UUID().uuidString.lowercased()), "remainingMs": 30_000,
        ])
        await transport.pushFunctionRequest([
            "id": .string(req2Id), "name": "op", "arguments": .object(["slot": "2"]),
            "turnId": "turn-race", "callId": .string(UUID().uuidString.lowercased()), "remainingMs": 30_000,
        ])

        var c1It = call1Entered.stream.makeAsyncIterator()
        var c2It = call2Entered.stream.makeAsyncIterator()
        _ = await c1It.next()
        _ = await c2It.next()

        // Start two concurrent steers on the same turn while holding the first steer RPC open.
        await transport.holdFirstSteer()
        let steer1 = Task { try await functions.steer(req1Id, text: "First correction") }
        await transport.waitForFirstSteerStarted()

        let steer2 = Task { try await functions.steer(req2Id, text: "Second correction") }
        try await Task.sleep(nanoseconds: 25_000_000)
        let startedBeforeRelease = await transport.steerTexts
        XCTAssertEqual(
            startedBeforeRelease, ["First correction"], "Second steer must wait in FIFO queue until first finishes")

        // Complete call1 while steer1 is still active (keeping call2 alive for steer2):
        // speakResult for call1 must wait for both steer1 and queued steer2 to drain!
        call1Release.continuation.finish()
        try await Task.sleep(nanoseconds: 30_000_000)
        let speechesBeforeSteerDone = await transport.speechTexts
        XCTAssertTrue(speechesBeforeSteerDone.isEmpty, "speakResult must wait for in-flight steers to finish")

        // Release first steer; second steer runs next while call2 is still active, then call2 finishes.
        await transport.releaseFirstSteer()
        try await steer1.value
        try await steer2.value
        call2Release.continuation.finish()

        let deadline = ContinuousClock.now + .seconds(3)
        while await transport.speechTexts.isEmpty, ContinuousClock.now < deadline {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        try await Task.sleep(nanoseconds: 50_000_000)

        let steerOrder = await transport.steerTexts
        let contextOrder = await transport.developerTexts
        let spokenOrder = await transport.speechTexts
        XCTAssertEqual(steerOrder, ["First correction", "Second correction"])
        XCTAssertEqual(contextOrder, ["Second correction"])
        XCTAssertEqual(spokenOrder.count, 1, "Only one result may speak per turn")
        XCTAssertTrue(spokenOrder[0].contains("Second correction"))
        XCTAssertEqual(
            speechCalls.withLock { $0.count }, 1,
            "Second completion must not invoke functionSpeech after first claimed turn")

        // Also verify a failed steer suppresses speech on a new turn.
        await transport.setFailNextSteer(true)
        let req3Id = UUID().uuidString.lowercased()
        let failTurnEntered = AsyncStream<Void>.makeStream()
        let failTurnRelease = AsyncStream<Void>.makeStream()
        let functions2 = try LiveFunctions(maxConcurrentCalls: 1)
        try functions2.register(name: "op", description: "Op", parameters: ["slot": "s"]) { _ in
            failTurnEntered.continuation.yield()
            for await _ in failTurnRelease.stream { break }
            return try LiveFunctionResult.success(["slot": "3"])
        }
        _ = try await session.stopLive(sessionId: liveSessionId)
        _ = threadId
        let liveSessionId2 = UUID().uuidString.lowercased()
        _ = try await session.startLive(
            sessionId: liveSessionId2,
            offerSdp: sdp,
            options: LiveStartOptions(
                liveFunctions: functions2,
                functionSpeech: { _, _, c in "Should not speak \(c ?? "")" }
            )
        )
        await transport.pushFunctionRequest([
            "id": .string(req3Id), "name": "op", "arguments": .object(["slot": "3"]),
            "turnId": "turn-fail-steer", "callId": .string(UUID().uuidString.lowercased()), "remainingMs": 30_000,
        ])
        var failIt = failTurnEntered.stream.makeAsyncIterator()
        _ = await failIt.next()
        do {
            try await functions2.steer(req3Id, text: "Rejected steer")
            XCTFail("Expected steer failure")
        } catch let e as NearcordError {
            XCTAssertEqual(e.code, "no_active_turn")
        }
        failTurnRelease.continuation.finish()
        try await Task.sleep(nanoseconds: 60_000_000)
        let spokenAfterFail = await transport.speechTexts
        XCTAssertEqual(spokenAfterFail.count, 1, "Failed steer must keep turn unsynced and suppress speech")
        _ = try await session.stopLive(sessionId: liveSessionId2)
    }
}

private final class LockBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: T
    init(_ value: T) { self.value = value }
    func withLock<R>(_ body: (inout T) -> R) -> R { lock.withLock { body(&value) } }
}

private actor SteerSerializingTransport: SessionTransport {
    let sdp: String
    var queuedRequests: [JSONObject] = []
    var pollWaiter: CheckedContinuation<JSONObject, any Error>?
    var steerTexts: [String] = []
    var developerTexts: [String] = []
    var speechTexts: [String] = []
    private var shouldHoldFirstSteer = false
    private var firstSteerStartedWaiter: CheckedContinuation<Void, Never>?
    private var firstSteerReleaseWaiter: CheckedContinuation<Void, Never>?
    private var firstSteerStarted = false
    private var failNextSteer = false

    init(sdp: String) { self.sdp = sdp }

    func holdFirstSteer() { shouldHoldFirstSteer = true }
    func setFailNextSteer(_ value: Bool) { failNextSteer = value }

    func waitForFirstSteerStarted() async {
        if firstSteerStarted { return }
        await withCheckedContinuation { cont in firstSteerStartedWaiter = cont }
    }

    func releaseFirstSteer() {
        shouldHoldFirstSteer = false
        firstSteerReleaseWaiter?.resume()
        firstSteerReleaseWaiter = nil
    }

    func pushFunctionRequest(_ req: JSONObject) {
        if let waiter = pollWaiter {
            pollWaiter = nil
            waiter.resume(returning: ["request": .object(req)])
        } else {
            queuedRequests.append(req)
        }
    }

    func request(_ path: String, body: JSONObject, options: RPCOptions) async throws -> JSONObject {
        options.onDispatched?()
        if path == "/v1/threads" {
            return ["threadId": "thr_live", "access": "chat"]
        }
        if path.hasSuffix("/live") {
            return ["sdp": .string(sdp)]
        }
        if path.hasSuffix("/live/stop") {
            pollWaiter?.resume(throwing: CancellationError())
            pollWaiter = nil
            return ["stopped": true]
        }
        if path.hasSuffix("/live/functions") {
            if !queuedRequests.isEmpty {
                return ["request": .object(queuedRequests.removeFirst())]
            }
            return try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { cont in
                    pollWaiter = cont
                }
            } onCancel: {
                Task { await self.cancelPoll() }
            }
        }
        if path.hasSuffix("/live/functions/respond") {
            return ["resolved": true]
        }
        if path.hasSuffix("/live/steer") {
            let text = body["text"]?.string ?? ""
            if failNextSteer {
                failNextSteer = false
                return ["steered": false]
            }
            steerTexts.append(text)
            if shouldHoldFirstSteer && steerTexts.count == 1 {
                firstSteerStarted = true
                firstSteerStartedWaiter?.resume()
                firstSteerStartedWaiter = nil
                await withCheckedContinuation { cont in firstSteerReleaseWaiter = cont }
            }
            return ["steered": true]
        }
        if path.hasSuffix("/live/text") {
            if let text = body["text"]?.string { developerTexts.append(text) }
            return ["appended": true]
        }
        if path.hasSuffix("/live/speech") {
            if let text = body["text"]?.string { speechTexts.append(text) }
            return ["requested": true]
        }
        throw NearcordError("not_found", httpStatus: 404)
    }

    private func cancelPoll() {
        pollWaiter?.resume(throwing: CancellationError())
        pollWaiter = nil
    }

    func close() {
        cancelPoll()
        releaseFirstSteer()
    }

    func states() -> AsyncStream<ConnectionState> {
        AsyncStream { $0.yield(.connectedRelay) }
    }
}
