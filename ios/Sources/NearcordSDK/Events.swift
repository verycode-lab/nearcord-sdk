import Foundation

public enum InteractionKind: String, Decodable, Sendable {
    case command
    case fileChange = "file_change"
    case permissions
    case userInput = "user_input"
    case mcpElicitation = "mcp_elicitation"
}

func interactionID(_ id: String) throws -> String {
    guard UUID(uuidString: id)?.uuidString.lowercased() == id, id.utf8.count == 36,
        Array(id.utf8)[14] == 52, "89ab".utf8.contains(Array(id.utf8)[19])
    else { throw sdkInvalid("interaction id") }
    return id
}

public struct CodexInteraction: Equatable, Sendable {
    public let id: String
    public let turnId: String
    public let itemId: String?
    public let kind: InteractionKind
    public let expiresAt: Int
    public let data: JSONObject
    public var availableDecisions: [JSONValue]? { data["availableDecisions"]?.array }

    init(_ body: JSONObject) throws {
        id = try interactionID(body.requiredString("id"))
        turnId = try body.requiredString("turnId")
        itemId = body["itemId"]?.string
        guard !turnId.isEmpty, let k = InteractionKind(rawValue: try body.requiredString("kind")),
            let expiry = body["expiresAt"]?.int, expiry > 0, let data = body["data"]?.object
        else {
            throw sdkMalformed("interaction")
        }
        kind = k
        expiresAt = expiry
        self.data = data
    }
}

public enum InteractionResponse: Equatable, Sendable {
    case command(decision: JSONValue)
    case fileChange(decision: String)
    case permissions(decision: String, scope: String, permissions: JSONObject?, strictAutoReview: Bool? = nil)
    case userInput(answers: JSONObject)
    case mcpElicitation(action: String, content: JSONObject?)
    case decline
    case cancel
    case raw(JSONObject)

    func makeBody() throws -> JSONObject {
        switch self {
        case .command(let d): return ["decision": d]
        case .fileChange(let d): return ["decision": .string(d)]
        case .permissions(let d, let scope, let permissions, let strictAutoReview):
            var result: JSONObject = ["decision": .string(d), "scope": .string(scope)]
            result["permissions"] = permissions.map(JSONValue.object)
            result["strictAutoReview"] = strictAutoReview.map(JSONValue.bool)
            return result
        case .userInput(let answers): return ["decision": "answer", "answers": .object(answers)]
        case .mcpElicitation(let action, let content):
            var result: JSONObject = ["action": .string(action)]
            result["content"] = content.map(JSONValue.object)
            return result
        case .decline: return ["decision": "decline"]
        case .cancel: return ["decision": "cancel"]
        case .raw(let payload):
            guard !payload.isEmpty, payload["id"] == nil else { throw sdkInvalid("interaction response") }
            return payload
        }
    }
}

/// Each known event carries all fields delivered by Bridge, including runtime-specific extensions.
public enum TurnEvent: Equatable, Sendable {
    case turnStarted(JSONObject)
    case messageDelta(JSONObject)
    case reasoningDelta(JSONObject)
    case planDelta(JSONObject)
    case planUpdated(JSONObject)
    case itemStarted(JSONObject)
    case itemCompleted(JSONObject)
    case commandOutputDelta(JSONObject)
    case terminalInteraction(JSONObject)
    case fileChangeOutputDelta(JSONObject)
    case patchUpdated(JSONObject)
    case diffUpdated(JSONObject)
    case mcpToolProgress(JSONObject)
    case tokenUsage(JSONObject)
    case modelRerouted(JSONObject)
    case autoApprovalReview(JSONObject)
    case hookEvent(JSONObject)
    case warning(JSONObject)
    case interactionResolved(JSONObject)
    case interactionRequested(CodexInteraction)
    case raw(method: String, payload: JSONObject)

    public init(_ body: JSONObject) {
        let type = body["type"]?.string ?? "unknown"
        switch type {
        case "turn_started": self = .turnStarted(body)
        case "message_delta": self = .messageDelta(body)
        case "reasoning_delta": self = .reasoningDelta(body)
        case "plan_delta": self = .planDelta(body)
        case "plan_updated": self = .planUpdated(body)
        case "item_started": self = .itemStarted(body)
        case "item_completed": self = .itemCompleted(body)
        case "command_output_delta": self = .commandOutputDelta(body)
        case "terminal_interaction": self = .terminalInteraction(body)
        case "file_change_output_delta": self = .fileChangeOutputDelta(body)
        case "patch_updated": self = .patchUpdated(body)
        case "diff_updated": self = .diffUpdated(body)
        case "mcp_tool_progress": self = .mcpToolProgress(body)
        case "token_usage": self = .tokenUsage(body)
        case "model_rerouted": self = .modelRerouted(body)
        case "auto_approval_review": self = .autoApprovalReview(body)
        case "hook": self = .hookEvent(body)
        case "warning": self = .warning(body)
        case "interaction_resolved": self = .interactionResolved(body)
        case "interaction_requested":
            if let row = body["interaction"]?.object, let request = try? CodexInteraction(row) {
                self = .interactionRequested(request)
            } else {
                self = .raw(method: type, payload: body)
            }
        case "raw":
            self = .raw(method: body["method"]?.string ?? type, payload: body["params"]?.object ?? body)
        default: self = .raw(method: type, payload: body)
        }
    }
}
