import Foundation

public typealias JSONObject = [String: JSONValue]

public enum JSONValue: Codable, Equatable, Sendable {
    case object(JSONObject)
    case array([JSONValue])
    case string(String)
    case integer(Int64)
    case number(Double)
    case bool(Bool)
    case null

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() {
            self = .null
        } else if let x = try? c.decode(Bool.self) {
            self = .bool(x)
        } else if let x = try? c.decode(Int64.self) {
            self = .integer(x)
        } else if let x = try? c.decode(Double.self) {
            self = .number(x)
        } else if let x = try? c.decode(String.self) {
            self = .string(x)
        } else if let x = try? c.decode([JSONValue].self) {
            self = .array(x)
        } else {
            self = .object(try c.decode(JSONObject.self))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let x): try c.encode(x)
        case .integer(let x): try c.encode(x)
        case .number(let x): try c.encode(x)
        case .string(let x): try c.encode(x)
        case .array(let x): try c.encode(x)
        case .object(let x): try c.encode(x)
        }
    }

    public var object: JSONObject? { if case .object(let x) = self { x } else { nil } }
    public var array: [JSONValue]? { if case .array(let x) = self { x } else { nil } }
    public var string: String? { if case .string(let x) = self { x } else { nil } }
    public var int: Int? { if case .integer(let x) = self { Int(exactly: x) } else { nil } }
    public var bool: Bool? { if case .bool(let x) = self { x } else { nil } }
}

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral, ExpressibleByBooleanLiteral {
    public init(stringLiteral value: String) { self = .string(value) }
    public init(integerLiteral value: Int64) { self = .integer(value) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
}

public enum AccessLevel: String, Codable, Sendable, CaseIterable {
    case chat, workspace
    case fullAgent = "full_agent"

    private var rank: Int {
        switch self {
        case .chat: return 0
        case .workspace: return 1
        case .fullAgent: return 2
        }
    }

    public func permits(_ required: AccessLevel) -> Bool {
        rank >= required.rank
    }
}
public enum ConnectionState: Sendable, Equatable {
    case connectedLAN, connectedRelay, reconnecting, bridgeOffline, disconnected, pairingRevoked
}
public enum PairingStatus: Sendable, Equatable { case connected, offline, revoked }

public struct NearcordError: Error, LocalizedError, Sendable {
    public let code: String
    public let httpStatus: Int?
    public let wsCode: Int?
    public let mediaType: String?
    public let message: String
    public var errorDescription: String? { message }
    public init(
        _ code: String, _ message: String? = nil, httpStatus: Int? = nil,
        wsCode: Int? = nil, mediaType: String? = nil
    ) {
        self.code = code
        self.message = message ?? code
        self.httpStatus = httpStatus
        self.wsCode = wsCode
        self.mediaType = mediaType
    }
}

struct RPCOptions: Sendable {
    var limit: Int = 2 * 1024 * 1024
    var timeout: TimeInterval = 30
    var stream: Bool = false
    var onDelta: (@Sendable (String) -> Void)? = nil
    var onEvent: (@Sendable (JSONObject) -> Void)? = nil
    var onSas: (@Sendable (String) async -> Void)? = nil
    var onAccepted: (@Sendable () -> Void)? = nil
    var onDispatched: (@Sendable () -> Void)? = nil
}

/// Identifies the completed handshake of the currently connected route.
public struct PairingProof: Equatable, Sendable {
    public let sasCode: String
    public let transcript: Data
}

protocol SessionTransport: Sendable {
    func pairingProof() async -> PairingProof?
    func request(_ path: String, body: JSONObject, options: RPCOptions) async throws -> JSONObject
    func close() async
    func states() async -> AsyncStream<ConnectionState>
    func setSessionCheck(_ prepare: (@Sendable () async -> @Sendable (JSONObject) async -> Void)?) async
}

extension SessionTransport {
    func pairingProof() async -> PairingProof? { nil }
    func setSessionCheck(_ prepare: (@Sendable () async -> @Sendable (JSONObject) async -> Void)?) async {}
}

func sdkInvalid(_ field: String) -> NearcordError { NearcordError("invalid_body", "Invalid " + field) }
func sdkMalformed(_ field: String) -> NearcordError {
    NearcordError("invalid_response", "Invalid response field " + field)
}

extension Dictionary where Key == String, Value == JSONValue {
    func requiredString(_ key: String) throws -> String {
        guard let s = self[key]?.string else { throw sdkMalformed(key) }
        return s
    }
    func requiredObjects(_ key: String) throws -> [JSONObject] {
        guard let values = self[key]?.array else { throw sdkMalformed(key) }
        return try values.map {
            guard let o = $0.object else { throw sdkMalformed(key) }
            return o
        }
    }
}

func sdkThreadPath(_ threadId: String) throws -> String {
    guard !threadId.isEmpty, threadId.utf8.count <= 128,
        threadId.utf8.allSatisfy({
            (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95
        })
    else { throw sdkInvalid("threadId") }
    return "/v1/threads/" + threadId
}
