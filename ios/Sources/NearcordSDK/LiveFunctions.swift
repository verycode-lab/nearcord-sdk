import Foundation

func validLiveField(_ s: String) -> Bool {
    s != "constructor" && s.range(of: #"^[a-z][a-z0-9_]{0,47}\z"#, options: .regularExpression) != nil
}

func checkedLiveText(_ s: String, max: Int) throws -> String {
    guard !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, sdkText(s, max: max, multiline: true) else {
        throw sdkInvalid("live text")
    }
    return s
}

func validatedLiveArguments(_ arguments: [String: String]) throws -> [String: String] {
    guard arguments.count <= 16 else { throw sdkInvalid("live arguments count") }
    var obj: JSONObject = [:]
    for (key, value) in arguments {
        guard validLiveField(key), sdkText(value, max: 4096, multiline: true) else {
            throw sdkInvalid("live argument \(key)")
        }
        obj[key] = .string(value)
    }
    guard try JSONEncoder().encode(obj).count <= 24 * 1024 else {
        throw sdkInvalid("live arguments size")
    }
    return arguments
}

public enum LiveCallOrigin: String, Sendable, Equatable {
    case codex
    case app
}

public enum LiveCallState: String, Sendable, Equatable {
    case received
    case running
    case cancelling
    case succeeded
    case failed
    case cancelled
    case expired
}

public enum LiveCallDelivery: String, Sendable, Equatable {
    case notApplicable
    case pending
    case confirmed
    case unconfirmed
}

public struct LiveCallStatus: Sendable, Equatable {
    public let id: String
    public let sessionId: String
    public let name: String
    public let origin: LiveCallOrigin
    public let turnId: String?
    public let callId: String?
    public let state: LiveCallState
    public let delivery: LiveCallDelivery

    public init(
        id: String, sessionId: String, name: String, origin: LiveCallOrigin,
        turnId: String?, callId: String?, state: LiveCallState, delivery: LiveCallDelivery
    ) {
        self.id = id
        self.sessionId = sessionId
        self.name = name
        self.origin = origin
        self.turnId = turnId
        self.callId = callId
        self.state = state
        self.delivery = delivery
    }

    func with(state: LiveCallState? = nil, delivery: LiveCallDelivery? = nil) -> LiveCallStatus {
        LiveCallStatus(
            id: id,
            sessionId: sessionId,
            name: name,
            origin: origin,
            turnId: turnId,
            callId: callId,
            state: state ?? self.state,
            delivery: delivery ?? self.delivery
        )
    }
}

public struct LiveFunctionResult: Sendable, Equatable {
    public let success: Bool
    public let structuredContent: JSONObject?
    public let errorMessage: String?

    private init(structuredContent: JSONObject?, errorMessage: String?) {
        self.success = structuredContent != nil
        self.structuredContent = structuredContent
        self.errorMessage = errorMessage
    }

    public static func success(_ value: JSONObject) throws -> LiveFunctionResult {
        _ = try checkedLiveJSONObject(value, limit: 32 * 1024, allowEmpty: true)
        return LiveFunctionResult(structuredContent: value, errorMessage: nil)
    }

    public static func failure(_ message: String) throws -> LiveFunctionResult {
        LiveFunctionResult(structuredContent: nil, errorMessage: try checkedLiveText(message, max: 1024))
    }

    static func internalFailure(_ message: String) -> LiveFunctionResult {
        LiveFunctionResult(structuredContent: nil, errorMessage: message)
    }

    func wireObject() -> JSONObject {
        if let structuredContent {
            return ["success": .bool(true), "structuredContent": .object(structuredContent)]
        }
        return ["success": .bool(false), "errorMessage": .string(errorMessage ?? "Failed")]
    }
}

func checkedLiveJSONObject(_ object: JSONObject, limit: Int, allowEmpty: Bool) throws -> JSONValue {
    if !allowEmpty && object.isEmpty { throw sdkInvalid("JSON empty") }
    var remaining = limit
    func visit(_ node: JSONValue, _ depth: Int) throws {
        remaining -= 1
        guard remaining >= 0, depth <= 13 else { throw sdkInvalid("JSON size or depth") }
        switch node {
        case .array(let a):
            for item in a { try visit(item, depth + 1) }
        case .object(let o):
            for (k, v) in o {
                remaining -= k.utf8.count
                try visit(v, depth + 1)
            }
        case .string(let s):
            remaining -= s.utf8.count
        case .number(let n):
            guard n.isFinite else { throw sdkInvalid("JSON number") }
        default:
            break
        }
    }
    try visit(.object(object), 1)
    guard remaining >= 0, try JSONEncoder().encode(object).count <= limit else {
        throw sdkInvalid("JSON size")
    }
    return .object(object)
}

public typealias LiveFunctionSpeech = @Sendable (LiveCallStatus, LiveFunctionResult, String?) async -> String?

public final class LiveFunctionCall: @unchecked Sendable {
    public let id: String
    public let sessionId: String
    public let threadId: String
    public let turnId: String?
    public let callId: String?
    public let name: String
    public let arguments: [String: String]
    public var origin: LiveCallOrigin { callId == nil ? .app : .codex }

    private let activeCheck: @Sendable () -> Bool
    private let steerAction: @Sendable (String) async throws -> Void

    init(
        id: String, sessionId: String, threadId: String, turnId: String?, callId: String?,
        name: String, arguments: [String: String],
        activeCheck: @escaping @Sendable () -> Bool,
        steerAction: @escaping @Sendable (String) async throws -> Void
    ) {
        self.id = id
        self.sessionId = sessionId
        self.threadId = threadId
        self.turnId = turnId
        self.callId = callId
        self.name = name
        self.arguments = arguments
        self.activeCheck = activeCheck
        self.steerAction = steerAction
    }

    public var isCancelled: Bool { !activeCheck() }

    public func steer(_ text: String) async throws {
        if isCancelled { throw NearcordError("turn_cancelled", "Call was cancelled.") }
        let clean = try checkedLiveText(text, max: 8192)
        try await steerAction(clean)
    }
}

public struct LiveFunctionDiagnostics: Sendable, Equatable {
    public let userFinals: Int
    public let handoffs: Int
    public let emptyHandoffs: Int
    public let delegatedTurns: Int
    public let toolRequests: Int
    public let rejected: Int
    public let issued: Int
    public let handlerRuns: Int
    public let succeeded: Int
    public let failed: Int
    public let withdrawn: Int
    public let pending: Int
}

public final class LiveFunctions: @unchecked Sendable {
    struct Entry {
        let definition: JSONObject
        let fields: Set<String>
        var enabled: Bool
        let oncePerTurn: Bool
        let handler: @Sendable (LiveFunctionCall) async throws -> LiveFunctionResult
    }

    public let maxConcurrentCalls: Int
    private let onError: @Sendable (any Error) -> Void
    private let lock = NSLock()
    private var entries: [String: Entry] = [:]
    private var orderedNames: [String] = []
    private var bound: LiveFunctionChannel?
    private var observers: [UUID: AsyncStream<LiveCallStatus>.Continuation] = [:]

    public init(
        maxConcurrentCalls: Int = 1,
        onError: @escaping @Sendable (any Error) -> Void = { _ in }
    ) throws {
        guard (1...8).contains(maxConcurrentCalls) else { throw sdkInvalid("maxConcurrentCalls") }
        self.maxConcurrentCalls = maxConcurrentCalls
        self.onError = onError
    }

    public func register(
        name: String,
        description: String,
        parameters: [String: String] = [:],
        enabled: Bool = true,
        oncePerTurn: Bool = false,
        handler: @escaping @Sendable (LiveFunctionCall) async throws -> LiveFunctionResult
    ) throws {
        let cleanDesc = try checkedLiveText(description, max: 1024)
        guard validLiveField(name), parameters.count <= 16 else { throw sdkInvalid("live function \(name)") }
        var paramObj: JSONObject = [:]
        for (key, desc) in parameters {
            guard validLiveField(key) else { throw sdkInvalid("parameter \(key)") }
            paramObj[key] = .string(try checkedLiveText(desc, max: 512))
        }
        let def: JSONObject = [
            "name": .string(name),
            "description": .string(cleanDesc),
            "parameters": .object(paramObj),
        ]
        try lock.withLock {
            guard bound == nil else { throw NearcordError("live_busy", "Register functions before starting Live.") }
            guard entries.count < 32, entries[name] == nil else {
                throw sdkInvalid("duplicate or excess live function")
            }
            entries[name] = Entry(
                definition: def, fields: Set(parameters.keys), enabled: enabled, oncePerTurn: oncePerTurn,
                handler: handler)
            orderedNames.append(name)
        }
    }

    public func disable(_ name: String) throws {
        try lock.withLock {
            guard var entry = entries[name] else { throw sdkInvalid("unknown function \(name)") }
            entry.enabled = false
            entries[name] = entry
        }
    }

    public func enable(_ name: String) throws {
        try lock.withLock {
            guard var entry = entries[name] else { throw sdkInvalid("unknown function \(name)") }
            entry.enabled = true
            entries[name] = entry
        }
    }

    public func isEnabled(_ name: String) throws -> Bool {
        try lock.withLock {
            guard let entry = entries[name] else { throw sdkInvalid("unknown function \(name)") }
            return entry.enabled
        }
    }

    public func observeCalls() -> AsyncStream<LiveCallStatus> {
        let id = UUID()
        let (stream, continuation) = AsyncStream<LiveCallStatus>.makeStream()
        lock.withLock { observers[id] = continuation }
        continuation.onTermination = { [weak self] _ in
            self?.removeObserver(id)
        }
        return stream
    }

    private func removeObserver(_ id: UUID) {
        _ = lock.withLock { observers.removeValue(forKey: id) }
    }

    public var activeCalls: [LiveCallStatus] {
        let ch = lock.withLock { bound }
        return ch?.activeCalls ?? []
    }

    public func cancel(_ id: String) -> Bool {
        let ch = lock.withLock { bound }
        return ch?.cancel(id) == true
    }

    public func steer(_ id: String, text: String) async throws {
        let ch = try activeChannel()
        try await ch.steer(id: id, text: text)
    }

    @discardableResult
    public func invoke(
        _ name: String,
        arguments: [String: String] = [:],
        onResult: (@Sendable (LiveFunctionResult) -> Void)? = nil
    ) throws -> String {
        let ch = try activeChannel()
        let validated = try validatedLiveArguments(arguments)
        let matchesSchema = lock.withLock { entries[name]?.fields == Set(validated.keys) }
        guard matchesSchema else { throw sdkInvalid("Unknown Live function or invalid arguments") }
        return try ch.invoke(name: name, arguments: validated, onResult: onResult)
    }

    public func diagnostics() async throws -> LiveFunctionDiagnostics {
        try await activeChannel().diagnostics()
    }

    private func activeChannel() throws -> LiveFunctionChannel {
        guard let ch = lock.withLock({ bound }) else {
            throw NearcordError("live_inactive", "No active voice session.")
        }
        return ch
    }

    func catalogValue() throws -> [JSONValue] {
        let defs: [JSONValue] = try lock.withLock {
            guard !orderedNames.isEmpty else { throw sdkInvalid("liveFunctions catalog is empty") }
            return orderedNames.compactMap { entries[$0].map { .object($0.definition) } }
        }
        guard try JSONEncoder().encode(defs).count <= 32 * 1024 else {
            throw sdkInvalid("liveFunctions catalog size")
        }
        return defs
    }

    func bind(_ channel: LiveFunctionChannel) throws {
        try lock.withLock {
            guard bound == nil else { throw NearcordError("live_busy", "This function catalog is already in use.") }
            bound = channel
        }
    }

    func release(_ channel: LiveFunctionChannel) {
        lock.withLock {
            if bound === channel { bound = nil }
        }
    }

    func resolve(owner: LiveFunctionChannel, name: String, argumentKeys: Set<String>) -> Entry? {
        lock.withLock {
            guard bound === owner, let entry = entries[name], entry.enabled, entry.fields == argumentKeys else {
                return nil
            }
            return entry
        }
    }

    func publish(_ status: LiveCallStatus) {
        let sinks = lock.withLock { Array(observers.values) }
        for sink in sinks { sink.yield(status) }
    }

    func fail(_ error: any Error) {
        onError(error)
    }
}

private actor AsyncSlotGate {
    private let limit: Int
    private var running = 0
    private var waiters: [(id: UUID, cont: CheckedContinuation<Bool, Never>)] = []

    init(limit: Int) { self.limit = limit }

    func acquire() async -> Bool {
        if Task.isCancelled { return false }
        if running < limit {
            running += 1
            return true
        }
        let id = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { cont in
                if Task.isCancelled {
                    cont.resume(returning: false)
                } else if running < limit {
                    running += 1
                    cont.resume(returning: true)
                } else {
                    waiters.append((id, cont))
                }
            }
        } onCancel: {
            Task { await self.cancelWaiter(id) }
        }
    }

    private func cancelWaiter(_ id: UUID) {
        if let idx = waiters.firstIndex(where: { $0.id == id }) {
            let w = waiters.remove(at: idx)
            w.cont.resume(returning: false)
        }
    }

    func release() {
        while !waiters.isEmpty {
            let next = waiters.removeFirst()
            next.cont.resume(returning: true)
            return
        }
        running = max(0, running - 1)
    }
}

actor AsyncFIFOQueue {
    private var tail: Task<Void, Never>?
    private var generation: UInt64 = 0

    func currentGeneration() -> UInt64 { generation }

    func enqueue<T: Sendable>(_ operation: @escaping @Sendable () async throws -> T) async throws -> T {
        let previous = tail
        generation &+= 1
        let (stream, continuation) = AsyncStream<Void>.makeStream()
        let gate = Task<Void, Never> {
            _ = await previous?.value
            for await _ in stream {}
        }
        tail = gate
        _ = await previous?.value
        defer { continuation.finish() }
        return try await operation()
    }

    func enqueue(_ operation: @escaping @Sendable () async -> Void) async {
        let previous = tail
        generation &+= 1
        let (stream, continuation) = AsyncStream<Void>.makeStream()
        let gate = Task<Void, Never> {
            _ = await previous?.value
            for await _ in stream {}
        }
        tail = gate
        _ = await previous?.value
        defer { continuation.finish() }
        await operation()
    }

    func waitForDrained() async -> UInt64 {
        let snapshot = tail
        let gen = generation
        _ = await snapshot?.value
        return gen
    }
}

final class LiveFunctionChannel: @unchecked Sendable {
    struct Request: Equatable, Sendable {
        let id: String
        let name: String
        let arguments: [String: String]
        let turnId: String?
        let callId: String?
    }

    final class Completion: @unchecked Sendable {
        let request: Request
        let result: LiveFunctionResult
        var status: LiveCallStatus
        let canSpeak: Bool

        init(request: Request, result: LiveFunctionResult, status: LiveCallStatus, canSpeak: Bool) {
            self.request = request
            self.result = result
            self.status = status
            self.canSpeak = canSpeak
        }
    }

    final class SpeechTurn: @unchecked Sendable {
        let id: String
        let lock = NSLock()
        let steerQueue = AsyncFIFOQueue()
        let speechQueue = AsyncFIFOQueue()
        var correction: String?
        var synced = true
        var claimed = false
        init(id: String) { self.id = id }
    }

    final class TrackedCall: @unchecked Sendable {
        let request: Request
        let deadline: ContinuousClock.Instant?
        let onResult: (@Sendable (LiveFunctionResult) -> Void)?
        var status: LiveCallStatus
        var task: Task<Void, Never>?
        var startedRunning = false
        var cancelled = false
        var finished = false
        var closed = false

        init(
            request: Request, sessionId: String, deadline: ContinuousClock.Instant?,
            onResult: (@Sendable (LiveFunctionResult) -> Void)?
        ) {
            self.request = request
            self.deadline = deadline
            self.onResult = onResult
            let origin: LiveCallOrigin = request.callId == nil ? .app : .codex
            let delivery: LiveCallDelivery = request.callId == nil ? .notApplicable : .pending
            self.status = LiveCallStatus(
                id: request.id,
                sessionId: sessionId,
                name: request.name,
                origin: origin,
                turnId: request.turnId,
                callId: request.callId,
                state: .received,
                delivery: delivery
            )
        }
    }

    private let catalog: LiveFunctions
    private weak var session: NearcordSession?
    private let sessionId: String
    private let speech: LiveFunctionSpeech?
    private let gate: AsyncSlotGate
    private let lock = NSLock()

    private var threadId: String = ""
    private var started = false
    private var stopped = false
    private var handlerRunsCount = 0
    private var calls: [String: TrackedCall] = [:]
    private var orderedIds: [String] = []
    private var completed: [String: Completion] = [:]
    private var invokedOnce = Set<String>()
    private var currentSpeechTurn: SpeechTurn?
    private var pollerTask: Task<Void, Never>?

    init(catalog: LiveFunctions, session: NearcordSession, sessionId: String, speech: LiveFunctionSpeech?) {
        self.catalog = catalog
        self.session = session
        self.sessionId = sessionId
        self.speech = speech
        self.gate = AsyncSlotGate(limit: catalog.maxConcurrentCalls)
    }

    func start(threadId: String) {
        let shouldStart = lock.withLock { () -> Bool in
            if stopped || started { return false }
            self.threadId = threadId
            self.started = true
            return true
        }
        guard shouldStart else { return }
        pollerTask = Task { [weak self] in
            await self?.pollLoop()
        }
    }

    func close() {
        let tasksToCancel: [Task<Void, Never>] = lock.withLock {
            if stopped { return [] }
            stopped = true
            var list: [Task<Void, Never>] = []
            if let pollerTask { list.append(pollerTask) }
            for item in calls.values {
                item.closed = true
                item.cancelled = true
                if let t = item.task { list.append(t) }
            }
            return list
        }
        for t in tasksToCancel { t.cancel() }
        catalog.release(self)
    }

    private var isOpen: Bool {
        lock.withLock { started && !stopped }
    }

    var activeCalls: [LiveCallStatus] {
        lock.withLock {
            orderedIds.compactMap { calls[$0]?.status }
        }
    }

    func diagnostics() async throws -> LiveFunctionDiagnostics {
        guard isOpen else { throw NearcordError("live_inactive", "No active voice session.") }
        let data = try await sendLiveAction("functions/diagnostics", body: [:], retry: false)
        guard isOpen else { throw CancellationError() }
        func count(_ key: String) throws -> Int {
            guard let v = data[key]?.int, v >= 0 else { throw sdkMalformed(key) }
            return v
        }
        guard data.count == 11 else { throw sdkMalformed("diagnostics") }
        let localRuns = lock.withLock { handlerRunsCount }
        return try LiveFunctionDiagnostics(
            userFinals: count("userFinals"),
            handoffs: count("handoffs"),
            emptyHandoffs: count("emptyHandoffs"),
            delegatedTurns: count("delegatedTurns"),
            toolRequests: count("toolRequests"),
            rejected: count("rejected"),
            issued: count("issued"),
            handlerRuns: localRuns,
            succeeded: count("succeeded"),
            failed: count("failed"),
            withdrawn: count("withdrawn"),
            pending: count("pending")
        )
    }

    func invoke(name: String, arguments: [String: String], onResult: (@Sendable (LiveFunctionResult) -> Void)?) throws
        -> String
    {
        let req = Request(
            id: UUID().uuidString.lowercased(), name: name, arguments: arguments, turnId: nil, callId: nil)
        try lock.withLock {
            guard started && !stopped else { throw NearcordError("live_inactive", "No active voice session.") }
            let appCount = calls.values.filter { $0.request.callId == nil }.count
            guard appCount < 8 else { throw NearcordError("live_busy", "Too many concurrent app function calls.") }
            enqueueLocked(TrackedCall(request: req, sessionId: sessionId, deadline: nil, onResult: onResult))
        }
        return req.id
    }

    func cancel(_ id: String) -> Bool {
        var toPublish: LiveCallStatus?
        var taskToCancel: Task<Void, Never>?
        let accepted = lock.withLock { () -> Bool in
            guard let item = calls[id], !item.cancelled, !item.finished else { return false }
            item.cancelled = true
            taskToCancel = item.task
            if item.startedRunning {
                item.status = item.status.with(state: .cancelling)
                toPublish = item.status
            }
            return true
        }
        if let toPublish { catalog.publish(toPublish) }
        taskToCancel?.cancel()
        return accepted
    }

    func steer(id: String, text: String) async throws {
        let clean = try checkedLiveText(text, max: 8192)
        let req: Request = try lock.withLock {
            guard let item = calls[id], item.status.state == .running else {
                throw NearcordError("no_active_turn", "No running Live function call with id \(id).")
            }
            return item.request
        }
        try await steerRequest(req, text: clean) { [weak self] in
            guard let self else { return false }
            return self.isCallOpen(req.id)
        }
    }

    private func isCallOpen(_ id: String) -> Bool {
        lock.withLock {
            guard started, !stopped, let item = calls[id], !item.finished, !item.cancelled else { return false }
            if let dl = item.deadline, ContinuousClock.now >= dl { return false }
            return true
        }
    }

    private func sendLiveAction(_ action: String, body: JSONObject, retry: Bool) async throws -> JSONObject {
        var attempts = 0
        while isOpen {
            guard let session else { throw NearcordError("live_inactive") }
            let thread = lock.withLock { threadId }
            var payload = body
            payload["sessionId"] = .string(sessionId)
            do {
                return try await session.liveFunctionRPC(
                    threadId: thread, sessionId: sessionId, action: action, body: payload)
            } catch let e as NearcordError {
                if !retry || !isTransportLoss(e) || attempts >= 4 { throw e }
                let delayNs = UInt64(200_000_000) << attempts
                attempts += 1
                try await Task.sleep(nanoseconds: delayNs)
            }
        }
        throw CancellationError()
    }

    private func pollLoop() async {
        defer { close() }
        while isOpen && !Task.isCancelled {
            do {
                let inFlight: [JSONValue] = lock.withLock {
                    orderedIds.compactMap { id in
                        guard let c = calls[id], c.request.callId != nil, !c.closed else { return nil }
                        return .string(c.request.id)
                    }
                }
                let pollStarted = ContinuousClock.now
                let response = try await sendLiveAction(
                    "functions",
                    body: [
                        "inFlight": .array(inFlight),
                        "maxConcurrentCalls": .integer(Int64(catalog.maxConcurrentCalls)),
                    ],
                    retry: true
                )
                guard isOpen else { return }
                let expectedCount = response["closed"] == nil ? 1 : 2
                guard response["request"] != nil, response.count == expectedCount else {
                    throw sdkMalformed("live functions poll")
                }
                if let closedArr = response["closed"]?.array {
                    guard closedArr.count <= inFlight.count else { throw sdkMalformed("closed") }
                    for raw in closedArr {
                        guard let id = raw.string, inFlight.contains(.string(id)) else {
                            throw sdkMalformed("closed id")
                        }
                        withdraw(id)
                    }
                }
                if let reqObj = response["request"]?.object {
                    try await receive(reqObj, pollStarted: pollStarted)
                } else if response["request"] != .null {
                    throw sdkMalformed("request")
                }
            } catch is CancellationError {
                return
            } catch {
                if isOpen { catalog.fail(error) }
                return
            }
        }
    }

    private func withdraw(_ id: String) {
        lock.withLock {
            calls[id]?.closed = true
        }
        _ = cancel(id)
    }

    private func receive(_ data: JSONObject, pollStarted: ContinuousClock.Instant) async throws {
        guard data.count == 6,
            let argsObj = data["arguments"]?.object,
            let remainingMs = data["remainingMs"]?.int,
            (0...45_000).contains(remainingMs)
        else {
            throw sdkMalformed("live function request")
        }
        var rawArgs: [String: String] = [:]
        for (k, v) in argsObj {
            guard let s = v.string else { throw sdkMalformed("argument \(k)") }
            rawArgs[k] = s
        }
        let name = try data.requiredString("name")
        guard validLiveField(name) else { throw sdkMalformed("function name") }
        let req = Request(
            id: try checkedLiveText(data.requiredString("id"), max: 64),
            name: name,
            arguments: try validatedLiveArguments(rawArgs),
            turnId: try checkedLiveText(data.requiredString("turnId"), max: 256),
            callId: try checkedLiveText(data.requiredString("callId"), max: 256)
        )
        let deadline = pollStarted.advanced(by: .milliseconds(remainingMs))

        enum Action {
            case ignore
            case redeliver(Completion)
            case started
        }

        let action: Action = try lock.withLock {
            guard started && !stopped, let callId = req.callId else { return .ignore }
            if let prev = completed[callId] {
                guard prev.request == req else { throw sdkMalformed("conflicting callId") }
                return .redeliver(prev)
            }
            if let running = calls.values.first(where: { $0.request.callId == callId }) {
                guard running.request == req else { throw sdkMalformed("conflicting running callId") }
                return .ignore
            }
            guard completed.count < 256, !completed.values.contains(where: { $0.request.id == req.id }) else {
                throw sdkMalformed("completed cache overflow or duplicate id")
            }
            if speech != nil, let tId = req.turnId, currentSpeechTurn?.id != tId {
                currentSpeechTurn = SpeechTurn(id: tId)
            }
            enqueueLocked(TrackedCall(request: req, sessionId: sessionId, deadline: deadline, onResult: nil))
            return .started
        }

        if case .redeliver(let entry) = action {
            Task { [weak self] in await self?.deliver(entry) }
        }
    }

    private func enqueueLocked(_ tracked: TrackedCall) {
        let id = tracked.request.id
        calls[id] = tracked
        orderedIds.append(id)
        let initialStatus = tracked.status
        tracked.task = Task { [weak self] in
            await self?.runTracked(tracked)
        }
        catalog.publish(initialStatus)
    }

    private func runTracked(_ tracked: TrackedCall) async {
        let req = tracked.request
        var deadlineTask: Task<Void, Never>?
        if let dl = tracked.deadline {
            deadlineTask = Task { [weak self] in
                let now = ContinuousClock.now
                if dl > now {
                    let diff = now.duration(to: dl)
                    let ns =
                        UInt64(max(0, diff.components.seconds)) * 1_000_000_000
                        + UInt64(max(0, diff.components.attoseconds / 1_000_000_000))
                    try? await Task.sleep(nanoseconds: ns)
                }
                _ = self?.cancel(req.id)
            }
        }
        defer { deadlineTask?.cancel() }

        let acquired = await gate.acquire()
        if !acquired {
            finishTracked(tracked, result: nil, ranHandler: false)
            return
        }

        let thread = lock.withLock { threadId }
        let callObj = LiveFunctionCall(
            id: req.id,
            sessionId: sessionId,
            threadId: thread,
            turnId: req.turnId,
            callId: req.callId,
            name: req.name,
            arguments: req.arguments,
            activeCheck: { [weak self] in self?.isCallOpen(req.id) == true },
            steerAction: { [weak self] text in
                guard let self else { throw NearcordError("live_inactive") }
                try await self.steerRequest(req, text: text) { [weak self] in self?.isCallOpen(req.id) == true }
            }
        )

        enum Prep {
            case abort
            case immediate(LiveFunctionResult)
            case run(@Sendable (LiveFunctionCall) async throws -> LiveFunctionResult, LiveCallStatus)
        }

        let prep: Prep = lock.withLock {
            if tracked.finished { return .abort }
            let expired = tracked.deadline.map { ContinuousClock.now >= $0 } ?? false
            if tracked.cancelled || expired || !started || stopped {
                return .abort
            }
            guard let entry = catalog.resolve(owner: self, name: req.name, argumentKeys: Set(req.arguments.keys)) else {
                return .immediate(.internalFailure("Function disabled or arguments invalid"))
            }
            if let turnId = req.turnId, entry.oncePerTurn {
                let key = "\(turnId):\(req.name)"
                if !invokedOnce.insert(key).inserted {
                    return .immediate(.internalFailure("Already invoked in this turn. Do not retry."))
                }
            }
            tracked.startedRunning = true
            if req.callId != nil { handlerRunsCount += 1 }
            tracked.status = tracked.status.with(state: .running)
            return .run(entry.handler, tracked.status)
        }

        let handlerResult: LiveFunctionResult?
        var ranHandler = false

        switch prep {
        case .abort:
            await gate.release()
            finishTracked(tracked, result: nil, ranHandler: false)
            return
        case .immediate(let immediateResult):
            await gate.release()
            finishTracked(tracked, result: immediateResult, ranHandler: false)
            return
        case .run(let handler, let runningStatus):
            catalog.publish(runningStatus)
            ranHandler = true
            do {
                handlerResult = try await handler(callObj)
            } catch {
                if !callObj.isCancelled { catalog.fail(error) }
                handlerResult = nil
            }
            await gate.release()
        }

        finishTracked(tracked, result: handlerResult, ranHandler: ranHandler)
    }

    private func finishTracked(_ tracked: TrackedCall, result: LiveFunctionResult?, ranHandler: Bool) {
        let req = tracked.request
        var statusToPublish: LiveCallStatus?
        var appCallback: ((@Sendable (LiveFunctionResult) -> Void), LiveFunctionResult)?
        var toDeliver: Completion?

        lock.withLock {
            guard !tracked.finished else { return }
            tracked.finished = true
            let expired = tracked.deadline.map { ContinuousClock.now >= $0 } ?? false
            let state: LiveCallState
            if result?.success == true {
                state = .succeeded
            } else if expired {
                state = .expired
            } else if tracked.cancelled || !started || stopped {
                state = .cancelled
            } else {
                state = .failed
            }

            let outcome: LiveFunctionResult
            switch state {
            case .cancelled:
                outcome = .internalFailure("Application call cancelled. Do not retry automatically.")
            case .expired:
                outcome = .internalFailure("Application request expired. Do not retry automatically.")
            default:
                outcome =
                    result
                    ?? .internalFailure("The application could not confirm the result. Do not retry automatically.")
            }

            guard let callId = req.callId else {
                tracked.status = tracked.status.with(state: state)
                statusToPublish = tracked.status
                if let cb = tracked.onResult { appCallback = (cb, outcome) }
                retireLocked(req.id)
                return
            }

            let deliverable = !tracked.closed && started && !stopped
            tracked.status = tracked.status.with(state: state, delivery: deliverable ? .pending : .unconfirmed)
            statusToPublish = tracked.status
            let canSpeak = ranHandler && result != nil && !tracked.cancelled && !expired && deliverable
            let comp = Completion(request: req, result: outcome, status: tracked.status, canSpeak: canSpeak)
            completed[callId] = comp
            if deliverable {
                toDeliver = comp
            } else {
                retireLocked(req.id)
            }
        }

        if let statusToPublish { catalog.publish(statusToPublish) }
        if let (cb, outcome) = appCallback {
            cb(outcome)
        }
        if let toDeliver {
            Task { [weak self] in await self?.deliver(toDeliver) }
        }
    }

    private func deliver(_ entry: Completion) async {
        var confirmed = false
        do {
            let reply = try await sendLiveAction(
                "functions/respond",
                body: ["id": .string(entry.request.id), "result": .object(entry.result.wireObject())],
                retry: true
            )
            guard reply.count == 1, let resolved = reply["resolved"]?.bool else {
                throw sdkMalformed("resolved")
            }
            confirmed = resolved
            if !resolved && isOpen {
                catalog.fail(NearcordError("interaction_expired", httpStatus: 409))
            }
        } catch {
            if isOpen { catalog.fail(error) }
        }

        var updatedStatus: LiveCallStatus?
        var shouldSpeak = false
        lock.withLock {
            let nextDelivery: LiveCallDelivery = confirmed ? .confirmed : .unconfirmed
            if entry.status.delivery != .confirmed && entry.status.delivery != nextDelivery {
                entry.status = entry.status.with(delivery: nextDelivery)
                updatedStatus = entry.status
                if confirmed && entry.canSpeak && started && !stopped {
                    shouldSpeak = true
                }
            }
            retireLocked(entry.request.id)
        }

        if let updatedStatus { catalog.publish(updatedStatus) }
        if shouldSpeak {
            await speakResult(entry)
        }
    }

    private func steerRequest(_ req: Request, text: String, allowed: @escaping @Sendable () -> Bool) async throws {
        guard let turnId = req.turnId else {
            throw NearcordError("no_active_turn", "App-invoked actions do not belong to a Codex turn.")
        }
        @Sendable func submit() async throws {
            guard allowed() else { throw NearcordError("turn_cancelled") }
            let reply = try await sendLiveAction(
                "steer",
                body: ["id": .string(req.id), "expectedTurnId": .string(turnId), "text": .string(text)],
                retry: false
            )
            guard reply["steered"]?.bool == true else {
                throw NearcordError("no_active_turn", "Steer was not accepted.")
            }
        }

        if speech == nil {
            try await submit()
            return
        }
        let turn = lock.withLock { currentSpeechTurn }
        guard let turn, turn.id == turnId else { throw NearcordError("turn_cancelled") }
        try await turn.steerQueue.enqueue { [weak self] in
            guard let self else { throw NearcordError("live_inactive") }
            let stillActive = self.lock.withLock { self.started && !self.stopped && self.currentSpeechTurn === turn }
            guard stillActive, allowed() else { throw NearcordError("turn_cancelled") }
            turn.lock.withLock { turn.synced = false }
            try await submit()
            turn.lock.withLock {
                turn.correction = text
                turn.synced = true
            }
        }
    }

    private func speakResult(_ entry: Completion) async {
        guard let speech else { return }
        let turn = lock.withLock { currentSpeechTurn }
        guard let turn, turn.id == entry.request.turnId else { return }

        await turn.speechQueue.enqueue { [weak self] in
            guard let self else { return }
            let steerGen = await turn.steerQueue.waitForDrained()
            let currentGenBefore = await turn.steerQueue.currentGeneration()
            let isCurrentBefore = self.lock.withLock {
                self.started && !self.stopped && self.currentSpeechTurn === turn
            }
            let (eligible, correction): (Bool, String?) = turn.lock.withLock {
                let ok = isCurrentBefore && currentGenBefore == steerGen && turn.synced && !turn.claimed
                return (ok, turn.correction)
            }
            guard eligible else { return }

            do {
                guard let phrase = await speech(entry.status, entry.result, correction) else { return }
                let cleanPhrase = try checkedLiveText(phrase, max: 4_000)
                let currentGenClaim = await turn.steerQueue.currentGeneration()
                let isCurrentClaim = self.lock.withLock {
                    self.started && !self.stopped && self.currentSpeechTurn === turn
                }
                let claimed = turn.lock.withLock { () -> Bool in
                    let ok =
                        isCurrentClaim && currentGenClaim == steerGen && turn.synced && !turn.claimed
                        && turn.correction == correction
                    if ok { turn.claimed = true }
                    return ok
                }
                guard claimed else { return }

                if let correction {
                    let ack = try await self.sendLiveAction(
                        "text", body: ["role": .string("developer"), "text": .string(correction)], retry: false)
                    guard ack["appended"]?.bool == true else { throw sdkMalformed("appended") }
                    let currentGenAfterText = await turn.steerQueue.currentGeneration()
                    let stillSame = turn.lock.withLock {
                        currentGenAfterText == steerGen && turn.synced && turn.correction == correction
                    }
                    guard stillSame else { return }
                }
                guard self.lock.withLock({ self.started && !self.stopped && self.currentSpeechTurn === turn }) else {
                    return
                }
                let spoken = try await self.sendLiveAction("speech", body: ["text": .string(cleanPhrase)], retry: false)
                guard spoken["requested"]?.bool == true else { throw sdkMalformed("requested") }
            } catch {
                if self.isOpen { self.catalog.fail(error) }
            }
        }
    }

    private func retireLocked(_ id: String) {
        calls.removeValue(forKey: id)
        orderedIds.removeAll { $0 == id }
    }
}
