import CryptoKit
import Foundation
import Security

public enum PairingRecordKind: String, Sendable {
    case identity
    case binding
}

/// Persist opaque records securely. Each conditional mutation must be atomic, including across store instances.
public protocol PairingStore: Sendable {
    func load(appId: String, kind: PairingRecordKind) async throws -> Data?
    func insertIdentity(appId: String, data: Data) async throws -> Bool
    /// Insert only if absent when expecting is nil. Otherwise replace only the matching grant.
    func saveBinding(appId: String, data: Data, grantId: UUID, expecting: UUID?) async throws -> Bool
    /// Without an expected grant, remove even a damaged record.
    func removeBinding(appId: String, expecting: UUID?) async throws
}

public actor InMemoryPairingStore: PairingStore {
    private var identities: [String: Data] = [:]
    private var bindings: [String: (UUID, Data)] = [:]

    public init() {}

    public func load(appId: String, kind: PairingRecordKind) -> Data? {
        kind == .identity ? identities[appId] : bindings[appId]?.1
    }

    public func insertIdentity(appId: String, data: Data) -> Bool {
        guard identities[appId] == nil else { return false }
        identities[appId] = data
        return true
    }

    public func saveBinding(appId: String, data: Data, grantId: UUID, expecting: UUID?) -> Bool {
        guard bindings[appId]?.0 == expecting else { return false }
        bindings[appId] = (grantId, data)
        return true
    }

    public func removeBinding(appId: String, expecting: UUID?) {
        if let expecting, bindings[appId]?.0 != expecting { return }
        bindings.removeValue(forKey: appId)
    }
}

internal struct PairingIdentity: Codable, Sendable {
    private(set) var secretKey: Data
    let publicKey: Data
    private(set) var ownerKey: Data
    let devicePin: Data

    static func get(appId: String, store: any PairingStore, create: Bool) async throws -> Self {
        func readExisting() async throws -> Self? {
            guard var data = try await store.load(appId: appId, kind: .identity) else { return nil }
            defer { data.resetBytes(in: data.startIndex..<data.endIndex) }
            guard let item = try? JSONDecoder().decode(Self.self, from: data),
                item.secretKey.count == 64, item.publicKey.count == 32, item.ownerKey.count == 32,
                let pin = try? NearcordProto.identityPin(secretKey: item.secretKey), item.devicePin == pin,
                let signing = try? Curve25519.Signing.PrivateKey(rawRepresentation: item.secretKey.prefix(32)),
                signing.publicKey.rawRepresentation == item.publicKey
            else {
                throw NearcordError("corrupt_pairing")
            }
            return item
        }
        if let existing = try await readExisting() { return existing }
        guard create else { throw NearcordError("corrupt_pairing") }
        if try await store.load(appId: appId, kind: .binding) != nil {
            // A concurrent first pairing may have won the race since our initial read.
            guard let existing = try await readExisting() else { throw NearcordError("corrupt_pairing") }
            return existing
        }
        var keys = try NearcordProto.generateIdentity()
        defer { keys.secretKey.resetBytes(in: keys.secretKey.startIndex..<keys.secretKey.endIndex) }
        var owner = Data(count: 32)
        guard
            owner.withUnsafeMutableBytes({ SecRandomCopyBytes(kSecRandomDefault, $0.count, $0.baseAddress!) })
                == errSecSuccess
        else {
            throw NearcordError("identity_unavailable")
        }
        defer { owner.resetBytes(in: owner.startIndex..<owner.endIndex) }
        let value = Self(
            secretKey: keys.secretKey, publicKey: keys.publicKey, ownerKey: owner,
            devicePin: try NearcordProto.identityPin(secretKey: keys.secretKey))
        var encoded = try JSONEncoder().encode(value)
        defer { encoded.resetBytes(in: encoded.startIndex..<encoded.endIndex) }
        if try await store.insertIdentity(appId: appId, data: encoded) { return value }
        guard let winner = try await readExisting() else { throw NearcordError("identity_unavailable") }
        return winner
    }
}

internal struct SavedBridge: Codable, Sendable {
    var binding: BridgeBinding
    let grantId: UUID
    let bearer: String
    var pin: String?
    var grantedAccess: String?

    static func load(appId: String, store: any PairingStore) async throws -> Self? {
        guard var data = try await store.load(appId: appId, kind: .binding) else { return nil }
        defer { data.resetBytes(in: data.startIndex..<data.endIndex) }
        guard let saved = try? JSONDecoder().decode(Self.self, from: data).validated() else {
            throw NearcordError("corrupt_pairing")
        }
        return saved
    }

    func validated() throws -> Self {
        _ = try BridgeBinding(
            bridgeId: binding.bridgeId, bridgePublicKey: binding.bridgePublicKey,
            relayUrl: binding.relayUrl, lastLanEndpoint: binding.lastLanEndpoint, identityPin: binding.identityPin)
        guard binding.identityPin != nil, pairingKey(bearer) != nil,
            pin.map({ $0.wholeMatch(of: /^[0-9a-f]{64}$/) != nil }) ?? true,
            grantedAccess.map({ AccessLevel(rawValue: $0) != nil }) ?? true
        else { throw NearcordError("corrupt_pairing") }
        return self
    }

    func updating(_ reply: JSONObject) throws -> Self {
        let endpoint = reply["lanEndpoint"]?.string
        let certificate = reply["pin"]?.string
        guard (endpoint == nil) == (certificate == nil),
            certificate.map({ $0.wholeMatch(of: /^[0-9a-f]{64}$/) != nil }) ?? true
        else {
            throw NearcordError("invalid_response")
        }
        var result = self
        result.binding = try BridgeBinding(
            bridgeId: binding.bridgeId, bridgePublicKey: binding.bridgePublicKey,
            relayUrl: reply["relayUrl"]?.string ?? binding.relayUrl,
            lastLanEndpoint: endpoint ?? binding.lastLanEndpoint, identityPin: binding.identityPin)
        result.pin = certificate ?? pin
        if let access = reply["capabilities"]?.object?["access"]?.string {
            guard AccessLevel(rawValue: access) != nil else { throw NearcordError("invalid_response") }
            result.grantedAccess = access
        }
        return result
    }
}
