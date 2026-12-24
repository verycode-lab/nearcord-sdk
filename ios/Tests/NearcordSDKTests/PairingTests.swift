import Foundation
import XCTest

@testable import NearcordSDK

final class PairingTests: XCTestCase, @unchecked Sendable {
    private let appId = "test.nearcord"

    func testRestoreRequiresBothKeysAndRouteHintsPreserveThePin() async throws {
        let keys = try NearcordProto.generateIdentity()
        let pin = try NearcordProto.identityPin(secretKey: keys.secretKey)
        let other = Data(repeating: 3, count: 32)
        let binding = try BridgeBinding(
            bridgeId: NearcordProto.bridgeID(publicKey: keys.publicKey),
            bridgePublicKey: keys.publicKey, relayUrl: "wss://relay.nearcord.test", lastLanEndpoint: nil)
        let unpinned = SavedBridge(
            binding: binding, grantId: UUID(), bearer: pairingBase64(other), pin: nil, grantedAccess: "chat")
        XCTAssertThrowsError(try unpinned.validated())
        let stored = SavedBridge(
            binding: try binding.pinned(pin), grantId: UUID(), bearer: pairingBase64(other), pin: nil,
            grantedAccess: "chat")
        let store = InMemoryPairingStore()
        _ = try await store.saveBinding(
            appId: appId, data: JSONEncoder().encode(stored), grantId: stored.grantId, expecting: nil)
        let first = PairedGrant(stored, appId: appId, store: store)
        XCTAssertThrowsError(try stored.binding.pinned(other))
        XCTAssertEqual(try binding.preservingPin(of: stored), stored.binding)
        XCTAssertEqual(try binding.preservingPin(of: nil), binding)
        XCTAssertThrowsError(try binding.pinned(other).preservingPin(of: stored))
        let duplicate = await store.saveBinding(appId: appId, data: Data(), grantId: UUID(), expecting: nil)
        XCTAssertFalse(duplicate)
        await first.acceptHint(["lastLanEndpoint": .string("192.168.10.2:7799")])
        let data = await store.load(appId: appId, kind: .binding)
        let loaded = try JSONDecoder().decode(SavedBridge.self, from: XCTUnwrap(data)).validated()
        XCTAssertEqual(loaded.binding.identityPin, pin)
        XCTAssertEqual(loaded.bearer, stored.bearer)
        XCTAssertEqual(loaded.binding.lastLanEndpoint, "192.168.10.2:7799")
    }

    func testCredentialOriginsAndRedirectTargets() throws {
        let c = try RelayAppCredentials(trustedRelayUrl: "wss://relay.nearcord.com", bearerToken: "sample")
        for host in ["relay.nearcord.com", "eu.relay.nearcord.com", "us-east1.relay.nearcord.com"] {
            let url = URL(string: "wss://\(host):443/v2/client")!
            XCTAssertEqual(c.authorization(for: url), "Bearer sample")
        }
        for destination in [
            "ws://relay.nearcord.com", "wss://relay.nearcord.com:8443", "wss://a.b.relay.nearcord.com",
            "wss://evil-relay.nearcord.com", "wss://other.example", "wss://127.0.0.1",
            "wss://[::1]", "wss://relay.nearcord.com@evil.example", "wss://-west.relay.nearcord.com",
            "wss://relay.nearcord.com/v2/client?other", "wss://relay.nearcord.com/%2fadmin",
        ] {
            XCTAssertFalse(c.matchesOrigin(destination), destination)
        }
        for origin in ["wss://127.0.0.1", "wss://127.1", "wss://0x7f000001", "wss://[::1]", "ws://relay.nearcord.com"] {
            XCTAssertThrowsError(try RelayAppCredentials(trustedRelayUrl: origin, bearerToken: "sample"))
        }
        XCTAssertThrowsError(
            try RelayAppCredentials(trustedRelayUrl: c.trustedRelayUrl, bearerToken: "token\nX-Injected: header"))
    }

    func testInvitationPinsBridgeKeyAndAcceptsOnlyV4AndCanonicalKeys() throws {
        let keys = try NearcordProto.generateIdentity()
        let id = try NearcordProto.bridgeID(publicKey: keys.publicKey)
        let secret = String(repeating: "A", count: 43)
        let valid =
            "nearcord://pair?v=4&bid=\(id)&ik=\(pairingBase64(keys.publicKey))&pq=\(pairingBase64(try NearcordProto.identityPin(secretKey: keys.secretKey)))&s=\(secret)&relay=wss%3A%2F%2Frelay.nearcord.com&lan=192.168.10.1%3A7799"
        XCTAssertEqual(try PairingInvitation(valid).bridgeId, id)
        for bad in [
            valid.replacingOccurrences(of: "v=4", with: "v=3"), valid.replacingOccurrences(of: "pq=", with: "wrong="),
            valid.replacingOccurrences(of: "v=4", with: "v=1"), valid.replacingOccurrences(of: "v=4", with: "v=2"),
            valid.replacingOccurrences(of: id, with: secret), valid + "&v=4", valid + "#other", valid + "&extra=1",
            valid.replacingOccurrences(of: "192.168.10.1", with: "8.8.8.8"),
            valid.replacingOccurrences(of: "s=\(secret)", with: "s=\(secret.dropLast())B"),
        ] {
            XCTAssertThrowsError(try PairingInvitation(bad), bad)
        }
        XCTAssertEqual(try pairDigits("012-345-678"), "012345678")
        XCTAssertThrowsError(try pairDigits("０12-345-678"))
    }

    func testIdentityPersistsPerInstallationAndCorruptGrantCanBeForgotten() async throws {
        let store = InMemoryPairingStore()
        async let first = PairingIdentity.get(appId: appId, store: store, create: true)
        async let second = PairingIdentity.get(appId: appId, store: store, create: true)
        let (a, b) = try await (first, second)
        XCTAssertEqual(a.secretKey, b.secretKey)
        XCTAssertEqual(a.secretKey.count, 64)
        XCTAssertNotEqual(a.secretKey.prefix(32), a.secretKey.suffix(32))
        var changed = a.secretKey
        changed[41] ^= 1
        XCTAssertNotEqual(a.devicePin, try NearcordProto.identityPin(secretKey: changed))
        XCTAssertEqual(a.ownerKey, b.ownerKey)
        let other = try await PairingIdentity.get(appId: "test.other", store: store, create: true)
        XCTAssertNotEqual(a.publicKey, other.publicKey)
        let grant = UUID()
        _ = await store.saveBinding(appId: appId, data: Data([255]), grantId: grant, expecting: nil)
        let staleWrite = await store.saveBinding(appId: appId, data: Data(), grantId: UUID(), expecting: UUID())
        XCTAssertFalse(staleWrite)
        await store.removeBinding(appId: appId, expecting: UUID())
        do {
            _ = try await NearcordSession.restore(appId: appId, store: store)
            XCTFail("Expected corrupt pairing")
        } catch let error as NearcordError { XCTAssertEqual(error.code, "corrupt_pairing") }
        try await NearcordSession.forget(appId: appId, store: store)
        let restored = try await NearcordSession.restore(appId: appId, store: store)
        XCTAssertNil(restored)
        let kept = try await PairingIdentity.get(appId: appId, store: store, create: false)
        XCTAssertEqual(kept.publicKey, a.publicKey)
        XCTAssertEqual(kept.ownerKey, a.ownerKey)
    }

    func testMissingOrMismatchedIdentityNeverRotatesUnderAGrant() async throws {
        let store = InMemoryPairingStore()
        _ = await store.saveBinding(appId: appId, data: Data([1]), grantId: UUID(), expecting: nil)
        do {
            _ = try await PairingIdentity.get(appId: appId, store: store, create: true)
            XCTFail("Missing installation identity was replaced")
        } catch let error as NearcordError { XCTAssertEqual(error.code, "corrupt_pairing") }
        let missing = await store.load(appId: appId, kind: .identity)
        XCTAssertNil(missing)
        let wrong = try JSONEncoder().encode([
            "secretKey": Data(repeating: 1, count: 32),
            "publicKey": Data(repeating: 2, count: 32), "ownerKey": Data(repeating: 3, count: 32),
        ])
        _ = await store.insertIdentity(appId: appId, data: wrong)
        do {
            _ = try await PairingIdentity.get(appId: appId, store: store, create: false)
            XCTFail("Mismatched identity accepted")
        } catch let error as NearcordError { XCTAssertEqual(error.code, "corrupt_pairing") }
    }

    func testStaleVerificationCannotUndoApprovedAccessChange() async throws {
        let store = InMemoryPairingStore()
        let keys = try NearcordProto.generateIdentity()
        let bridge = try BridgeBinding(
            bridgeId: NearcordProto.bridgeID(publicKey: keys.publicKey), bridgePublicKey: keys.publicKey,
            relayUrl: "wss://relay.nearcord.com", lastLanEndpoint: nil,
            identityPin: NearcordProto.identityPin(secretKey: keys.secretKey))
        let saved = SavedBridge(
            binding: bridge, grantId: UUID(), bearer: String(repeating: "A", count: 43), pin: nil, grantedAccess: "chat"
        )
        _ = try await store.saveBinding(
            appId: appId, data: JSONEncoder().encode(saved), grantId: saved.grantId, expecting: nil)
        let grant = PairedGrant(saved, appId: appId, store: store)
        let oldRevision = await grant.accessRevision
        try await grant.applyAccess(.workspace)
        try await grant.applySession(
            ["paired": true, "capabilities": .object(["access": "chat"])], expectedRevision: oldRevision)
        let data = await store.load(appId: appId, kind: .binding)
        let result = try JSONDecoder().decode(SavedBridge.self, from: XCTUnwrap(data))
        XCTAssertEqual(result.grantedAccess, "workspace")
    }
}
