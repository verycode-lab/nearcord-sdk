import CryptoKit
import Foundation

/// The same turn fields received by Bridge. Attachments are decoded exactly once.
public struct MockTurnRequest: Sendable {
    public let threadId: String
    public let threadAccess: AccessLevel
    public let review: Bool
    public let interactionResponses: [String: JSONObject]
    public let steers: @Sendable () async -> [JSONObject]
    public let text: String
    public let attachments: [Attachment]
    public let stream: Bool
    /// Serialized turn options, including model, selection, input items and schema.
    public let options: JSONObject
    public var outputSchema: JSONObject? { options["outputSchema"]?.object }
}

public typealias MockTurnHandler = @Sendable (MockTurnRequest) async throws -> MockTurnOutcome

/// Result produced by a dynamic mock turn handler for previews, demos, and App Store review.
public struct MockTurnOutcome: Sendable {
    public var reply: String
    public var updatedFiles: [String: Data]
    public var deletedPaths: [String]
    /// Bridge event bodies, parsed by the same TurnEvent decoder as a paired session.
    public var events: [JSONObject]

    public init(
        reply: String, updatedFiles: [String: Data] = [:], deletedPaths: [String] = [], events: [JSONObject] = []
    ) {
        self.reply = reply
        self.updatedFiles = updatedFiles
        self.deletedPaths = deletedPaths
        self.events = events
    }
}

/// An in-memory Bridge for previews, App Store review, and tests. Pass its session to your application.
public struct MockNearcordSession: Sendable {
    public let session: NearcordSession
    private let transport: MockTransport

    public init(
        access: AccessLevel = .chat,
        reply: String = "Hello from Nearcord!",
        workspaceFiles: [String: Data] = [:],
        liveAnswerSDP: String? = "v=0\r\nm=audio 9 RTP/AVP 0\r\n",
        backgroundReviews: Bool = false,
        turnHandler: MockTurnHandler? = nil
    ) {
        let transport = MockTransport(
            access: access, reply: reply, files: workspaceFiles,
            liveAnswer: liveAnswerSDP, backgroundReviews: backgroundReviews, turnHandler: turnHandler)
        self.transport = transport
        self.session = NearcordSession(transport: transport, grantedAccess: access)
    }

    /// Completes only the matching native review when backgroundReviews is enabled.
    @discardableResult
    public func finishReview(threadId: String, turnId: String) async -> Bool {
        await transport.finishReview(threadId, turnId)
    }

    /// The next turn publishes this request and waits for respondInteraction or cancellation.
    @discardableResult
    public func enqueueInteraction(threadId: String, kind: InteractionKind, data: JSONObject) async throws -> String {
        try await transport.enqueueInteraction(threadId: threadId, kind: kind, data: data)
    }

    /// Enqueue a native Live tool request to be delivered to the active `LiveFunctions` poller.
    @discardableResult
    public func enqueueLiveFunctionCall(
        threadId: String,
        name: String,
        arguments: [String: String] = [:],
        turnId: String = "mock-live-turn",
        callId: String = UUID().uuidString.lowercased(),
        remainingMs: Int = 30_000
    ) async throws -> String {
        try await transport.enqueueLiveFunctionCall(
            threadId: threadId, name: name, arguments: arguments,
            turnId: turnId, callId: callId, remainingMs: remainingMs)
    }

    /// Read spoken phrases submitted via `speakLive` or `functionSpeech`.
    public func spokenLivePhrases(threadId: String) async -> [String] {
        await transport.spokenLivePhrases(threadId: threadId)
    }

    public func steeredLiveTexts(threadId: String) async -> [String] {
        await transport.observedLive(threadId)?.steeredTexts ?? []
    }

    public func liveFunctionResult(threadId: String, requestId: String) async -> JSONObject? {
        await transport.observedLive(threadId)?.calls.first { $0.id == requestId }?.result
    }

    public func setConnectionState(_ state: ConnectionState) async {
        await transport.change(state)
    }

    /// Edit one mock workspace or update the shared demo fixtures for all workspaces.
    public func setWorkspaceFile(threadId: String? = nil, path: String, data: Data?) async {
        await transport.setWorkspaceFile(threadId: threadId, path: path, data: data)
    }

    public func readMockWorkspaceFiles(threadId: String? = nil) async -> [String: Data] {
        await transport.readMockWorkspaceFiles(threadId: threadId)
    }
}

private struct MockThread {
    let access: AccessLevel
    var title: String
    var updatedAt = Int(Date().timeIntervalSince1970)
    var messages: [JSONValue] = []
    var interactions: [JSONObject] = []
    var responses: [String: JSONObject] = [:]
    var steers: [JSONObject] = []
    var images: [String: JSONObject] = [:]
    var declaredFunctions: [JSONValue]?
    var live: MockLiveState?
    var stopped: MockLiveState?
    var files: [String: Data] = [:]
}

private actor MockTransport: SessionTransport {
    private var access: AccessLevel
    private var closed = false
    private var connection: ConnectionState = .connectedRelay
    private var threads: [String: MockThread] = [:]
    private var subscribers: [UUID: AsyncStream<ConnectionState>.Continuation] = [:]
    private var waiting: [String: CheckedContinuation<Void, any Error>] = [:]
    private var active: [String: (id: String, review: Bool, background: Bool)] = [:]
    private let backgroundReviews: Bool
    private var voice = "maple"
    private let reply: String
    private var files: [String: Data]
    private let liveAnswer: String?
    private let turnHandler: MockTurnHandler?

    init(
        access: AccessLevel,
        reply: String,
        files: [String: Data],
        liveAnswer: String?,
        backgroundReviews: Bool,
        turnHandler: MockTurnHandler?
    ) {
        self.access = access
        self.reply = reply
        self.files = files
        self.liveAnswer = liveAnswer
        self.backgroundReviews = backgroundReviews
        self.turnHandler = turnHandler
    }

    func setWorkspaceFile(threadId: String?, path: String, data: Data?) {
        guard (try? workspacePath(path)) != nil else { return }
        if let threadId {
            if threads[threadId]?.access != .chat { threads[threadId]?.files[path] = data }
        } else {
            files[path] = data
            for id in Array(threads.keys) where threads[id]?.access != .chat { threads[id]?.files[path] = data }
        }
    }

    func readMockWorkspaceFiles(threadId: String?) -> [String: Data] {
        guard let threadId else { return files }
        return threads[threadId]?.files ?? [:]
    }

    func observedLive(_ id: String) -> MockLiveState? { threads[id]?.live ?? threads[id]?.stopped }

    func spokenLivePhrases(threadId: String) -> [String] {
        observedLive(threadId)?.spoken ?? []
    }

    private func endLive(_ id: String) {
        guard var live = threads[id]?.live else { return }
        live.wake(cancel: true)
        threads[id]?.stopped = live
        threads[id]?.live = nil
    }

    func change(_ state: ConnectionState) {
        guard !closed, state != connection else { return }
        connection = state
        closed = state == .disconnected || state == .pairingRevoked
        if state != .connectedRelay && state != .connectedLAN {
            for id in Array(active.keys) where closed || active[id]?.background != true { interrupt(id) }
            for id in Array(threads.keys) { endLive(id) }
        }
        for observer in subscribers.values {
            observer.yield(state)
            if closed { observer.finish() }
        }
        if closed { subscribers.removeAll() }
    }

    func finishReview(_ id: String, _ turn: String) -> Bool {
        guard active[id]?.background == true, active[id]?.id == turn else { return false }
        interrupt(id)
        return true
    }

    func close() { change(.disconnected) }

    func states() -> AsyncStream<ConnectionState> {
        let id = UUID()
        let (stream, continuation) = AsyncStream<ConnectionState>.makeStream(bufferingPolicy: .bufferingNewest(1))
        continuation.yield(connection)
        if closed {
            continuation.finish()
        } else {
            subscribers[id] = continuation
            continuation.onTermination = { [weak self] _ in Task { await self?.removeObserver(id) } }
        }
        return stream
    }

    private func removeObserver(_ id: UUID) { subscribers.removeValue(forKey: id) }

    private func permits(_ required: AccessLevel) -> Bool {
        access.permits(required)
    }

    private func check(_ needed: AccessLevel) throws {
        guard permits(needed) else { throw NearcordError("access_denied", httpStatus: 403) }
    }

    func enqueueInteraction(threadId: String, kind: InteractionKind, data: JSONObject) throws -> String {
        guard !closed, threads[threadId] != nil else { throw NearcordError("not_found", httpStatus: 404) }
        guard threads[threadId]?.access == .fullAgent, permits(.fullAgent) else {
            throw NearcordError("access_denied", httpStatus: 403)
        }
        guard active[threadId] == nil, threads[threadId]?.live == nil,
            (threads[threadId]?.interactions.count ?? 16) < 16
        else { throw NearcordError("thread_busy", httpStatus: 409) }
        let id = UUID().uuidString.lowercased()
        threads[threadId]?.interactions.append([
            "id": .string(id), "kind": .string(kind.rawValue), "data": .object(try MockInteractions.offer(kind, data)),
        ])
        return id
    }

    func enqueueLiveFunctionCall(
        threadId: String,
        name: String,
        arguments: [String: String],
        turnId: String,
        callId: String,
        remainingMs: Int
    ) throws -> String {
        guard !closed, let thread = threads[threadId], thread.live != nil else {
            throw NearcordError("live_inactive", httpStatus: 409)
        }
        try check(thread.access)
        guard let id = try threads[threadId]?.live?.enqueue(name, arguments, turnId, callId, remainingMs) else {
            throw NearcordError("live_inactive", httpStatus: 409)
        }
        return id
    }

    func request(_ path: String, body: JSONObject, options: RPCOptions) async throws -> JSONObject {
        guard !closed else { throw NearcordError("pairing_revoked", wsCode: 4403) }
        guard connection == .connectedRelay || connection == .connectedLAN else {
            throw NearcordError("bridge_offline", httpStatus: 503)
        }
        if let harness = body["harnessId"], harness != "codex" {
            throw NearcordError("harness_unavailable", httpStatus: 503)
        }
        if path == "/v1/session/access", let next = body["access"]?.string.flatMap(AccessLevel.init(rawValue:)),
            !permits(next)
        {
            await options.onSas?("123-456")
        }
        try Task.checkCancellation()
        guard !closed else { throw NearcordError("pairing_revoked", wsCode: 4403) }
        guard connection == .connectedRelay || connection == .connectedLAN else {
            throw NearcordError("bridge_offline", httpStatus: 503)
        }
        options.onDispatched?()
        switch path {
        case "/v1/session":
            return [
                "paired": true,
                "capabilities": .object([
                    "access": .string(access.rawValue),
                    "openOnComputer": false,
                ]),
            ]
        case "/v1/session/access":
            guard let next = AccessLevel(rawValue: try body.requiredString("access")) else {
                throw sdkInvalid("access")
            }
            access = next
            for id in Array(threads.keys) where threads[id].map({ !permits($0.access) }) == true {
                interrupt(id)
                endLive(id)
            }
            return ["access": .string(access.rawValue)]
        case "/v1/disconnect":
            close()
            return ["disconnected": true]
        case "/v1/capabilities": return capabilities()
        case "/v1/models":
            let model: JSONObject = [
                "id": "mock", "displayName": "Preview", "supportedReasoningEfforts": .array(["medium"]),
                "defaultReasoningEffort": "medium", "isDefault": true,
                "inputModalities": .array(["text", "image", "audio"]),
            ]
            return ["models": .array([.object(model)]), "defaults": .object(["model": "mock", "effort": "medium"])]
        case "/v1/projects":
            try check(.fullAgent)
            return ["projects": .array([])]
        case "/v1/skills":
            try check(.fullAgent)
            return ["skills": .array([])]
        case "/v1/collaboration-modes": return ["modes": .array([])]
        case "/v1/voices":
            return [
                "voices": .array([
                    .object(["voice": "maple", "name": "Maple"]), .object(["voice": "juniper", "name": "Juniper"]),
                ]), "currentVoice": .string(voice),
            ]
        case "/v1/voices/select":
            guard let next = body["voice"]?.string, ["maple", "juniper"].contains(next) else {
                throw NearcordError("invalid_voice", httpStatus: 400)
            }
            voice = next
            return ["currentVoice": .string(voice)]
        case "/v1/threads":
            let required = body["access"]?.string.flatMap(AccessLevel.init(rawValue:)) ?? access
            try check(required)
            guard body["cwd"] == nil || required == .fullAgent else {
                throw NearcordError("access_denied", httpStatus: 403)
            }
            let id = UUID().uuidString.lowercased()
            if liveAnswer == nil, body["liveFunctions"] != nil || body["mode"] == "voice" {
                throw NearcordError("live_unavailable", httpStatus: 501)
            }
            threads[id] = MockThread(
                access: required, title: body["title"]?.string ?? "Preview chat",
                declaredFunctions: MockLiveState.normalized(body["liveFunctions"]?.array),
                files: required == .chat ? [:] : files)
            return ["threadId": .string(id), "access": .string(required.rawValue)]
        case "/v1/threads/list":
            let chats = threads.sorted { ($0.value.updatedAt, $0.key) > ($1.value.updatedAt, $1.key) }.map {
                id, thread in
                JSONValue.object([
                    "id": .string(id), "title": .string(thread.title), "updatedAt": .integer(Int64(thread.updatedAt)),
                ])
            }
            return ["chats": .array(chats), "nextCursor": .null]
        default: break
        }
        let parts = path.split(separator: "/")
        guard parts.count >= 4, parts[0] == "v1", parts[1] == "threads" else {
            throw NearcordError("not_found", httpStatus: 404)
        }
        let id = String(parts[2])
        guard let thread = threads[id] else { throw NearcordError("not_found", httpStatus: 404) }
        let action = parts.dropFirst(3).joined(separator: "/")
        switch action {
        case "history":
            return [
                "access": .string(thread.access.rawValue), "messages": .array(thread.messages), "nextCursor": .null,
            ]
        case "rename":
            threads[id]?.title = try body.requiredString("title")
            return ["renamed": true]
        case "archive":
            interrupt(id)
            endLive(id)
            threads.removeValue(forKey: id)
            return ["archived": true]
        case "open-on-computer": throw NearcordError("open_unavailable", httpStatus: 501)
        case "image":
            guard let row = thread.images[try body.requiredString("id")] else {
                throw NearcordError("not_found", httpStatus: 404)
            }
            return row
        default: break
        }
        try check(thread.access)
        if action == "messages" || action == "steer", body["inputItems"] != nil || body["collaborationMode"] != nil,
            thread.access != .fullAgent
        {
            throw NearcordError("access_denied", httpStatus: 403)
        }
        switch action {
        case "messages": return try await performTurn(id: id, body: body, options: options)
        case "review":
            guard thread.access == .fullAgent else { throw NearcordError("access_denied", httpStatus: 403) }
            return try await performTurn(id: id, body: body, options: options, review: true)
        case "steer":
            guard let turn = active[id], body["clientTurnId"]?.string.map({ $0 == turn.id }) ?? true else {
                throw NearcordError("no_active_turn", httpStatus: 409)
            }
            threads[id]?.steers.append(body)
            return ["steered": true]
        case "compact": return ["compacted": true]
        case "interrupt":
            guard let turn = active[id], body["clientTurnId"]?.string.map({ $0 == turn.id }) ?? true,
                body["reviewOnly"]?.bool != true || turn.review
            else {
                throw NearcordError("no_active_turn", httpStatus: 409)
            }
            interrupt(id)
            return ["interrupted": true]
        case "interactions":
            guard thread.access == .fullAgent else { throw NearcordError("access_denied", httpStatus: 403) }
            guard active[id] != nil else { return ["interactions": .array([])] }
            let match = body["id"]?.string
            return [
                "interactions": .array(
                    thread.interactions.filter { match == nil || $0["id"]?.string == match }.map(JSONValue.object))
            ]
        case "interactions/respond":
            guard thread.access == .fullAgent else { throw NearcordError("access_denied", httpStatus: 403) }
            let which = try body.requiredString("id")
            guard let index = thread.interactions.firstIndex(where: { $0["id"]?.string == which }) else {
                throw NearcordError("interaction_expired", httpStatus: 409)
            }
            let request = thread.interactions[index]
            guard active[id] != nil, let expires = request["expiresAt"]?.int,
                expires > Int(Date().timeIntervalSince1970 * 1_000)
            else {
                throw NearcordError("interaction_expired", httpStatus: 409)
            }
            guard MockInteractions.accepts(request, body) else {
                throw NearcordError("invalid_interaction_response", httpStatus: 400)
            }
            threads[id]?.responses[which] = body
            threads[id]?.interactions.remove(at: index)
            if threads[id]?.interactions.isEmpty == true { waiting.removeValue(forKey: id)?.resume() }
            return ["resolved": true]
        case "workspace/list", "workspace/read":
            guard thread.access != .chat else { throw NearcordError("access_denied", httpStatus: 403) }
            return try workspace(action, body, thread.files)
        case "live":
            guard let liveAnswer else { throw NearcordError("live_unavailable", httpStatus: 501) }
            guard thread.live == nil, active[id] == nil else { throw NearcordError("thread_busy", httpStatus: 409) }
            let catalog = MockLiveState.normalized(body["liveFunctions"]?.array)
            if let catalog, catalog != thread.declaredFunctions {
                throw NearcordError("live_catalog_mismatch", httpStatus: 409)
            }
            threads[id]?.stopped = nil
            threads[id]?.live = MockLiveState(id: try body.requiredString("sessionId"), catalog: catalog ?? [])
            return ["sdp": .string(liveAnswer)]
        case "live/text":
            guard var live = thread.live, live.id == body["sessionId"]?.string else {
                throw NearcordError("live_inactive", httpStatus: 409)
            }
            if body["role"] == "user" {
                live.transcripts.append(
                    .object(["id": .string(UUID().uuidString.lowercased()), "text": body["text"] ?? "", "role": "user"])
                )
            }
            threads[id]?.live = live
            return ["appended": true]
        case "live/speech":
            guard var live = thread.live, live.id == body["sessionId"]?.string else {
                throw NearcordError("live_inactive", httpStatus: 409)
            }
            let spokenText = try body.requiredString("text")
            live.spoken.append(spokenText)
            live.transcripts.append(
                .object([
                    "id": .string(UUID().uuidString.lowercased()), "text": .string(spokenText), "role": "assistant",
                ]))
            threads[id]?.live = live
            return ["requested": true]
        case "live/steer", "live/functions", "live/functions/respond", "live/functions/diagnostics", "live/stop":
            guard let live = thread.live, live.id == body["sessionId"]?.string else {
                throw NearcordError("live_inactive", httpStatus: 409)
            }
            switch action {
            case "live/steer":
                try threads[id]?.live?.steer(body)
                return ["steered": true]
            case "live/functions": return try await pollLiveFunctions(id, live.id, body)
            case "live/functions/respond":
                let key = try body.requiredString("id")
                guard let result = body["result"]?.object else { throw sdkInvalid("result") }
                return ["resolved": .bool(threads[id]?.live?.respond(key, result: result) == true)]
            case "live/functions/diagnostics": return threads[id]?.live?.diagnostics() ?? [:]
            default:
                endLive(id)
                return ["stopped": true, "transcriptsComplete": true, "transcripts": .array(live.transcripts)]
            }
        default: throw NearcordError("not_found", httpStatus: 404)
        }
    }

    private func pollLiveFunctions(_ id: String, _ session: String, _ body: JSONObject) async throws -> JSONObject {
        if let result = threads[id]?.live?.poll(body) { return result }
        guard let deadline = threads[id]?.live?.nextWake else { throw CancellationError() }
        let token = UUID()
        let timer = Task { [weak self] in
            try await Task.sleep(until: deadline, clock: .continuous)
            await self?.wakePoll(id, session, token, cancel: false)
        }
        defer { timer.cancel() }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (waiter: CheckedContinuation<Void, any Error>) in
                guard !Task.isCancelled, threads[id]?.live?.id == session else {
                    waiter.resume(throwing: CancellationError())
                    return
                }
                threads[id]?.live?.wake()
                threads[id]?.live?.waiter = (token, waiter)
            }
        } onCancel: {
            Task { await self.wakePoll(id, session, token, cancel: true) }
        }
        try Task.checkCancellation()
        guard threads[id]?.live?.id == session else { throw CancellationError() }
        return threads[id]?.live?.poll(body) ?? ["request": .null]
    }

    private func wakePoll(_ id: String, _ session: String, _ token: UUID, cancel: Bool) {
        guard threads[id]?.live?.id == session, threads[id]?.live?.waiter?.token == token else { return }
        threads[id]?.live?.wake(cancel: cancel)
    }

    private func steers(_ id: String, _ turn: String) -> [JSONObject] {
        guard active[id]?.id == turn else { return [] }
        return threads[id]?.steers ?? []
    }

    private func interrupt(_ id: String) {
        threads[id]?.responses = [:]
        threads[id]?.steers = []
        active.removeValue(forKey: id)
        threads[id]?.interactions = []
        waiting.removeValue(forKey: id)?.resume(throwing: NearcordError("turn_interrupted", httpStatus: 409))
    }

    private func performTurn(id: String, body: JSONObject, options: RPCOptions, review: Bool = false) async throws
        -> JSONObject
    {
        guard active[id] == nil, threads[id]?.live == nil else { throw NearcordError("thread_busy", httpStatus: 409) }
        if body["outputSchema"] != nil && turnHandler == nil {
            throw NearcordError("mock_fixture_required", "Set turnHandler for structured replies.")
        }
        let turn = body["clientTurnId"]?.string ?? UUID().uuidString
        active[id] = (turn, review, false)
        defer {
            if active[id]?.id == turn && active[id]?.background != true {
                active.removeValue(forKey: id)
                threads[id]?.responses = [:]
                threads[id]?.steers = []
                threads[id]?.interactions = []
            }
        }
        options.onAccepted?()
        options.onEvent?(["type": "turn_started", "turnId": .string(turn)])
        if let queued = threads[id]?.interactions, !queued.isEmpty {
            let duration = min(300, options.timeout)
            let expiry = Int64(Date().addingTimeInterval(duration).timeIntervalSince1970 * 1_000)
            let requests = queued.map { request -> JSONObject in
                var row = request
                row["turnId"] = .string(turn)
                row["expiresAt"] = .integer(expiry)
                return row
            }
            threads[id]?.interactions = requests
            let timer = Task {
                do { try await Task.sleep(nanoseconds: UInt64(duration * 1_000_000_000)) } catch { return }
                if active[id]?.id == turn {
                    waiting.removeValue(forKey: id)?.resume(
                        throwing: NearcordError("interaction_expired", httpStatus: 409))
                }
            }
            defer { timer.cancel() }
            for request in requests {
                options.onEvent?(["type": "interaction_requested", "interaction": .object(request)])
            }
            try await withTaskCancellationHandler {
                try Task.checkCancellation()
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                    if active[id]?.id != turn || Task.isCancelled {
                        continuation.resume(throwing: CancellationError())
                    } else if threads[id]?.interactions.isEmpty == true {
                        continuation.resume()
                    } else {
                        waiting[id] = continuation
                    }
                }
            } onCancel: {
                Task { await self.cancelTurn(id: id, turn: turn) }
            }
            for request in requests {
                options.onEvent?([
                    "type": "interaction_resolved", "id": request["id"] ?? .null, "reason": "answered",
                    "turnId": .string(turn),
                ])
            }
        }
        try Task.checkCancellation()
        guard active[id]?.id == turn else { throw NearcordError("turn_interrupted", httpStatus: 409) }
        if review && backgroundReviews {
            active[id] = (turn, true, true)
            threads[id]?.responses = [:]
            return ["started": true, "reviewThreadId": .string(id), "turnId": .string(turn)]
        }
        let attachments = body["attachments"]?.array ?? []
        var decodedAttachments: [Attachment] = []
        var pendingImages: [String: JSONObject] = [:]
        var imageIds: [JSONValue] = []
        var audioCount: Int64 = 0
        for case .object(let file) in attachments {
            let media = try file.requiredString("mediaType")
            let raw = try fileBytes(file.requiredString("data"), max: Attachment.uploadLimit(media))
            decodedAttachments.append(
                try Attachment(
                    mediaType: media, bytes: raw,
                    filename: file["filename"]?.string, detail: file["detail"]?.string))
            if media.hasPrefix("image/") {
                let ext = media == "image/jpeg" ? "jpg" : String(media.dropFirst("image/".count))
                let key = UUID().uuidString.lowercased() + "." + ext
                pendingImages[key] = ["mediaType": .string(media), "data": file["data"] ?? ""]
                imageIds.append(.string(key))
            } else if media.hasPrefix("audio/") {
                audioCount += 1
            }
        }

        let outcome: MockTurnOutcome
        if let turnHandler {
            guard let state = threads[id] else { throw NearcordError("not_found", httpStatus: 404) }
            let request = MockTurnRequest(
                threadId: id, threadAccess: state.access, review: review, interactionResponses: state.responses,
                steers: { [weak self] in await self?.steers(id, turn) ?? [] },
                text: body["text"]?.string ?? "", attachments: decodedAttachments,
                stream: !review && options.stream,
                options: body.filter { !["text", "attachments", "clientTurnId"].contains($0.key) })
            outcome = try await turnHandler(request)
        } else {
            outcome = MockTurnOutcome(reply: reply)
        }
        // A slow fixture can outlive cancellation, disconnect, or a grant downgrade.
        try Task.checkCancellation()
        guard active[id]?.id == turn, !closed, let thread = threads[id], permits(thread.access) else {
            throw NearcordError("turn_interrupted", httpStatus: 409)
        }
        let resolvedReply = outcome.reply
        guard resolvedReply.utf8.count <= 1 << 20 else { throw sdkMalformed("reply size") }
        if body["outputSchema"] != nil
            && (try? JSONDecoder().decode(JSONValue.self, from: Data(resolvedReply.utf8))) == nil
        {
            throw NearcordError("invalid_structured_output")
        }
        if !outcome.updatedFiles.isEmpty || !outcome.deletedPaths.isEmpty {
            guard thread.access != .chat else { throw NearcordError("access_denied", httpStatus: 403) }
            for path in Array(outcome.updatedFiles.keys) + outcome.deletedPaths { _ = try workspacePath(path) }
            for dead in outcome.deletedPaths { threads[id]?.files.removeValue(forKey: dead) }
            for (path, data) in outcome.updatedFiles { threads[id]?.files[path] = data }
        }
        for event in outcome.events { options.onEvent?(event) }
        if review {
            return [
                "type": "done", "started": true, "reviewThreadId": .string(id), "turnId": .string(turn),
                "reply": .string(resolvedReply),
            ]
        }
        threads[id]?.images.merge(pendingImages) { _, value in value }

        var user: JSONObject = [
            "id": .string(UUID().uuidString.lowercased()), "role": "user", "text": body["text"] ?? "",
            "imageIds": .array(imageIds), "imageCount": .integer(Int64(imageIds.count)),
            "audioCount": .integer(audioCount),
        ]
        user["inputItems"] = body["inputItems"]
        let assistantId = UUID().uuidString.lowercased()
        let assistant: JSONObject = ["id": .string(assistantId), "role": "assistant", "text": .string(resolvedReply)]
        threads[id]?.messages.append(contentsOf: [.object(user), .object(assistant)])
        threads[id]?.updatedAt = Int(Date().timeIntervalSince1970)
        if options.stream && !resolvedReply.isEmpty {
            options.onDelta?(resolvedReply)
            options.onEvent?([
                "type": "message_delta", "itemId": .string(assistantId), "delta": .string(resolvedReply),
                "turnId": .string(turn),
            ])
        }
        return ["reply": .string(resolvedReply)]
    }

    private func cancelTurn(id: String, turn: String) {
        if active[id]?.id == turn { interrupt(id) }
    }

    private func capabilities() -> JSONObject {
        let media = [
            "image/jpeg", "image/png", "image/webp", "audio/wav", "audio/ogg", "audio/mpeg", "audio/mp4", "audio/m4a",
            "application/pdf", "application/json", "text/plain", "text/csv",
        ].map(JSONValue.string)
        let hasLive = liveAnswer != nil
        let capabilities: JSONObject = [
            "streaming": true,
            "acceptedMediaTypes": .array(media),
            "structuredOutput": true,
            "voiceLive": .bool(hasLive),
            "liveSpeech": .bool(hasLive),
            "liveFunctions": .bool(hasLive),
            "liveTransport": hasLive ? "openai-webrtc-sdp" : "none",
            "interactiveAgent": true,
            "turnEvents": true,
            "maxAccess": "full_agent",
        ]
        let harness: JSONObject = [
            "id": "codex", "name": "Codex (Preview)", "status": "ready", "enabled": true,
            "capabilities": .object(capabilities),
        ]
        return [
            "protocolVersion": 2, "bridgeVersion": "preview", "defaultHarness": "codex",
            "harnesses": .array([.object(harness)]),
        ]
    }

    private func workspace(_ action: String, _ body: JSONObject, _ files: [String: Data]) throws -> JSONObject {
        if action == "workspace/read" {
            let path = try workspacePath(body.requiredString("path"))
            guard let bytes = files[path] else { throw NearcordError("not_found", httpStatus: 404) }
            guard bytes.count <= 8 << 20 else { throw NearcordError("file_too_large", httpStatus: 413) }
            let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            var entry = fileEntry(path, bytes)
            entry["sha256"] = .string(hash)
            if body["ifNoneMatch"]?.string == hash {
                entry["notModified"] = true
            } else {
                entry["data"] = .string(fileBase64(bytes))
            }
            return entry
        }
        let prefix = try body["prefix"].map { try workspacePath($0.string ?? "", root: true) } ?? ""
        let hidden = body["includeHidden"]?.bool == true
        let limit = body["limit"]?.int ?? 500
        let directory = prefix.isEmpty ? "" : prefix + "/"
        let paths = files.keys.filter { $0.hasPrefix(directory) }.sorted {
            $0.utf16.lexicographicallyPrecedes($1.utf16)
        }
        if !prefix.isEmpty && paths.isEmpty { throw NearcordError("not_found", httpStatus: 404) }
        var entries: [JSONValue] = []
        var truncated = false
        for path in paths {
            let parts = path.dropFirst(directory.count).split(separator: "/")
            if !hidden && parts.contains(where: { $0.hasPrefix(".") }) { continue }
            if parts.dropLast().contains(where: { $0 == ".git" || $0 == "node_modules" }) { continue }
            if parts.count > 16 {
                truncated = true
                continue
            }
            if entries.count == limit {
                truncated = true
                break
            }
            entries.append(.object(fileEntry(path, files[path] ?? Data())))
        }
        return ["files": .array(entries), "truncated": .bool(truncated)]
    }

    private func fileEntry(_ path: String, _ bytes: Data) -> JSONObject {
        let media =
            [
                "html": "text/html", "js": "application/javascript", "mjs": "application/javascript", "css": "text/css",
                "json": "application/json", "svg": "image/svg+xml", "png": "image/png", "jpg": "image/jpeg",
                "jpeg": "image/jpeg",
                "webp": "image/webp", "wav": "audio/wav", "mp3": "audio/mpeg", "ogg": "audio/ogg",
                "glb": "model/gltf-binary",
                "gltf": "model/gltf+json", "woff2": "font/woff2", "gif": "image/gif", "mp4": "video/mp4",
                "wasm": "application/wasm", "pdf": "application/pdf", "csv": "text/csv", "txt": "text/plain",
                "md": "text/markdown",
            ][(path as NSString).pathExtension.lowercased()] ?? "application/octet-stream"
        return ["path": .string(path), "size": .integer(Int64(bytes.count)), "mtimeMs": 1, "mediaType": .string(media)]
    }
}
