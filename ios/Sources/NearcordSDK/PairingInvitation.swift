import Foundation

internal struct BridgeBinding: Codable, Equatable, Sendable {
    let bridgeId: String
    let bridgePublicKey: Data
    let identityPin: Data?
    let relayUrl: String?
    let lastLanEndpoint: String?

    init(bridgeId: String, bridgePublicKey: Data, relayUrl: String?, lastLanEndpoint: String?, identityPin: Data? = nil)
        throws
    {
        guard identityPin.map({ $0.count == 32 }) ?? true, bridgePublicKey.count == 32,
            try NearcordProto.bridgeID(publicKey: bridgePublicKey) == bridgeId,
            relayUrl.map({ relayEndpoint($0) != nil }) ?? true,
            lastLanEndpoint.map({ lanEndpoint($0) != nil }) ?? true,
            relayUrl != nil || lastLanEndpoint != nil
        else { throw NearcordError("invalid_invitation") }
        self.bridgeId = bridgeId
        self.bridgePublicKey = bridgePublicKey
        self.identityPin = identityPin
        self.relayUrl = relayUrl
        self.lastLanEndpoint = lastLanEndpoint
    }

    func preservingPin(of previous: SavedBridge?) throws -> Self {
        guard let previous, previous.binding.bridgeId == bridgeId else { return self }
        guard let saved = previous.binding.identityPin else { throw NearcordError("corrupt_pairing") }
        return try pinned(saved)
    }

    func pinned(_ pin: Data) throws -> Self {
        guard identityPin == nil || identityPin == pin else { throw NearcordError("handshake_failed") }
        return try Self(
            bridgeId: bridgeId, bridgePublicKey: bridgePublicKey, relayUrl: relayUrl,
            lastLanEndpoint: lastLanEndpoint, identityPin: pin)
    }
}

public struct PairingInvitation: Sendable {
    internal let binding: BridgeBinding
    internal let secret: String
    public var bridgeId: String { binding.bridgeId }

    public init(_ invitation: String) throws {
        let start = "nearcord://pair?"
        guard invitation.utf8.count <= 2048, invitation.hasPrefix(start),
            !invitation.contains("#"), !invitation.contains("+")
        else { throw NearcordError("invalid_invitation") }
        var values: [String: String] = [:]
        for pair in invitation.dropFirst(start.count).split(separator: "&", omittingEmptySubsequences: false) {
            let item = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard item.count == 2, !item[0].isEmpty,
                values.updateValue(String(item[1]), forKey: String(item[0])) == nil
            else {
                throw NearcordError("invalid_invitation")
            }
        }
        let required = Set(["v", "bid", "ik", "pq", "s", "relay"])
        guard Set(values.keys) == required || Set(values.keys) == required.union(["lan"]),
            values["v"] == "4", let identityPin = values["pq"].flatMap(pairingKey), let id = values["bid"],
            let pub = values["ik"].flatMap(pairingKey),
            let secret = values["s"], pairingKey(secret) != nil,
            let relay = values["relay"]?.removingPercentEncoding
        else { throw NearcordError("invalid_invitation") }
        let lan = values["lan"]?.removingPercentEncoding
        guard values["lan"] == nil || lan != nil else { throw NearcordError("invalid_invitation") }
        binding = try BridgeBinding(
            bridgeId: id, bridgePublicKey: pub, relayUrl: relay, lastLanEndpoint: lan, identityPin: identityPin)
        self.secret = secret
    }
}

internal func validatePairingAppId(_ appId: String) throws {
    guard appId.utf8.count <= 128,
        appId.wholeMatch(of: /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/) != nil
    else {
        throw NearcordError("invalid_app_id")
    }
}

internal func pairDigits(_ code: String) throws -> String {
    guard code.utf8.count <= 32, code.utf8.allSatisfy({ (48...57).contains($0) || $0 == 45 || $0 == 32 }) else {
        throw NearcordError("invalid_invitation")
    }
    let digits = code.filter { $0 != " " && $0 != "-" }
    guard digits.utf8.count == 9 else { throw NearcordError("invalid_invitation") }
    return digits
}
