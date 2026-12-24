import Foundation

/// A session-scoped peer for the SDK's real LiveFunctionChannel. Only the transport is simulated.
struct MockLiveState {
    struct Call {
        let id: String
        let turn: String
        let request: JSONObject
        let deadline: ContinuousClock.Instant
        var issued = false
        var withdrawn = false
        var result: JSONObject?
        var pending: Bool { result == nil && !withdrawn }
    }

    let id: String
    let catalog: [JSONValue]
    var transcripts: [JSONValue] = []
    var spoken: [String] = []
    var steeredTexts: [String] = []
    var waiter: (token: UUID, continuation: CheckedContinuation<Void, any Error>)?
    private(set) var calls: [Call] = []
    private var attempts = 0
    private var rejected = 0

    init(id: String, catalog: [JSONValue]) {
        self.id = id
        self.catalog = catalog
    }

    static func normalized(_ catalog: [JSONValue]?) -> [JSONValue]? {
        catalog?.sorted { ($0.object?["name"]?.string ?? "") < ($1.object?["name"]?.string ?? "") }
    }

    mutating func wake(cancel: Bool = false) {
        let current = waiter
        waiter = nil
        if cancel {
            current?.continuation.resume(throwing: CancellationError())
        } else {
            current?.continuation.resume()
        }
    }

    mutating func expire() {
        let now = ContinuousClock.now
        for i in calls.indices where calls[i].pending && calls[i].deadline <= now { calls[i].withdrawn = true }
    }

    mutating func enqueue(
        _ name: String, _ arguments: [String: String], _ turnId: String,
        _ callId: String, _ remainingMs: Int
    ) throws -> String {
        attempts += 1
        expire()
        do {
            _ = try checkedLiveText(turnId, max: 256)
            _ = try checkedLiveText(callId, max: 256)
            let fields = try validatedLiveArguments(arguments)
            guard (0...45_000).contains(remainingMs),
                let spec = catalog.first(where: { $0.object?["name"]?.string == name })?.object?["parameters"]?.object,
                Set(spec.keys) == Set(fields.keys)
            else { throw sdkInvalid("Live function") }
            let args = JSONValue.object(fields.mapValues(JSONValue.string))
            if let prior = calls.first(where: { $0.request["callId"]?.string == callId }) {
                guard prior.turn == turnId, prior.request["name"]?.string == name,
                    prior.request["arguments"] == args
                else { throw sdkInvalid("Conflicting Live call ID") }
                return prior.id
            }
            guard calls.count < 256, calls.filter(\.pending).count < 8 else { throw NearcordError("live_busy") }
            let key = UUID().uuidString.lowercased()
            let request: JSONObject = [
                "id": .string(key), "turnId": .string(turnId), "callId": .string(callId),
                "name": .string(name), "arguments": args,
            ]
            calls.append(Call(id: key, turn: turnId, request: request, deadline: .now + .milliseconds(remainingMs)))
            wake()
            return key
        } catch {
            rejected += 1
            throw error
        }
    }

    mutating func poll(_ body: JSONObject) -> JSONObject? {
        expire()
        let inFlight = body["inFlight"]?.array?.compactMap(\.string) ?? []
        let closed = inFlight.filter { id in !calls.contains { $0.id == id && $0.pending && $0.issued } }
        var result: JSONObject = ["request": .null, "closed": .array(closed.map(JSONValue.string))]
        guard inFlight.count < (body["maxConcurrentCalls"]?.int ?? 1),
            let i = calls.firstIndex(where: { $0.pending && !inFlight.contains($0.id) })
        else {
            return closed.isEmpty ? nil : result
        }
        calls[i].issued = true
        var request = calls[i].request
        let duration = ContinuousClock.now.duration(to: calls[i].deadline).components
        request["remainingMs"] = .integer(
            max(0, duration.seconds * 1000 + duration.attoseconds / 1_000_000_000_000_000))
        result["request"] = .object(request)
        return result
    }

    var nextWake: ContinuousClock.Instant {
        min(.now + .seconds(10), calls.filter(\.pending).map(\.deadline).min() ?? .now + .seconds(10))
    }

    mutating func respond(_ requestId: String, result: JSONObject) -> Bool {
        expire()
        guard let i = calls.firstIndex(where: { $0.id == requestId && $0.issued && !$0.withdrawn }) else {
            return false
        }
        if let prior = calls[i].result { return prior == result }
        calls[i].result = result
        wake()
        return true
    }

    mutating func steer(_ body: JSONObject) throws {
        expire()
        guard
            calls.contains(where: {
                $0.issued && $0.pending && $0.id == body["id"]?.string && $0.turn == body["expectedTurnId"]?.string
            })
        else { throw NearcordError("no_active_turn", httpStatus: 409) }
        steeredTexts.append(try body.requiredString("text"))
    }

    mutating func diagnostics() -> JSONObject {
        expire()
        func count(_ n: Int) -> JSONValue { .integer(Int64(n)) }
        let turns = count(Set(calls.map(\.turn)).count)
        return [
            "userFinals": count(transcripts.filter { $0.object?["role"] == "user" }.count),
            "handoffs": turns, "emptyHandoffs": 0, "delegatedTurns": turns,
            "toolRequests": count(attempts), "rejected": count(rejected),
            "issued": count(calls.filter(\.issued).count),
            "succeeded": count(calls.filter { $0.result?["success"] == true }.count),
            "failed": count(calls.filter { $0.result?["success"] == false }.count),
            "withdrawn": count(calls.filter(\.withdrawn).count), "pending": count(calls.filter(\.pending).count),
        ]
    }
}
