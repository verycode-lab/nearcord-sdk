import CryptoKit
import Foundation
import XCTest

@testable import NearcordSDK

private actor ScriptedTransport: SessionTransport {
    struct Call: Sendable {
        let path: String
        let body: JSONObject
        let options: RPCOptions
    }
    var outcomes: [Result<JSONObject, NearcordError>]
    var calls: [Call] = []
    init(_ outcomes: [Result<JSONObject, NearcordError>]) { self.outcomes = outcomes }
    func request(_ path: String, body: JSONObject, options: RPCOptions) async throws -> JSONObject {
        calls.append(Call(path: path, body: body, options: options))
        options.onDispatched?()
        guard !outcomes.isEmpty else { throw NearcordError("unexpected_request", path) }
        return try outcomes.removeFirst().get()
    }
    func close() {}
    func states() -> AsyncStream<ConnectionState> {
        AsyncStream {
            $0.yield(.connectedLAN)
            $0.finish()
        }
    }
}

@MainActor final class SessionTests: XCTestCase {
    func testReadImageRequiresMatchingCanonicalWireFormat() async throws {
        let id = "01234567-89ab-4cde-8f01-23456789abcd.jpg"
        let jpeg = Data([255, 216, 255] + Array(repeating: 0, count: 13))
        let valid: JSONObject = ["mediaType": "image/jpeg", "data": .string(fileBase64(jpeg))]
        let invalid: [JSONObject] = [
            ["mediaType": "image/gif", "data": "R0lGODlh"],
            ["mediaType": "image/jpeg", "data": .string(jpeg.base64EncodedString())],
            ["mediaType": "image/jpeg", "data": .string(fileBase64(jpeg) + "==")],
            ["mediaType": "image/jpeg", "data": .string(fileBase64(jpeg.prefix(15)))],
            ["mediaType": "image/jpeg", "data": .string(fileBase64(Data(count: 16)))],
            valid.merging(["extra": true]) { _, v in v },
        ]
        let transport = ScriptedTransport((invalid + [valid, valid]).map { .success($0) })
        let session = NearcordSession(transport: transport)
        for name in Array(repeating: id, count: invalid.count) + [id.replacingOccurrences(of: ".jpg", with: ".png")] {
            do {
                _ = try await session.readImage(threadId: "owned", imageId: name)
                XCTFail("Accepted invalid image")
            } catch let error as NearcordError { XCTAssertNotEqual(error.code, "unexpected_request") }
        }
        let downloaded = try await session.readImage(threadId: "owned", imageId: id)
        XCTAssertEqual(downloaded.bytes, jpeg)
    }

    func testNativeSkillOnlyTurnAndServiceTiers() throws {
        let skill = CodexInputItem(type: .skill, name: "review", path: "/skills/review/SKILL.md")
        let body = try SendOptions(inputItems: [skill]).body(text: nil, events: false)
        XCTAssertEqual(
            body["inputItems"],
            .array([.object(["type": "skill", "name": "review", "path": "/skills/review/SKILL.md"])]))
        XCTAssertThrowsError(
            try SendOptions(inputItems: [.init(type: .mention, name: "Docs", path: "")]).body(text: nil, events: false))
        let model = try sdkDecode(
            TextModel.self,
            [
                "id": "m", "displayName": "M", "supportedReasoningEfforts": .array([]),
                "isDefault": true, "defaultServiceTier": "fast",
                "serviceTiers": .array([.object(["id": "fast", "name": "Fast", "description": "Prioritized"])]),
            ])
        XCTAssertEqual(model.serviceTiers?.first?.id, model.defaultServiceTier)
        XCTAssertEqual(model.serviceTiers?.first?.description, "Prioritized")
    }

    func testRestoredSessionCancelsOnlyReviewOnSelectedThread() async throws {
        let wire = ScriptedTransport([
            .success(["interrupted": true]), .failure(NearcordError("no_active_turn", httpStatus: 409)),
        ])
        let session = NearcordSession(transport: wire)
        try await session.cancelReview(threadId: "restored")
        do {
            try await session.cancelReview(threadId: "restored")
            XCTFail("Already stopped")
        } catch let e as NearcordError { XCTAssertEqual(e.code, "no_active_turn") }
        let calls = await wire.calls
        XCTAssertEqual(calls.map(\.path), Array(repeating: "/v1/threads/restored/interrupt", count: 2))
        XCTAssertEqual(calls.map(\.body), Array(repeating: ["reviewOnly": true], count: 2))
    }

    func testReviewSurvivesDisconnectAndBusyThenInterruptsOriginalToken() async throws {
        for failure in [NearcordError("relay_closed"), NearcordError("bridge_offline", wsCode: 4404)] {
            let wire = ScriptedTransport([
                .failure(failure), .failure(NearcordError("thread_busy", httpStatus: 409)),
                .success(["interrupted": true]),
            ])
            let session = NearcordSession(transport: wire)
            do {
                _ = try await session.startReview(threadId: "a")
                XCTFail("Expected interruption")
            } catch let e as NearcordError { XCTAssertNil(e.httpStatus) }
            let handle = await session.captureCurrentTurnCancellation()
            XCTAssertNotNil(handle)
            do {
                _ = try await session.send(threadId: "a", text: "again")
                XCTFail("Expected busy")
            } catch let e as NearcordError { XCTAssertEqual(e.httpStatus, 409) }
            await session.cancelCurrentTurn()
            await handle?.cancel()
            let calls = await wire.calls
            XCTAssertEqual(
                calls.map(\.path), ["/v1/threads/a/review", "/v1/threads/a/messages", "/v1/threads/a/interrupt"])
            XCTAssertEqual(calls[0].body["clientTurnId"], calls[2].body["clientTurnId"])
            XCTAssertNotEqual(calls[1].body["clientTurnId"], calls[2].body["clientTurnId"])
            let after = await session.captureCurrentTurnCancellation()
            XCTAssertNil(after)
        }
    }

    func testReviewOnHTTPErrorIsTerminalAndStaleHandleCannotStopNewTurn() async throws {
        let wire = ScriptedTransport([
            .failure(NearcordError("busy", httpStatus: 429)), .success(["started": true]),
            .success(["reply": "done"]),
        ])
        let session = NearcordSession(transport: wire)
        do {
            _ = try await session.startReview(threadId: "t")
            XCTFail()
        } catch {}
        let failed = await session.captureCurrentTurnCancellation()
        XCTAssertNil(failed)
        _ = try await session.startReview(threadId: "t")
        let handle = await session.captureCurrentTurnCancellation()
        XCTAssertNotNil(handle)
        _ = try await session.send(threadId: "t", text: "next")
        await handle?.cancel()
        let count = await wire.calls.count
        XCTAssertEqual(count, 3)
    }

    func testConditionalWorkspaceAndValidationBeforeRequest() async throws {
        let sha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        let entry: JSONObject = ["path": "dir/empty", "size": 0, "mtimeMs": 1, "mediaType": "text/plain"]
        let metadata = entry.merging(["sha256": .string(sha)]) { $1 }
        let wire = ScriptedTransport([
            .success(["files": .array([.object(entry)]), "truncated": false]),
            .success(metadata.merging(["data": ""]) { $1 }),
            .success(metadata.merging(["notModified": true]) { $1 }),
            .failure(NearcordError("file_too_large", httpStatus: 413)),
        ])
        let session = NearcordSession(transport: wire)
        for path in ["../secret", "a//b", "/x", "a\\b", "c:x", ".", "x/", "a\u{0}b"] {
            do {
                _ = try await session.readWorkspaceFile(threadId: "t", path: path)
                XCTFail(path)
            } catch {}
        }
        let list = try await session.listWorkspaceFiles(threadId: "t", prefix: "dir", limit: 1)
        XCTAssertEqual(list.files.first?.path, "dir/empty")
        let empty = try await session.readWorkspaceFile(threadId: "t", path: "dir/empty")
        XCTAssertTrue(empty.bytes.isEmpty)
        let same = try await session.readWorkspaceFileIfChanged(
            threadId: "t", path: "dir/empty", ifNoneMatchSha256: sha)
        XCTAssertNil(same)
        do {
            _ = try await session.readWorkspaceFile(threadId: "t", path: "large")
            XCTFail()
        } catch let e as NearcordError {
            XCTAssertEqual(e.code, "file_too_large")
            XCTAssertEqual(e.httpStatus, 413)
        }
        let calls = await wire.calls
        XCTAssertEqual(calls.map(\.options.limit), [2 << 20, 12 << 20, 12 << 20, 12 << 20])
        XCTAssertEqual(calls[2].body["ifNoneMatch"], .string(sha))
        for bad in ["=", "AQ", "AB", "+w", "__=="] {
            XCTAssertThrowsError(
                try WorkspaceFile.parse(metadata.merging(["data": .string(bad)]) { $1 }, path: "dir/empty", digest: nil)
            )
        }
        XCTAssertThrowsError(
            try WorkspaceFile.parse(
                metadata.merging(["sha256": .string(String(repeating: "a", count: 64)), "data": ""]) { $1 },
                path: "dir/empty", digest: nil))
    }

    func testAllInteractionKindsAndUnknownEventsRemainVisible() async throws {
        let variants: [(String, InteractionKind)] = [
            ("command", .command), ("file_change", .fileChange),
            ("permissions", .permissions), ("user_input", .userInput), ("mcp_elicitation", .mcpElicitation),
        ]
        var rows: [JSONValue] = []
        for (wire, kind) in variants {
            let row: JSONObject = [
                "id": .string(UUID().uuidString.lowercased()), "turnId": "turn", "kind": .string(wire),
                "expiresAt": 5, "data": .object(["availableDecisions": .array([]), "default": "cancel"]),
            ]
            rows.append(.object(row))
            guard
                case .interactionRequested(let event) = TurnEvent([
                    "type": "interaction_requested", "interaction": .object(row),
                ])
            else { return XCTFail("Missing interaction") }
            XCTAssertEqual(event.kind, kind)
            XCTAssertEqual(event.availableDecisions, [])
            XCTAssertEqual(event.data["default"], "cancel")
        }
        let wire = ScriptedTransport([.success(["interactions": .array(rows)]), .success(["resolved": true])])
        let session = NearcordSession(transport: wire)
        let list = try await session.pendingInteractions(threadId: "t")
        XCTAssertEqual(list.map(\.kind), variants.map(\.1))
        try await session.respondInteraction(threadId: "t", id: list[0].id, response: .command(decision: "cancel"))
        let response = await wire.calls.last?.body
        XCTAssertEqual(response, ["id": .string(list[0].id), "decision": "cancel"])
        let params: JSONObject = ["arbitrary": 1]
        XCTAssertEqual(
            TurnEvent(["type": "raw", "method": "future/notification", "params": .object(params)]),
            .raw(method: "future/notification", payload: params))
    }

    func testPagedApprovalsAndStrictPermissionResponse() async throws {
        let id = UUID().uuidString.lowercased()
        let expired = UUID().uuidString.lowercased()
        let first = "{\"data\":{\"reason\":\"🧪\"},"
        let last = "\"id\":\"\(id)\",\"turnId\":\"turn\",\"kind\":\"permissions\",\"expiresAt\":10}"
        let wire = ScriptedTransport([
            .success(["ids": .array([.string(expired), .string(id)])]), .success(["interactions": .array([])]),
            .success(["chunk": .string(first), "nextOffset": .integer(Int64(first.utf16.count))]),
            .success(["chunk": .string(last), "nextOffset": .null]), .success(["resolved": true]),
        ])
        let session = NearcordSession(transport: wire)
        let rows = try await session.pendingInteractions(threadId: "t")
        XCTAssertEqual(rows.map(\.id), [id])
        XCTAssertEqual(rows[0].data["reason"], "🧪")
        try await session.respondInteraction(
            threadId: "t", id: id,
            response: .permissions(
                decision: "accept", scope: "turn", permissions: [:], strictAutoReview: false))
        let calls = await wire.calls
        XCTAssertEqual(calls[3].body["offset"], .integer(Int64(first.utf16.count)))
        XCTAssertEqual(calls.last?.body["strictAutoReview"], false)
    }

    func testAttachmentFactoriesPreserveValidationAndImageDetail() throws {
        let jpg = Data([255, 216, 255] + Array(repeating: 0, count: 13))
        let png = Data([137, 80, 78, 71, 13, 10, 26, 10] + Array(repeating: 0, count: 8))
        let webp = Data("RIFF0000WEBP0000".utf8)
        XCTAssertEqual(
            try Attachment.jpeg(jpg, filename: "image.jpg", detail: "high"),
            try Attachment(mediaType: "image/jpeg", bytes: jpg, filename: "image.jpg", detail: "high"))
        XCTAssertEqual(try Attachment.png(png, detail: "low").detail, "low")
        XCTAssertEqual(try Attachment.webp(webp).mediaType, "image/webp")
        XCTAssertEqual(try Attachment.audio("audio/wav", bytes: Data("RIFF0000WAVE".utf8)).mediaType, "audio/wav")
        XCTAssertEqual(try Attachment.pdf(Data("%PDF-1.7".utf8), filename: "menu.pdf").filename, "menu.pdf")
        XCTAssertEqual(try Attachment.json(Data("{}".utf8)).mediaType, "application/json")
        XCTAssertEqual(try Attachment.text(Data("Test".utf8)).mediaType, "text/plain")
        XCTAssertEqual(try Attachment.csv(Data("a,b".utf8)).mediaType, "text/csv")
        XCTAssertThrowsError(try Attachment.audio("image/jpeg", bytes: jpg))
        XCTAssertThrowsError(try Attachment.pdf(jpg))
        XCTAssertThrowsError(try Attachment.json(Data([0xef, 0xbb, 0xbf, 91, 93])))
        XCTAssertThrowsError(try Attachment.png(png, detail: "invalid"))
    }

    func testJSONAttachmentChecksOriginalTokensBeforeDecoding() throws {
        for input in [
            #"{"n":1,"n":1e400}"#, #"{"n":-1e400,"n":1}"#, #"{"n":1,"n":01}"#,
            #"[{"n":0},]"#, #"{"n":+1}"#, #"{"n":.1}"#, "1.", "-0e", "0e+-1",
            #""\u123""#, #""\u000X""#, #""\x01""#, "\"bad\tstring\"", "true false",
            "null,", "NaN", "[", "{}\0",
        ] {
            let bytes = Data(input.utf8)
            XCTAssertThrowsError(try Attachment.json(bytes), input)
        }
        for input in [
            #"{"s":"\\\"\b\f\n\r\t\/\u1234","n":-2.0e+4}"#, #""\ud800""#, #""\ud83c\udf32""#,
            #"{"n":1,"n":0,"text":"1e999"}"#, " [ true, false, null, {}, [], 1E-5 ]\n", "1e-500",
            String(repeating: "[", count: 12) + "0" + String(repeating: "]", count: 12),
        ] {
            let bytes = Data(input.utf8)
            XCTAssertEqual(try Attachment.json(bytes).bytes, bytes)
        }
        let deep = String(repeating: "[", count: 13) + "0" + String(repeating: "]", count: 13)
        XCTAssertThrowsError(try Attachment.json(Data(deep.utf8)))
    }

    func testAttachmentLimitsSignaturesAndImmutableBytes() throws {
        var data = Data("%PDF-1.6".utf8)
        let file = try Attachment(mediaType: "application/pdf", bytes: data, filename: "report.pdf")
        data[0] = 0
        XCTAssertNotEqual(file.bytes[0], data[0])
        for (type, input) in [
            ("image/png", Data(repeating: 0, count: 20)), ("text/plain", Data([255])),
            ("application/json", Data("{\"a\":1,}".utf8)), ("application/json", Data("[bad]".utf8)),
            ("text/csv", Data(repeating: 32, count: (256 << 10) + 1)),
        ] {
            XCTAssertThrowsError(try Attachment(mediaType: type, bytes: input))
        }
        XCTAssertThrowsError(try Attachment(mediaType: "text/plain", bytes: Data([65]), filename: "../escape"))
        XCTAssertThrowsError(try Attachment.upload(Array(repeating: file, count: 5)))
        let bytes = Data("%PDF-1.7".utf8) + Data(repeating: 42, count: (8 << 20) - 8)
        let large = try Attachment(
            mediaType: "application/pdf", bytes: bytes, filename: String(repeating: "📝", count: 128))
        XCTAssertThrowsError(try Attachment(mediaType: "application/pdf", bytes: bytes + Data([0])))
        XCTAssertThrowsError(try Attachment.upload([large, file]))
        for name in [" file", "file ", "file\u{202e}", "a\u{2028}b", String(repeating: "📝", count: 129)] {
            XCTAssertThrowsError(try Attachment(mediaType: file.mediaType, bytes: file.bytes, filename: name))
        }
        for (type, text) in [
            ("audio/ogg", "OggS"), ("audio/mpeg", "ID3"), ("application/pdf", "%PDF-"),
            ("application/json", "\u{feff}{}"),
        ] {
            XCTAssertThrowsError(try Attachment(mediaType: type, bytes: Data(text.utf8)))
        }
        _ = try Attachment(mediaType: "application/json", bytes: Data(#"{"bracket":"]","ok":[1,2]}"#.utf8))
    }

    func testVerifyPairingReturnsOfflineOnHttp503BridgeOffline() async throws {
        let wire = ScriptedTransport([
            .failure(NearcordError("bridge_offline", httpStatus: 503)),
            .failure(NearcordError("http_error", httpStatus: 503)),
            .failure(NearcordError("pairing_revoked", httpStatus: 401)),
        ])
        let session = NearcordSession(transport: wire, deviceKind: .phone)
        let first = try await session.verifyPairing()
        XCTAssertEqual(first, .offline)
        let second = try await session.verifyPairing()
        XCTAssertEqual(second, .offline)
        let third = try await session.verifyPairing()
        XCTAssertEqual(third, .revoked)
    }

    func testInteractionResponseDeclineCancelAndRawCases() async throws {
        let id = UUID().uuidString.lowercased()
        let wire = ScriptedTransport([
            .success(["resolved": true]),
            .success(["resolved": true]),
            .success(["resolved": true]),
        ])
        let session = NearcordSession(transport: wire)
        try await session.respondInteraction(threadId: "t", id: id, response: .decline)
        try await session.respondInteraction(threadId: "t", id: id, response: .cancel)
        try await session.respondInteraction(
            threadId: "t", id: id, response: .raw(["decision": "custom", "extra": 42]))

        // Empty .raw or .raw containing "id" must fail locally before hitting transport.
        do {
            try await session.respondInteraction(threadId: "t", id: id, response: .raw([:]))
            XCTFail("Expected invalid_body for empty raw payload")
        } catch let e as NearcordError { XCTAssertEqual(e.code, "invalid_body") }
        do {
            try await session.respondInteraction(threadId: "t", id: id, response: .raw(["id": "injected"]))
            XCTFail("Expected invalid_body for raw payload containing id")
        } catch let e as NearcordError { XCTAssertEqual(e.code, "invalid_body") }

        let calls = await wire.calls
        XCTAssertEqual(calls.count, 3)
        XCTAssertEqual(calls[0].body, ["id": .string(id), "decision": "decline"])
        XCTAssertEqual(calls[1].body, ["id": .string(id), "decision": "cancel"])
        XCTAssertEqual(calls[2].body, ["id": .string(id), "decision": "custom", "extra": 42])
    }
}
