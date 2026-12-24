import Foundation
import XCTest

@testable import NearcordSDK

@MainActor
final class MockSessionTests: XCTestCase {
    func testStructuredHandlerReceivesSchemaAndCommitsOnlyValidReplies() async throws {
        let schema: JSONObject = ["type": "object", "required": .array(["cards"])]
        let mock = MockNearcordSession(access: .workspace) { request in
            XCTAssertEqual(request.outputSchema, schema)
            XCTAssertEqual(request.options["personality"], "concise")
            XCTAssertFalse(request.stream)
            return MockTurnOutcome(
                reply: request.text == "bad" ? "plain text" : #"{"cards":[]}"#,
                updatedFiles: ["result.txt": Data(request.text.utf8)])
        }
        let options = SendOptions(stream: false, outputSchema: schema, personality: "concise")
        let id = try await mock.session.newThread(ThreadOptions(access: .workspace))
        let reply = try await mock.session.send(threadId: id, text: "ok", options: options)
        XCTAssertEqual(reply, #"{"cards":[]}"#)
        do {
            _ = try await mock.session.send(threadId: id, text: "bad", options: options)
            XCTFail("Accepted invalid structured output")
        } catch let error as NearcordError { XCTAssertEqual(error.code, "invalid_structured_output") }
        let result = try await mock.session.readWorkspaceFile(threadId: id, path: "result.txt")
        XCTAssertEqual(result.bytes, Data("ok".utf8))
        let history = try await mock.session.history(threadId: id)
        XCTAssertEqual(history.messages.count, 2)
    }

    func testStructuredReplyNeedsExplicitFixtureAndEnforcesByteLimit() async throws {
        let options = SendOptions(outputSchema: ["type": "object", "required": .array(["cards"])])
        for (mock, config, code) in [
            (MockNearcordSession(), options, "mock_fixture_required"),
            (
                MockNearcordSession(reply: String(repeating: "é", count: 524_288) + "!"), SendOptions(),
                "invalid_response"
            ),
        ] {
            let id = try await mock.session.newThread()
            do {
                _ = try await mock.session.send(threadId: id, text: "test", options: config)
                XCTFail("Accepted invalid reply")
            } catch let error as NearcordError { XCTAssertEqual(error.code, code) }
            let history = try await mock.session.history(threadId: id)
            XCTAssertTrue(history.messages.isEmpty)
        }
    }

    func testNativeInputsRequireFullAgentAndRoundTripInHistory() async throws {
        let selection = CodexInputItem(type: .mention, name: "Docs", path: "plugin://docs")
        for access in [AccessLevel.chat, .fullAgent] {
            let mock = MockNearcordSession(access: access)
            let id = try await mock.session.newThread()
            let options = SendOptions(inputItems: [selection])
            if access == .chat {
                do {
                    _ = try await mock.session.send(threadId: id, options: options)
                    XCTFail("Accepted a mention in a chat thread")
                } catch let error as NearcordError { XCTAssertEqual(error.httpStatus, 403) }
            } else {
                _ = try await mock.session.send(threadId: id, options: options)
                let page = try await mock.session.history(threadId: id)
                XCTAssertEqual(page.messages.first?.inputItems, [selection])
                XCTAssertEqual(page.messages.first?.text, "")
            }
        }
    }

    func testChatWorkspaceAndAttachmentHistory() async throws {
        let mock = MockNearcordSession(
            access: .workspace, reply: "Preview answer",
            workspaceFiles: [
                "src/app.js": Data("export {}".utf8), "empty": Data(), ".hidden": Data(), "node_modules/x": Data(),
            ])
        let session = mock.session
        let status = try await session.verifyPairing()
        XCTAssertEqual(status, .connected)
        let state = await session.connectionState
        XCTAssertEqual(state, .connectedRelay)
        let capabilities = try await session.capabilities()
        XCTAssertEqual(capabilities.defaultHarness, "codex")
        let models = try await session.modelCatalog()
        XCTAssertEqual(models.defaults.model, "mock")
        let id = try await session.newThread(ThreadOptions(title: "Demo", access: .workspace))
        let image = try Attachment(
            mediaType: "image/png", bytes: Data([137, 80, 78, 71, 13, 10, 26, 10] + Array(repeating: 0, count: 8)))
        let (stream, deltas) = AsyncStream<String>.makeStream()
        let reply = try await session.send(threadId: id, text: "Hello", options: SendOptions(attachments: [image])) {
            deltas.yield($0)
        }
        deltas.finish()
        var received = ""
        for await delta in stream { received.append(delta) }
        XCTAssertEqual(received, "Preview answer")
        XCTAssertEqual(received, reply)
        let history = try await session.openChat(id)
        XCTAssertEqual(history.messages.map(\.text), ["Hello", reply])
        let imageId = try XCTUnwrap(history.messages.first?.imageIds.first)
        let read = try await session.readImage(threadId: id, imageId: imageId)
        XCTAssertEqual(read.bytes, image.bytes)
        try await session.renameChat(threadId: id, title: "Renamed")
        let chats = try await session.listChats()
        XCTAssertEqual(chats.chats.first?.title, "Renamed")
        let files = try await session.listWorkspaceFiles(threadId: id, limit: 1)
        XCTAssertEqual(files.files.map(\.path), ["empty"])
        XCTAssertTrue(files.truncated)
        let listed = try await session.listWorkspaceFiles(threadId: id, prefix: "src")
        XCTAssertEqual(listed.files.map(\.mediaType), ["application/javascript"])
        let empty = try await session.readWorkspaceFile(threadId: id, path: "empty")
        XCTAssertTrue(empty.bytes.isEmpty)
        let unchanged = try await session.readWorkspaceFileIfChanged(
            threadId: id, path: "empty", ifNoneMatchSha256: empty.sha256)
        XCTAssertNil(unchanged)
        _ = try await session.requestAccess(.chat)
        do {
            _ = try await session.readWorkspaceFile(threadId: id, path: "empty")
            XCTFail("Downgraded access read a workspace file")
        } catch let error as NearcordError { XCTAssertEqual(error.httpStatus, 403) }
        try await session.archiveChat(threadId: id)
        let after = try await session.listChats()
        XCTAssertTrue(after.chats.isEmpty)
        try await session.disconnect()
        let disconnected = await session.connectionState
        XCTAssertEqual(disconnected, .disconnected)
    }

    func testBackgroundReviewOwnsThreadAcrossReconnectAndIgnoresOldFinishes() async throws {
        let mock = MockNearcordSession(access: .fullAgent, backgroundReviews: true)
        let session = mock.session
        let id = try await session.newThread()
        let first = try await session.startReview(threadId: id)
        XCTAssertNil(first["type"])
        let oldTurn = try first.requiredString("turnId")
        await mock.setConnectionState(.reconnecting)
        await mock.setConnectionState(.connectedLAN)
        do {
            _ = try await session.send(threadId: id, text: "busy")
            XCTFail("Accepted a turn over a background review")
        } catch let error as NearcordError { XCTAssertEqual(error.code, "thread_busy") }
        let sibling = try await session.newBackgroundThread()
        _ = try await session.send(threadId: sibling, text: "free")
        try await session.cancelReview(threadId: id)
        let next = try await session.startReview(threadId: id)
        let newTurn = try next.requiredString("turnId")
        XCTAssertNotEqual(newTurn, oldTurn)
        let late = await mock.finishReview(threadId: id, turnId: oldTurn)
        XCTAssertFalse(late)
        do {
            _ = try await session.startReview(threadId: id)
            XCTFail("Late finish released another review")
        } catch let error as NearcordError { XCTAssertEqual(error.code, "thread_busy") }
        let done = await mock.finishReview(threadId: id, turnId: newTurn)
        XCTAssertTrue(done)
        _ = try await session.send(threadId: id, text: "done")
        _ = try await session.startReview(threadId: id)
        try await session.requestAccess(.chat)
        try await session.requestAccess(.fullAgent)
        do {
            try await session.cancelReview(threadId: id)
            XCTFail("Stale review survived grant downgrade")
        } catch let error as NearcordError { XCTAssertEqual(error.code, "no_active_turn") }
    }

    func testReviewHandlerEventsAndFileVisibility() async throws {
        let progress: JSONObject = ["type": "mcp_tool_progress", "itemId": "call", "message": "tick"]
        let mock = MockNearcordSession(
            access: .fullAgent,
            workspaceFiles: [
                ".git/config": Data(), "books/.draft/sample.pdf": Data(),
                String(repeating: "deep/", count: 16) + "leaf.txt": Data(), "file.txt": Data(),
            ]
        ) { request in
            MockTurnOutcome(reply: request.review ? "checked" : "reply", events: [progress])
        }
        let session = mock.session
        let id = try await session.newThread()
        let (stream, events) = AsyncStream<TurnEvent>.makeStream()
        let review = try await session.startReview(threadId: id, onEvent: { events.yield($0) })
        events.finish()
        XCTAssertEqual(review["reply"], "checked")
        var received: [TurnEvent] = []
        for await event in stream { received.append(event) }
        XCTAssertEqual(
            received,
            [
                .turnStarted(["type": "turn_started", "turnId": try XCTUnwrap(review["turnId"])]),
                .mcpToolProgress(progress),
            ])
        let history = try await session.history(threadId: id)
        XCTAssertTrue(history.messages.isEmpty)
        let visible = try await session.listWorkspaceFiles(threadId: id)
        XCTAssertTrue(visible.truncated)
        XCTAssertEqual(visible.files.map(\.path), ["file.txt"])
        let explicit = try await session.listWorkspaceFiles(threadId: id, prefix: "books/.draft")
        XCTAssertEqual(explicit.files.map(\.mediaType), ["application/pdf"])
        do {
            _ = try await session.listWorkspaceFiles(threadId: id, prefix: "absent")
            XCTFail("Missing path was listed")
        } catch let error as NearcordError { XCTAssertEqual(error.code, "not_found") }
    }

    func testConcurrentInteractionDuringSendAndReview() async throws {
        let mock = MockNearcordSession(access: .fullAgent)
        let id = try await mock.session.newThread()
        let interaction = try await mock.enqueueInteraction(
            threadId: id, kind: .command,
            data: ["availableDecisions": .array(["cancel"])])
        let (stream, events) = AsyncStream<TurnEvent>.makeStream()
        let send = Task {
            defer { events.finish() }
            return try await mock.session.send(threadId: id, text: "hello", onEvent: { events.yield($0) })
        }
        var seen = false
        var seenResolvedReason: String?
        var seenMessageDeltaItemId: String?
        for await event in stream {
            if case .interactionRequested(let request) = event {
                seen = true
                XCTAssertEqual(request.id, interaction)
                XCTAssertEqual(request.availableDecisions, ["cancel"])
                let pending = try await mock.session.pendingInteractions(threadId: id, id: interaction)
                XCTAssertEqual(pending.first?.id, interaction)
                try await mock.session.respondInteraction(
                    threadId: id, id: interaction, response: .command(decision: "cancel"))
            } else if case .interactionResolved(let payload) = event {
                seenResolvedReason = payload["reason"]?.string
            } else if case .messageDelta(let payload) = event {
                seenMessageDeltaItemId = payload["itemId"]?.string
            }
        }
        let answer = try await send.value
        XCTAssertEqual(answer, "Hello from Nearcord!")
        XCTAssertTrue(seen)
        XCTAssertEqual(seenResolvedReason, "answered")
        XCTAssertNotNil(seenMessageDeltaItemId)
        XCTAssertFalse(seenMessageDeltaItemId?.isEmpty ?? true)
        let review = try await mock.session.startReview(threadId: id, instructions: "Review source")
        XCTAssertEqual(review["started"], true)
        XCTAssertEqual(review["type"], "done")
        XCTAssertEqual(review["reply"], "Hello from Nearcord!")
        let stuckReview = await mock.session.captureCurrentTurnCancellation()
        XCTAssertNil(stuckReview, "Completed review must not remain tracked in reviews")
    }

    func testEmptyDecisionsStayPendingUntilExplicitCancellation() async throws {
        let mock = MockNearcordSession(access: .fullAgent)
        let id = try await mock.session.newThread()
        let interaction = try await mock.enqueueInteraction(
            threadId: id, kind: .command,
            data: ["availableDecisions": .array([])])
        let (stream, events) = AsyncStream<TurnEvent>.makeStream()
        let send = Task {
            defer { events.finish() }
            return try await mock.session.send(threadId: id, text: "hello", onEvent: { events.yield($0) })
        }
        for await event in stream {
            if case .interactionRequested(let request) = event {
                XCTAssertEqual(request.availableDecisions, [])
                do {
                    try await mock.session.respondInteraction(
                        threadId: id, id: interaction, response: .command(decision: "decline"))
                    XCTFail("Accepted an unavailable decision")
                } catch let error as NearcordError {
                    XCTAssertEqual(error.httpStatus, 400)
                    XCTAssertEqual(error.code, "invalid_interaction_response")
                }
                do {
                    try await mock.session.respondInteraction(
                        threadId: id,
                        id: interaction,
                        response: .command(
                            decision: .object([
                                "acceptWithExecpolicyAmendment": .object(["execpolicy_amendment": .array(["ls"])])
                            ]))
                    )
                    XCTFail("Accepted an unavailable structured decision")
                } catch let error as NearcordError {
                    XCTAssertEqual(error.httpStatus, 400)
                    XCTAssertEqual(error.code, "invalid_interaction_response")
                }
                await mock.session.cancelCurrentTurn()
            }
        }
        switch await send.result {
        case .success: XCTFail("The cancelled turn completed")
        case .failure: break
        }
        let pending = try await mock.session.pendingInteractions(threadId: id)
        XCTAssertTrue(pending.isEmpty)
    }

    func testMockLiveCatalogBindingAndCallReplay() async throws {
        let mock = MockNearcordSession()
        let session = mock.session
        let sdp = "v=0\r\nm=audio 9 RTP/AVP 0\r\n"
        let functions = try LiveFunctions(maxConcurrentCalls: 2)
        try functions.register(name: "lookup", description: "Lookup") { call in
            try await call.steer("correction")
            return try .success(["ok": true])
        }
        let sid = UUID().uuidString.lowercased()
        _ = try await session.newThread()
        do {
            _ = try await session.startLive(
                sessionId: sid, offerSdp: sdp, options: LiveStartOptions(liveFunctions: functions))
            XCTFail("Attached a catalog to an existing plain thread")
        } catch let error as NearcordError {
            XCTAssertEqual(error.code, "live_catalog_mismatch")
            XCTAssertEqual(error.httpStatus, 409)
        }
        let id = try await session.newThread(ThreadOptions(mode: "voice", access: .chat, liveFunctions: functions))
        _ = try await session.startLive(
            sessionId: sid, offerSdp: sdp, options: LiveStartOptions(liveFunctions: functions))
        try await session.appendLiveText(sessionId: sid, text: "one", role: "user")
        try await session.speakLive(sessionId: sid, text: "two")
        let key = try await mock.enqueueLiveFunctionCall(threadId: id, name: "lookup", callId: "unique")
        let duplicate = try await mock.enqueueLiveFunctionCall(threadId: id, name: "lookup", callId: "unique")
        XCTAssertEqual(key, duplicate)
        for _ in 0..<200 {
            if await mock.liveFunctionResult(threadId: id, requestId: key) != nil { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        let result = await mock.liveFunctionResult(threadId: id, requestId: key)
        XCTAssertEqual(result?["success"], true)
        let stats = try await functions.diagnostics()
        XCTAssertEqual(stats.handlerRuns, 1)
        XCTAssertEqual(stats.userFinals, 1)
        XCTAssertEqual(stats.toolRequests, 2)
        XCTAssertEqual(stats.issued, 1)
        XCTAssertEqual(stats.pending, 0)
        let lines = try await session.stopLive(sessionId: sid)
        XCTAssertEqual(lines?.map(\.text), ["one", "two"])
        let steered = await mock.steeredLiveTexts(threadId: id)
        XCTAssertEqual(steered, ["correction"])
        let fresh = MockNearcordSession()
        _ = try await fresh.session.startLive(
            sessionId: sid, offerSdp: sdp, options: LiveStartOptions(liveFunctions: functions))
        _ = try await fresh.session.stopLive(sessionId: sid)
    }

    func testMockProposedAmendments() async throws {
        let mock = MockNearcordSession(access: .fullAgent)
        let id = try await mock.session.newThread()
        let proposal: JSONValue = .object(["host": "example.invalid", "action": "allow"])
        let cmd: JSONValue = .array(["git", "status"])
        for (tag, key, field, value) in [
            ("acceptWithExecpolicyAmendment", "proposedExecpolicyAmendment", "execpolicy_amendment", cmd),
            ("applyNetworkPolicyAmendment", "proposedNetworkPolicyAmendments", "network_policy_amendment", proposal),
        ] {
            let data: JSONObject = [
                "availableDecisions": .array([.string(tag)]), key: value == cmd ? value : .array([value]),
            ]
            let which = try await mock.enqueueInteraction(threadId: id, kind: .command, data: data)
            let (stream, events) = AsyncStream<TurnEvent>.makeStream()
            let send = Task {
                defer { events.finish() }
                return try await mock.session.send(threadId: id, text: "policy", onEvent: { events.yield($0) })
            }
            for await event in stream {
                guard case .interactionRequested = event else { continue }
                let wrong: JSONValue = .object([tag: .object([field: .array(["other"])])])
                do {
                    try await mock.session.respondInteraction(
                        threadId: id, id: which, response: .command(decision: wrong))
                    XCTFail("Allowed an altered amendment")
                } catch let error as NearcordError { XCTAssertEqual(error.code, "invalid_interaction_response") }
                let allowed: JSONValue = .object([tag: .object([field: value])])
                try await mock.session.respondInteraction(
                    threadId: id, id: which, response: .raw(["decision": allowed]))
            }
            _ = try await send.value
        }
    }

    func testAccessAndLargePDFMock() async throws {
        let bytes = Data("%PDF-1.7".utf8) + Data(repeating: 255, count: (8 << 20) - 8)
        let pdf = try Attachment(mediaType: "application/pdf", bytes: bytes)
        let mock = MockNearcordSession { request in
            XCTAssertEqual(request.attachments.first?.bytes, bytes)
            return MockTurnOutcome(reply: "Read PDF")
        }
        let id = try await mock.session.newThread()
        let reply = try await mock.session.send(threadId: id, options: SendOptions(attachments: [pdf]))
        XCTAssertEqual(reply, "Read PDF")
        await mock.setConnectionState(.bridgeOffline)
        let offline = try await mock.session.verifyPairing()
        XCTAssertEqual(offline, .offline)
        await mock.setConnectionState(.connectedRelay)
        let ready = try await mock.session.verifyPairing()
        XCTAssertEqual(ready, .connected)
        let denied = MockNearcordSession { _ in MockTurnOutcome(reply: "ok", updatedFiles: ["x": Data()]) }
        let chat = try await denied.session.newThread()
        do {
            _ = try await denied.session.send(threadId: chat, text: "file")
            XCTFail("Allowed file changes in a chat-only thread")
        } catch let error as NearcordError { XCTAssertEqual(error.code, "access_denied") }
    }

    func testLiveSignalingFixture() async throws {
        let sdp = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"
        let mock = MockNearcordSession(liveAnswerSDP: sdp)
        let voice = try await mock.session.voiceCatalog()
        XCTAssertEqual(voice.currentVoice, "maple")
        try await mock.session.selectVoice("maple")
        let id = UUID().uuidString.lowercased()
        let answer = try await mock.session.startLive(sessionId: id, offerSdp: sdp)
        XCTAssertEqual(answer, sdp)
        try await mock.session.appendLiveText(sessionId: id, text: "Hello", role: "user")
        let transcript = try await mock.session.stopLive(sessionId: id)
        XCTAssertEqual(transcript?.map(\.text), ["Hello"])
    }

    func testStructuredDecisionValidatedAgainstAvailableDecisions() async throws {
        let mock = MockNearcordSession(access: .fullAgent)
        let id = try await mock.session.newThread()
        let allowedPolicy: JSONValue = .object([
            "acceptWithExecpolicyAmendment": .object(["execpolicy_amendment": .array(["git", "status"])])
        ])
        let disallowedPolicy: JSONValue = .object([
            "acceptWithExecpolicyAmendment": .object(["execpolicy_amendment": .array(["rm", "-rf"])])
        ])
        let interaction = try await mock.enqueueInteraction(
            threadId: id,
            kind: .command,
            data: ["availableDecisions": .array([allowedPolicy, "cancel"])]
        )
        let (stream, events) = AsyncStream<TurnEvent>.makeStream()
        let send = Task {
            defer { events.finish() }
            return try await mock.session.send(threadId: id, text: "check status", onEvent: { events.yield($0) })
        }
        for await event in stream {
            if case .interactionRequested = event {
                do {
                    try await mock.session.respondInteraction(
                        threadId: id, id: interaction, response: .command(decision: disallowedPolicy))
                    XCTFail("Accepted disallowed structured decision")
                } catch let error as NearcordError {
                    XCTAssertEqual(error.httpStatus, 400)
                    XCTAssertEqual(error.code, "invalid_interaction_response")
                }
                try await mock.session.respondInteraction(
                    threadId: id, id: interaction, response: .command(decision: allowedPolicy))
            }
        }
        _ = try await send.value
    }
}
