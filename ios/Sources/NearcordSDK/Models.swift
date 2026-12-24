import Foundation

public struct HarnessCapabilities: Decodable, Equatable, Sendable {
    public let streaming: Bool
    public let acceptedMediaTypes: [String]
    public let structuredOutput: Bool
    public let voiceLive: Bool
    public let liveSpeech: Bool
    public let liveFunctions: Bool
    public let liveTransport: String
    public let interactiveAgent: Bool
    public let turnEvents: Bool
    public let maxAccess: AccessLevel?

    private enum CodingKeys: String, CodingKey {
        case streaming, acceptedMediaTypes, structuredOutput, voiceLive, liveSpeech, liveFunctions, liveTransport,
            interactiveAgent, turnEvents, maxAccess
    }

    public init(
        streaming: Bool,
        acceptedMediaTypes: [String],
        structuredOutput: Bool,
        voiceLive: Bool,
        liveSpeech: Bool = false,
        liveFunctions: Bool = false,
        liveTransport: String,
        interactiveAgent: Bool,
        turnEvents: Bool,
        maxAccess: AccessLevel?
    ) {
        self.streaming = streaming
        self.acceptedMediaTypes = acceptedMediaTypes
        self.structuredOutput = structuredOutput
        self.voiceLive = voiceLive
        self.liveSpeech = liveSpeech
        self.liveFunctions = liveFunctions
        self.liveTransport = liveTransport
        self.interactiveAgent = interactiveAgent
        self.turnEvents = turnEvents
        self.maxAccess = maxAccess
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        streaming = try c.decode(Bool.self, forKey: .streaming)
        acceptedMediaTypes = try c.decode([String].self, forKey: .acceptedMediaTypes)
        structuredOutput = try c.decode(Bool.self, forKey: .structuredOutput)
        voiceLive = try c.decode(Bool.self, forKey: .voiceLive)
        liveSpeech = try c.decodeIfPresent(Bool.self, forKey: .liveSpeech) ?? false
        liveFunctions = try c.decodeIfPresent(Bool.self, forKey: .liveFunctions) ?? false
        liveTransport = try c.decode(String.self, forKey: .liveTransport)
        interactiveAgent = try c.decode(Bool.self, forKey: .interactiveAgent)
        turnEvents = try c.decode(Bool.self, forKey: .turnEvents)
        maxAccess = try c.decodeIfPresent(AccessLevel.self, forKey: .maxAccess)
    }
}

public struct HarnessDescriptor: Decodable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let status: String
    public let enabled: Bool
    public let capabilities: HarnessCapabilities
}

public struct BridgeCapabilities: Decodable, Equatable, Sendable {
    public let protocolVersion: Int
    public let bridgeVersion: String
    public let defaultHarness: String
    public let harnesses: [HarnessDescriptor]
    /// Original announcement, including additional harness-specific capability fields.
    public let raw: JSONObject

    private enum CodingKeys: String, CodingKey { case protocolVersion, bridgeVersion, defaultHarness, harnesses }
    public init(from decoder: Decoder) throws {
        raw = try JSONObject(from: decoder)
        let c = try decoder.container(keyedBy: CodingKeys.self)
        protocolVersion = try c.decode(Int.self, forKey: .protocolVersion)
        bridgeVersion = try c.decode(String.self, forKey: .bridgeVersion)
        defaultHarness = try c.decode(String.self, forKey: .defaultHarness)
        harnesses = try c.decode([HarnessDescriptor].self, forKey: .harnesses)
    }
}

public struct ModelServiceTier: Decodable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let description: String
}

public struct TextModel: Decodable, Equatable, Sendable {
    public let id: String
    public let displayName: String
    public let supportedReasoningEfforts: [String]
    public let defaultReasoningEffort: String?
    public let isDefault: Bool
    public let inputModalities: [String]?
    public let serviceTiers: [ModelServiceTier]?
    public let defaultServiceTier: String?
}

public struct TextModelDefaults: Decodable, Equatable, Sendable {
    public let model: String?
    public let effort: String?
}

public struct ModelCatalog: Decodable, Equatable, Sendable {
    public let models: [TextModel]
    public let defaults: TextModelDefaults
}

public struct CodexProject: Decodable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let roots: [String]
}

public struct ChatSummary: Decodable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let updatedAt: Int
}

public struct ChatListPage: Decodable, Equatable, Sendable {
    public let chats: [ChatSummary]
    public let nextCursor: String?
}

public struct ChatHistoryPage: Decodable, Equatable, Sendable {
    public let messages: [ChatMessage]
    public let nextCursor: String?
    public let access: AccessLevel
}

public struct NearcordVoice: Decodable, Equatable, Sendable {
    public let voice: String
    public let name: String
}

public struct VoiceCatalog: Decodable, Equatable, Sendable {
    public let voices: [NearcordVoice]
    public let currentVoice: String?
}

public struct LiveTranscriptLine: Decodable, Equatable, Sendable {
    public let id: String
    public let role: String
    public let text: String
}

public struct ChatMessage: Decodable, Equatable, Sendable {
    public let id: String
    public let role: String
    public let text: String
    public let imageCount: Int
    public let imageIds: [String]
    public let audioCount: Int

    public let inputItems: [CodexInputItem]
    private enum CodingKeys: String, CodingKey { case id, role, text, imageCount, imageIds, audioCount, inputItems }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        role = try c.decode(String.self, forKey: .role)
        text = try c.decode(String.self, forKey: .text)
        imageCount = try c.decodeIfPresent(Int.self, forKey: .imageCount) ?? 0
        imageIds = try c.decodeIfPresent([String].self, forKey: .imageIds) ?? []
        audioCount = try c.decodeIfPresent(Int.self, forKey: .audioCount) ?? 0
        inputItems = try c.decodeIfPresent([CodexInputItem].self, forKey: .inputItems) ?? []
        guard !id.isEmpty, ["user", "assistant"].contains(role), imageCount >= imageIds.count,
            imageIds.count <= 4, audioCount >= 0
        else { throw sdkMalformed("message") }
    }
}

public struct TextModelSelection: Sendable {
    public var model: String
    public var effort: String?

    public init(
        model: String,
        effort: String? = nil
    ) {
        self.model = model
        self.effort = effort
    }
}

public struct ThreadOptions: Sendable {
    public var selection: TextModelSelection?
    public var instructions: String?
    public var title: String?
    public var mode: String?
    public var access: AccessLevel?
    public var cwd: String?
    public var personality: String?
    public var serviceTier: String?
    public var harnessId: String?
    public var liveFunctions: LiveFunctions?

    public init(
        selection: TextModelSelection? = nil,
        instructions: String? = nil,
        title: String? = nil,
        mode: String? = nil,
        access: AccessLevel? = nil,
        cwd: String? = nil,
        personality: String? = nil,
        serviceTier: String? = nil,
        harnessId: String? = nil,
        liveFunctions: LiveFunctions? = nil
    ) {
        self.selection = selection
        self.instructions = instructions
        self.title = title
        self.mode = mode
        self.access = access
        self.cwd = cwd
        self.personality = personality
        self.serviceTier = serviceTier
        self.harnessId = harnessId
        self.liveFunctions = liveFunctions
    }
}

public struct CodexInputItem: Decodable, Equatable, Sendable {
    public enum Kind: String, Decodable, Sendable { case skill, mention }
    public let type: Kind
    public let name: String
    public let path: String

    public init(type: Kind, name: String, path: String) {
        self.type = type
        self.name = name
        self.path = path
    }
}

public struct SendOptions: Sendable {
    public var selection: TextModelSelection?
    public var stream: Bool
    public var attachments: [Attachment]
    public var inputItems: [CodexInputItem]
    public var outputSchema: JSONObject?
    public var collaborationMode: JSONObject?
    public var personality: String?
    public var summary: String?
    public var serviceTier: String?

    public init(
        selection: TextModelSelection? = nil,
        stream: Bool = true,
        attachments: [Attachment] = [],
        inputItems: [CodexInputItem] = [],
        outputSchema: JSONObject? = nil,
        collaborationMode: JSONObject? = nil,
        personality: String? = nil,
        summary: String? = nil,
        serviceTier: String? = nil
    ) {
        self.selection = selection
        self.stream = stream
        self.attachments = attachments
        self.inputItems = inputItems
        self.outputSchema = outputSchema
        self.collaborationMode = collaborationMode
        self.personality = personality
        self.summary = summary
        self.serviceTier = serviceTier
    }
}

public struct LiveContextItem: Sendable {
    public var role: String
    public var text: String

    public init(
        role: String,
        text: String
    ) {
        self.role = role
        self.text = text
    }
}

public struct LiveStartOptions: Sendable {
    public var prompt: String?
    public var instructions: String?
    public var includeStartupContext: Bool
    public var initialItems: [LiveContextItem]
    public var model: String?
    public var endInstructions: String?
    public var clientManagedHandoffs: Bool?
    public var delegationAckFiller: Bool?
    public var liveFunctions: LiveFunctions?
    public var functionSpeech: LiveFunctionSpeech?

    public init(
        prompt: String? = nil,
        instructions: String? = nil,
        includeStartupContext: Bool = true,
        initialItems: [LiveContextItem] = [],
        model: String? = nil,
        endInstructions: String? = nil,
        clientManagedHandoffs: Bool? = nil,
        delegationAckFiller: Bool? = nil,
        liveFunctions: LiveFunctions? = nil,
        functionSpeech: LiveFunctionSpeech? = nil
    ) {
        self.prompt = prompt
        self.instructions = instructions
        self.includeStartupContext = includeStartupContext
        self.initialItems = initialItems
        self.model = model
        self.endInstructions = endInstructions
        self.clientManagedHandoffs = clientManagedHandoffs
        self.delegationAckFiller = delegationAckFiller
        self.liveFunctions = liveFunctions
        self.functionSpeech = functionSpeech
    }
}
