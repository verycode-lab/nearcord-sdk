import Foundation

final class DispatchReceipt: @unchecked Sendable {
    private let lock = NSLock()
    private var sent = false
    func mark() { lock.withLock { sent = true } }
    var dispatched: Bool { lock.withLock { sent } }
}

public struct TurnCancellation: Sendable {
    let perform: @Sendable () async -> Void
    public func cancel() async { await perform() }
}

private final class CompletionFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var completed = false
    func markDone() { lock.withLock { completed = true } }
    var isDone: Bool { lock.withLock { completed } }
}

/// Scoped handle to a single submitted text turn. Never addresses a subsequent turn on the same chat.
public final class TurnHandle: @unchecked Sendable {
    public let threadId: String
    public let clientTurnId: String
    private weak var session: NearcordSession?
    private let task: Task<String, any Error>
    private let flag = CompletionFlag()

    init(
        threadId: String, clientTurnId: String, session: NearcordSession,
        run: @escaping @Sendable () async throws -> String
    ) {
        self.threadId = threadId
        self.clientTurnId = clientTurnId
        self.session = session
        let flag = self.flag
        self.task = Task {
            defer { flag.markDone() }
            return try await run()
        }
    }

    public var isDone: Bool {
        flag.isDone
    }

    public func result() async throws -> String {
        defer { flag.markDone() }
        return try await task.value
    }

    public func steer(text: String? = nil, attachments: [Attachment] = [], inputItems: [CodexInputItem] = [])
        async throws
    {
        guard let session else { throw NearcordError("disconnected") }
        try await session.steerScopedTurn(
            threadId: threadId, expectedTurnId: clientTurnId,
            text: text, attachments: attachments, inputItems: inputItems)
    }

    public func cancel() async {
        task.cancel()
        await session?.cancelScopedTurn(threadId: threadId, clientTurnId: clientTurnId)
    }
}

public actor NearcordSession {
    static let maxConcurrentTurns = 4

    let transport: any SessionTransport
    private let onForget: @Sendable () async throws -> Void
    private var open = true
    private var revoked = false
    private let deviceKind: DeviceKind?
    private var grantRevision = 0
    private var changingAccess = false
    private var stateObserver: Task<Void, Never>?
    public private(set) var grantedAccess: AccessLevel?
    public private(set) var canOpenOnComputer: Bool
    public internal(set) var currentThreadId: String?
    var changingThread = false
    var liveGeneration = UUID()
    var liveId: String?
    var liveThread: String?
    var liveConnected = false
    var liveFunctionsChannel: LiveFunctionChannel?
    var lastLive: (id: String, thread: String, lines: [LiveTranscriptLine]?)?
    private var eventListener: (@Sendable (TurnEvent) -> Void)?

    struct Turn: Sendable {
        let thread: String
        let id: String
        let review: Bool
        let receipt: DispatchReceipt
    }
    private var activeTurns: [String: (turn: Turn, task: Task<JSONObject, Error>)] = [:]
    private var reviews: [String: Turn] = [:]
    private var interrupts: Set<String> = []

    init(
        transport: any SessionTransport,
        deviceKind: DeviceKind? = nil,
        grantedAccess: AccessLevel? = nil,
        canOpenOnComputer: Bool = false,
        onForget: @escaping @Sendable () async throws -> Void = {}
    ) {
        self.transport = transport
        self.deviceKind = deviceKind
        self.grantedAccess = grantedAccess
        self.canOpenOnComputer = canOpenOnComputer
        self.onForget = onForget
        Task { [weak self] in await self?.observeRevocation() }
    }

    private func observeRevocation() {
        guard open else { return }
        stateObserver = Task { [weak self, transport] in
            await transport.setSessionCheck { [weak self] in
                let revision = await self?.currentGrantRevision() ?? -1
                return { [weak self] reply in
                    await self?.applySessionUpdate(reply, expectedRevision: revision)
                }
            }
            for await state in await transport.states() {
                if Task.isCancelled { break }
                if state == .pairingRevoked {
                    await self?.markRevoked()
                    break
                }
            }
        }
    }

    private func currentGrantRevision() -> Int { grantRevision }

    private func applySessionUpdate(_ reply: JSONObject, expectedRevision: Int) {
        guard open, !revoked, reply["paired"]?.bool == true,
            let caps = reply["capabilities"]?.object,
            let desktop = caps["openOnComputer"]?.bool,
            let access = caps["access"]?.string.flatMap(AccessLevel.init(rawValue:))
        else { return }
        if expectedRevision == grantRevision { grantedAccess = access }
        canOpenOnComputer = desktop
    }

    private func markRevoked() async {
        guard open else { return }
        revoked = true
        retire()
        try? await onForget()
        await transport.close()
    }

    deinit { stateObserver?.cancel() }

    public func pairingProof() async -> PairingProof? {
        guard open else { return nil }
        return await transport.pairingProof()
    }

    public func setEventListener(_ listener: (@Sendable (TurnEvent) -> Void)?) { eventListener = listener }
    public func observeConnection() async -> AsyncStream<ConnectionState> { await transport.states() }
    public var connectionState: ConnectionState {
        get async {
            if revoked { return .pairingRevoked }
            if !open { return .disconnected }
            var events = await observeConnection().makeAsyncIterator()
            return await events.next() ?? .disconnected
        }
    }

    public var activeLiveSessionId: String? { liveId }

    func requireIdleVoice() throws {
        if liveId != nil { throw NearcordError("live_busy") }
    }

    func ensureOpen() throws {
        if revoked { throw NearcordError("pairing_revoked") }
        guard open else { throw NearcordError("disconnected") }
    }

    /// First-party controller only. Authorization is checked on the Bridge for each request.
    @_spi(Signage) public func signageRequest(_ body: JSONObject) async throws -> JSONObject {
        try await rpc("/v1/signage", body, RPCOptions(limit: 8 * 1_048_576))
    }

    func rpc(_ path: String, _ body: JSONObject = [:], _ options: RPCOptions = RPCOptions()) async throws -> JSONObject
    {
        try ensureOpen()
        do {
            let result = try await transport.request(path, body: body, options: options)
            try ensureOpen()
            return result
        } catch let e as NearcordError
            where e.code == "pairing_revoked" || (e.httpStatus == 401 && e.code == "unauthorized")
        {
            await markRevoked()
            throw NearcordError("pairing_revoked", httpStatus: e.httpStatus, wsCode: e.wsCode)
        }
    }

    private func retire() {
        open = false
        stateObserver?.cancel()
        liveGeneration = UUID()
        liveFunctionsChannel?.close()
        liveFunctionsChannel = nil
        for entry in activeTurns.values { entry.task.cancel() }
        activeTurns.removeAll()
        reviews.removeAll()
        eventListener = nil
        liveId = nil
        liveThread = nil
        liveConnected = false
        lastLive = nil
        currentThreadId = nil
        grantedAccess = nil
        canOpenOnComputer = false
    }

    public func detach() async {
        guard open else { return }
        let call = liveId.flatMap { id in liveThread.map { (id, $0) } }
        retire()
        if let (id, thread) = call {
            _ = try? await transport.request(
                "/v1/threads/" + thread + "/live/stop", body: ["sessionId": .string(id)],
                options: RPCOptions(limit: (1 << 20) + 128, timeout: 3))
        }
        await transport.close()
    }

    public func disconnect() async throws {
        guard open else { return }
        let snapshot = Array(activeTurns.values.map(\.turn))
        retire()
        var storageError: (any Error)?
        do { try await onForget() } catch { storageError = error }
        for turn in snapshot where turn.receipt.dispatched {
            if let path = try? sdkThreadPath(turn.thread) + "/interrupt" {
                _ = try? await transport.request(
                    path, body: ["clientTurnId": .string(turn.id)],
                    options: RPCOptions(limit: 1024, timeout: 2))
            }
        }
        _ = try? await transport.request("/v1/disconnect", body: [:], options: RPCOptions(limit: 1024, timeout: 3))
        await transport.close()
        if let storageError { throw storageError }
    }

    public func verifyPairing() async throws -> PairingStatus {
        if revoked { return .revoked }
        let revision = grantRevision
        do {
            let body: JSONObject = deviceKind.map { ["deviceKind": .string($0.rawValue)] } ?? [:]
            let reply = try await rpc("/v1/session", body, RPCOptions(limit: 4096, timeout: 3))
            guard reply["paired"]?.bool == true, let caps = reply["capabilities"]?.object,
                let desktop = caps["openOnComputer"]?.bool,
                let access = caps["access"]?.string.flatMap(AccessLevel.init(rawValue:))
            else { throw sdkMalformed("session") }
            if revision == grantRevision { grantedAccess = access }
            canOpenOnComputer = desktop
            return .connected
        } catch let e as NearcordError where e.code == "pairing_revoked" { return .revoked } catch let e
            as NearcordError where isTransportLoss(e) || e.httpStatus == 503 || e.code == "bridge_offline"
        { return .offline }
    }

    @discardableResult public func requestAccess(
        _ access: AccessLevel,
        onSas: (@Sendable (String) async -> Void)? = nil
    ) async throws -> AccessLevel {
        guard !changingAccess else { throw NearcordError("access_changed") }
        changingAccess = true
        defer { changingAccess = false }
        let upgrade = access != .chat && grantedAccess?.permits(access) != true
        let reply = try await rpc(
            "/v1/session/access", ["access": .string(access.rawValue)],
            RPCOptions(limit: 1024, timeout: upgrade ? 70 : 10, onSas: upgrade ? onSas : nil))
        guard reply["access"]?.string == access.rawValue else { throw sdkMalformed("access") }
        grantRevision += 1
        grantedAccess = access
        return access
    }

    /// With no selected chat, a single active operation is unambiguous; never guess between siblings.
    private func selectedActiveTurn() -> Turn? {
        if let selected = currentThreadId {
            return activeTurns[selected]?.turn
        }
        guard reviews.isEmpty, activeTurns.count == 1 else { return nil }
        return activeTurns.values.first?.turn
    }

    public func captureCurrentTurnCancellation() -> TurnCancellation? {
        let candidates: [Turn]
        if let turn = selectedActiveTurn() {
            candidates = [turn]
        } else {
            let selected = reviews.values.filter { $0.thread == currentThreadId }
            candidates =
                selected.isEmpty && Set(reviews.values.map(\.thread)).count == 1 ? Array(reviews.values) : selected
        }
        guard open, !candidates.isEmpty else { return nil }
        return TurnCancellation { [weak self] in
            for turn in candidates { await self?.stop(turn) }
        }
    }

    /// Stop the active native review in this chat, including after process restart.
    public func cancelReview(threadId: String) async throws {
        let path = try sdkThreadPath(threadId) + "/interrupt"
        let known = reviews.values.filter { $0.thread == threadId }
        do {
            let response = try await rpc(path, ["reviewOnly": true], RPCOptions(limit: 1024, timeout: 5))
            guard response["interrupted"]?.bool == true else { throw sdkMalformed("interrupted") }
        } catch let error as NearcordError where error.code == "no_active_turn" {
            for turn in known { reviews.removeValue(forKey: turn.id) }
            throw error
        }
        for turn in known { reviews.removeValue(forKey: turn.id) }
    }

    public func cancelCurrentTurn() async { await captureCurrentTurnCancellation()?.cancel() }

    func cancelScopedTurn(threadId: String, clientTurnId: String) async {
        if let entry = activeTurns[threadId], entry.turn.id == clientTurnId {
            await stop(entry.turn)
        } else if let review = reviews[clientTurnId], review.thread == threadId {
            await stop(review)
        }
    }

    private func stop(_ turn: Turn) async {
        let matchesActive = activeTurns[turn.thread]?.turn.id == turn.id
        guard open, matchesActive || reviews[turn.id] != nil,
            interrupts.insert(turn.id).inserted
        else { return }
        defer { interrupts.remove(turn.id) }
        if matchesActive { activeTurns[turn.thread]?.task.cancel() }
        guard turn.receipt.dispatched else { return }
        if turn.review { reviews[turn.id] = turn }
        do {
            let reply = try await rpc(
                try sdkThreadPath(turn.thread) + "/interrupt", ["clientTurnId": .string(turn.id)],
                RPCOptions(limit: 1024, timeout: 3))
            if reply["interrupted"]?.bool == true { reviews.removeValue(forKey: turn.id) }
        } catch let e as NearcordError {
            if let status = e.httpStatus, (400..<500).contains(status), status != 429 {
                reviews.removeValue(forKey: turn.id)
            }
        } catch {}
    }

    private func beginTurn(thread: String, review: Bool, clientTurnId: String, body: JSONObject, options: RPCOptions)
        throws -> (Turn, Task<JSONObject, Error>)
    {
        if review {
            try requireIdleVoice()
        } else if liveId != nil && thread == liveThread {
            throw NearcordError("live_busy")
        }
        let path = try sdkThreadPath(thread) + (review ? "/review" : "/messages")
        try ensureOpen()
        try Task.checkCancellation()
        guard activeTurns[thread] == nil else {
            throw NearcordError("thread_busy", "Another turn is active in this chat.")
        }
        guard activeTurns.count < Self.maxConcurrentTurns else {
            throw NearcordError("too_many_requests", "Too many concurrent turns.")
        }
        let turn = Turn(thread: thread, id: clientTurnId, review: review, receipt: DispatchReceipt())
        var request = body
        request["clientTurnId"] = .string(turn.id)
        var wire = options
        wire.onDispatched = { turn.receipt.mark() }
        let task = Task { try await self.rpc(path, request, wire) }
        activeTurns[thread] = (turn, task)
        return (turn, task)
    }

    private func awaitTurn(thread: String, turn: Turn, task: Task<JSONObject, Error>) async throws -> JSONObject {
        defer {
            if activeTurns[thread]?.turn.id == turn.id {
                activeTurns.removeValue(forKey: thread)
            }
        }
        return try await withTaskCancellationHandler {
            let result: JSONObject
            do { result = try await task.value } catch {
                if turn.review, open, turn.receipt.dispatched, let e = error as? NearcordError, isTransportLoss(e) {
                    reviews[turn.id] = turn
                }
                throw error
            }
            try Task.checkCancellation()
            if task.isCancelled { throw CancellationError() }
            if turn.review && result["started"]?.bool != true { throw sdkMalformed("started") }
            reviews = reviews.filter { $0.value.thread != thread }
            if turn.review && result["type"]?.string != "done" { reviews[turn.id] = turn }
            return result
        } onCancel: {
            Task { await self.stop(turn) }
        }
    }

    private func runTurn(
        thread: String, review: Bool, clientTurnId: String = UUID().uuidString.lowercased(),
        body: JSONObject, options: RPCOptions
    ) async throws -> JSONObject {
        let (turn, task) = try beginTurn(
            thread: thread, review: review, clientTurnId: clientTurnId, body: body, options: options)
        return try await awaitTurn(thread: thread, turn: turn, task: task)
    }

    public func send(
        threadId: String, text: String? = nil, options: SendOptions = SendOptions(),
        onDelta: (@Sendable (String) -> Void)? = nil,
        onEvent: (@Sendable (TurnEvent) -> Void)? = nil
    ) async throws -> String {
        let listener = onEvent ?? eventListener
        let request = try options.body(text: text, events: options.stream && listener != nil)
        var wire = RPCOptions(
            limit: 6 * 1024 * 1024 + 128, timeout: 300, stream: options.stream, onDelta: options.stream ? onDelta : nil)
        if let listener, options.stream { wire.onEvent = { listener(TurnEvent($0)) } }
        let reply = try await runTurn(thread: threadId, review: false, body: request, options: wire).requiredString(
            "reply")
        guard reply.utf8.count <= 1 << 20 else { throw sdkMalformed("reply size") }
        return reply
    }

    /// Submit a text turn immediately and return a handle scoped to this exact turn.
    public func startTurn(
        threadId: String, text: String? = nil, options: SendOptions = SendOptions(),
        onDelta: (@Sendable (String) -> Void)? = nil,
        onEvent: (@Sendable (TurnEvent) -> Void)? = nil
    ) async throws -> TurnHandle {
        let listener = onEvent ?? eventListener
        let request = try options.body(text: text, events: options.stream && listener != nil)
        var wire = RPCOptions(
            limit: 6 * 1024 * 1024 + 128, timeout: 300, stream: options.stream, onDelta: options.stream ? onDelta : nil)
        if let listener, options.stream { wire.onEvent = { listener(TurnEvent($0)) } }
        let clientTurnId = UUID().uuidString.lowercased()
        let (turn, task) = try beginTurn(
            thread: threadId, review: false, clientTurnId: clientTurnId, body: request, options: wire)
        return TurnHandle(threadId: threadId, clientTurnId: clientTurnId, session: self) { [weak self] in
            guard let self else { throw NearcordError("disconnected") }
            let reply = try await self.awaitTurn(thread: threadId, turn: turn, task: task).requiredString("reply")
            guard reply.utf8.count <= 1 << 20 else { throw sdkMalformed("reply size") }
            return reply
        }
    }

    public func startReview(
        threadId: String, instructions: String? = nil, target: JSONObject? = nil,
        onEvent: (@Sendable (TurnEvent) -> Void)? = nil
    ) async throws -> JSONObject {
        guard instructions == nil || target == nil,
            instructions.map({ sdkText($0, max: 16384, multiline: true) }) != false
        else { throw sdkInvalid("review instructions") }
        var body: JSONObject = [:]
        body["instructions"] = instructions.map(JSONValue.string)
        body["target"] = target.map(JSONValue.object)
        var wire = RPCOptions(limit: 6 * 1024 * 1024 + 128, timeout: 300, stream: true)
        if let listener = onEvent ?? eventListener {
            body["events"] = true
            wire.onEvent = { listener(TurnEvent($0)) }
        }
        return try await runTurn(thread: threadId, review: true, body: body, options: wire)
    }

    public func steerTurn(
        threadId: String, text: String? = nil, attachments: [Attachment] = [], inputItems: [CodexInputItem] = []
    ) async throws {
        var body = try SendOptions(attachments: attachments, inputItems: inputItems).body(text: text, events: false)
        if let entry = activeTurns[threadId] { body["clientTurnId"] = .string(entry.turn.id) }
        try await confirmed(try sdkThreadPath(threadId) + "/steer", body, "steered")
    }

    func steerScopedTurn(
        threadId: String, expectedTurnId: String, text: String?, attachments: [Attachment], inputItems: [CodexInputItem]
    ) async throws {
        var body = try SendOptions(attachments: attachments, inputItems: inputItems).body(text: text, events: false)
        guard let entry = activeTurns[threadId], entry.turn.id == expectedTurnId, !entry.task.isCancelled else {
            throw NearcordError("no_active_turn", "Turn is no longer active.")
        }
        body["clientTurnId"] = .string(expectedTurnId)
        try await confirmed(try sdkThreadPath(threadId) + "/steer", body, "steered")
    }

    func confirmed(_ path: String, _ body: JSONObject, _ key: String) async throws {
        guard try await rpc(path, body, RPCOptions(limit: 1024))[key]?.bool == true else { throw sdkMalformed(key) }
    }
}

func isTransportLoss(_ e: NearcordError) -> Bool {
    e.httpStatus == nil
        && [
            "bridge_offline", "relay_closed", "rate_limited", "busy", "bridge_busy", "session_expired",
            "transport_error", "connection_lost", "timeout", "request_timeout", "handshake_failed",
            "relay_protocol_error", "invalid_relay_certificate",
        ].contains(e.code)
}
