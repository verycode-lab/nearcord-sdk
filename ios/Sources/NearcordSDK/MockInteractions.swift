import Foundation

/// Mirror Bridge validation. Decisions come from Codex, including an explicit empty list.
enum MockInteractions {
    private static let exec = "acceptWithExecpolicyAmendment"
    private static let network = "applyNetworkPolicyAmendment"

    static func offer(_ kind: InteractionKind, _ data: JSONObject) throws -> JSONObject {
        guard kind == .command || kind == .fileChange else { return data }
        if let offered = data["availableDecisions"] {
            guard offered.array != nil else { throw sdkInvalid("availableDecisions") }
            return data
        }
        var result = data
        var choices: [JSONValue] = ["accept"]
        if kind == .fileChange {
            choices += ["acceptForSession", "decline"]
        } else if (data["actionKind"] ?? data["kind"]) != "humanCommand" {
            if let context = data["networkApprovalContext"], context != .null {
                choices.append("acceptForSession")
                if let allow = data["proposedNetworkPolicyAmendments"]?.array?.first(where: {
                    $0.object?["action"] == "allow"
                }) {
                    choices.append(.object([network: .object(["network_policy_amendment": allow])]))
                }
            } else if (data["additionalPermissions"] ?? .null) == .null,
                let proposal = data["proposedExecpolicyAmendment"]?.array
            {
                choices.append(.object([exec: .object(["execpolicy_amendment": .array(proposal)])]))
            }
        }
        choices.append("cancel")
        result["availableDecisions"] = .array(choices)
        return result
    }

    private static func allowed(_ decision: JSONValue?, _ data: JSONObject, command: Bool) -> Bool {
        guard let decision, let offered = data["availableDecisions"]?.array else { return false }
        if decision.string != nil { return offered.contains(decision) }
        guard command, let object = decision.object, object.count == 1, let (tag, value) = object.first else {
            return false
        }
        if offered.contains(decision) { return true }
        guard offered.contains(.string(tag)), let inner = value.object, inner.count == 1 else { return false }
        if tag == exec, let args = inner["execpolicy_amendment"]?.array {
            return args == data["proposedExecpolicyAmendment"]?.array
        }
        if tag == network, let proposal = inner["network_policy_amendment"], proposal.object != nil {
            return data["proposedNetworkPolicyAmendments"]?.array?.contains(proposal) == true
        }
        return false
    }

    private static func entriesAllowed(_ got: JSONObject, _ source: JSONObject) -> Bool {
        guard let values = got["entries"]?.array, let allowed = source["entries"]?.array else { return false }
        if !values.isEmpty, let depth = source["globScanMaxDepth"], depth != got["globScanMaxDepth"] { return false }
        var index = 0
        var kept = Set<Int>()
        for item in values {
            guard item.object != nil, let match = allowed[index...].firstIndex(of: item) else { return false }
            kept.insert(match)
            index = match + 1
        }
        return values.allSatisfy { $0.object?["access"] == "deny" }
            || allowed.indices.allSatisfy { allowed[$0].object?["access"] != "deny" || kept.contains($0) }
    }

    private static func subset(_ granted: JSONObject, _ requested: JSONObject) -> Bool {
        for (key, value) in granted {
            guard let allowed = requested[key] else { return false }
            if key != "network" && key != "fileSystem" {
                if value != allowed { return false }
                continue
            }
            if value == .null { continue }
            guard let got = value.object, let source = allowed.object else { return false }
            for (name, field) in got {
                guard let offered = source[name] else { return false }
                switch (key, name) {
                case ("network", "enabled"):
                    if field == true && offered != true { return false }
                case ("fileSystem", "read"), ("fileSystem", "write"):
                    if field == .null { continue }
                    guard let items = field.array, let permissions = offered.array,
                        items.allSatisfy(permissions.contains)
                    else { return false }
                case ("fileSystem", "entries"):
                    if field != .null && !entriesAllowed(got, source) { return false }
                default: if field != offered { return false }
                }
            }
        }
        return true
    }

    private static func fits(_ content: JSONObject) -> Bool {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        guard let bytes = try? encoder.encode(content) else { return false }
        return bytes.count <= 32 * 1024
    }

    static func accepts(_ request: JSONObject, _ body: JSONObject) -> Bool {
        guard let data = request["data"]?.object, let raw = request["kind"]?.string,
            let kind = InteractionKind(rawValue: raw)
        else { return false }
        let decision = body["decision"]
        switch kind {
        case .command, .fileChange: return allowed(decision, data, command: kind == .command)
        case .userInput:
            if decision == "cancel" || decision == "decline" { return true }
            guard let answers = body["answers"]?.object, fits(answers), let questions = data["questions"]?.array else {
                return false
            }
            let ids = Set(questions.compactMap { $0.object?["id"]?.string })
            return answers.allSatisfy { key, value in
                let list = value.array ?? value.object?["answers"]?.array
                return ids.contains(key) && (value.string != nil || list?.allSatisfy { $0.string != nil } == true)
            }
        case .mcpElicitation:
            let action = body["action"] ?? (decision == "answer" && data["mode"] != "url" ? "accept" : decision)
            if action == "cancel" || action == "decline" { return true }
            guard action == "accept" else { return false }
            if data["mode"] == "url" { return true }
            let value = body["content"] ?? body["answers"] ?? .object([:])
            return value == .null || value.object.map(fits) == true
        case .permissions:
            if let strict = body["strictAutoReview"], strict != .null, strict.bool == nil { return false }
            if decision == "cancel" || decision == "decline" { return true }
            guard let requested = data["permissions"]?.object else { return false }
            guard let grants = body["permissions"] else { return decision == "accept" }
            return grants.object.map { subset($0, requested) } == true
        }
    }
}
