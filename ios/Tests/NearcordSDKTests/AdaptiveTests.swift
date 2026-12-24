import Foundation
import XCTest

@testable import NearcordSDK

private final class FakeLocalReachability: @unchecked Sendable {
    private let lock = NSLock()
    private var available = true
    func isAvailable() -> Bool { lock.withLock { available } }
    func loseLAN() { lock.withLock { available = false } }
}

private actor PendingMutation {
    var started = false
    var released = false
    func hold() async throws {
        started = true
        let deadline = ContinuousClock.now + .seconds(5)
        while !released {
            if ContinuousClock.now > deadline { throw NearcordError("test_timeout") }
            try await Task.sleep(for: .milliseconds(5))
        }
    }
    func release() { released = true }
}

final class AdaptiveTests: XCTestCase, @unchecked Sendable {
    func testAfterOutageIdleRecoveryOnlyProbesTheSession() async throws {
        let token = pairingBase64(Data(repeating: 9, count: 32))
        let relay = try LoopbackRelay { path, _, auth in
            XCTAssertEqual(path, "/v1/session")
            XCTAssertEqual(auth, "Bearer " + token)
            return ["paired": true]
        }
        let listener = try LoopbackListener { ws, headers in await relay.serve(ws, headers: headers) }
        let url = try await listener.start()
        defer { listener.close() }
        let app = "test.nearcord"
        let store = InMemoryPairingStore()
        let identity = try await PairingIdentity.get(appId: app, store: store, create: true)
        let pub = relay.bridge.publicKey
        let binding = try BridgeBinding(
            bridgeId: NearcordProto.bridgeID(publicKey: pub), bridgePublicKey: pub,
            relayUrl: "wss://relay.nearcord.test", lastLanEndpoint: nil,
            identityPin: NearcordProto.identityPin(secretKey: relay.bridge.secretKey))
        let record = SavedBridge(binding: binding, grantId: UUID(), bearer: token, pin: nil, grantedAccess: "chat")
        _ = try await store.saveBinding(
            appId: app, data: JSONEncoder().encode(record), grantId: record.grantId, expecting: nil)
        let factory = PairingChannelFactory(appId: app, identity: identity, credentials: nil)
        let offline = FakeLocalReachability()
        let routes = AdaptiveRoutes(
            browse: { _ in [] },
            open: { factory, target, bearer, _, _, hint in
                if offline.isAvailable() { throw NearcordError("bridge_offline") }
                let channel = try RelayV2Transport(
                    endpoint: url, appId: app, bridgeId: target.bridgeId,
                    bridgePublicKey: target.bridgePublicKey, deviceSecret: factory.identity.secretKey,
                    devicePublicKey: factory.identity.publicKey,
                    grant: bearer, authorization: nil, allowLoopbackTests: true, identityPin: target.identityPin,
                    onRouteHint: hint)
                _ = try await channel.connect()
                return channel
            })
        let transport = AdaptiveRelayTransport(
            factory: factory, grant: PairedGrant(record, appId: app, store: store), initial: nil, network: routes)
        do {
            _ = try await transport.request("/v1/threads/create", body: [:], options: RPCOptions(timeout: 3))
            XCTFail("Unreachable Bridge accepted a mutation")
        } catch let error as NearcordError { XCTAssertEqual(error.code, "bridge_offline") }
        offline.loseLAN()
        let deadline = ContinuousClock.now + .seconds(4)
        while await relay.requestHeads < 1, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        let heads = await relay.requestHeads
        XCTAssertEqual(heads, 1)
        await transport.close()
    }

    func testRediscoverOnlyThePinnedBridgeAndPersistItsAuthenticatedEndpoint() async throws {
        let app = "test.nearcord"
        let endpoint = "192.168.10.8:7799"
        let token = pairingBase64(Data(repeating: 8, count: 32))
        let relay = try LoopbackRelay { path, _, auth in
            XCTAssertEqual(auth, "Bearer " + token)
            XCTAssertEqual(path, "/v1/session")
            return [
                "paired": true, "lanEndpoint": .string(endpoint), "pin": .string(String(repeating: "a", count: 64)),
            ]
        }
        let listener = try LoopbackListener { ws, headers in await relay.serve(ws, headers: headers) }
        let url = try await listener.start()
        defer { listener.close() }
        let store = InMemoryPairingStore()
        let identity = try await PairingIdentity.get(appId: app, store: store, create: true)
        let pub = relay.bridge.publicKey
        let binding = try BridgeBinding(
            bridgeId: NearcordProto.bridgeID(publicKey: pub), bridgePublicKey: pub,
            relayUrl: nil, lastLanEndpoint: "192.168.10.2:7799",
            identityPin: NearcordProto.identityPin(secretKey: relay.bridge.secretKey))
        let record = SavedBridge(binding: binding, grantId: UUID(), bearer: token, pin: nil, grantedAccess: "chat")
        _ = try await store.saveBinding(
            appId: app, data: JSONEncoder().encode(record), grantId: record.grantId, expecting: nil)
        let grant = PairedGrant(record, appId: app, store: store)
        let factory = PairingChannelFactory(appId: app, identity: identity, credentials: nil)
        let network = AdaptiveRoutes(
            localPeer: { _ in true },
            browse: { _ in
                [
                    BonjourCandidate(endpoint: "192.168.10.3:7799", bridgeId: token),
                    BonjourCandidate(endpoint: endpoint, bridgeId: binding.bridgeId),
                ]
            },
            open: { factory, target, bearer, lan, pin, hint in
                if target == binding { throw NearcordError("bridge_offline") }
                XCTAssertTrue(lan)
                XCTAssertEqual(target.lastLanEndpoint, endpoint)
                XCTAssertEqual(target.bridgePublicKey, pub)
                XCTAssertNil(pin)
                let channel = try RelayV2Transport(
                    endpoint: url, appId: factory.appId, bridgeId: target.bridgeId,
                    bridgePublicKey: target.bridgePublicKey, deviceSecret: factory.identity.secretKey,
                    devicePublicKey: factory.identity.publicKey,
                    grant: bearer, authorization: nil, lan: true, allowLoopbackTests: true,
                    identityPin: target.identityPin, onRouteHint: hint)
                _ = try await channel.connect()
                return channel
            })
        let transport = AdaptiveRelayTransport(factory: factory, grant: grant, initial: nil, network: network)
        _ = try await transport.request("/v1/session", body: [:], options: RPCOptions(timeout: 3))
        let saved = await store.load(appId: app, kind: .binding)
        let migrated = try JSONDecoder().decode(SavedBridge.self, from: XCTUnwrap(saved))
        XCTAssertEqual(migrated.binding.lastLanEndpoint, endpoint)
        XCTAssertEqual(migrated.binding.identityPin, try NearcordProto.identityPin(secretKey: relay.bridge.secretKey))
        XCTAssertEqual(migrated.bearer, token)
        await transport.close()
    }

    func testSwitchWhileLANMutationIsOutstandingDoesNotRepeatOrAbortIt() async throws {
        let local = FakeLocalReachability()
        let mutation = PendingMutation()
        let token = pairingBase64(Data(repeating: 8, count: 32))
        let lanPeer = try LoopbackRelay { route, _, authorization in
            XCTAssertEqual(route, "/v1/threads/create")
            XCTAssertEqual(authorization, "Bearer " + token)
            try await mutation.hold()
            return ["id": "created-once"]
        }
        let wanPeer = try LoopbackRelay(bridgeIdentity: lanPeer.bridge) { route, _, authorization in
            XCTAssertEqual(route, "/v1/models")
            XCTAssertEqual(authorization, "Bearer " + token)
            return ["route": "WAN"]
        }
        let lanListener = try LoopbackListener { ws, headers in await lanPeer.serve(ws, headers: headers) }
        let wanListener = try LoopbackListener { ws, headers in await wanPeer.serve(ws, headers: headers) }
        let lanURL = try await lanListener.start()
        let wanURL = try await wanListener.start()
        defer {
            lanListener.close()
            wanListener.close()
        }
        let app = "test.nearcord"
        let store = InMemoryPairingStore()
        let identity = try await PairingIdentity.get(appId: app, store: store, create: true)
        let pub = lanPeer.bridge.publicKey
        let binding = try BridgeBinding(
            bridgeId: NearcordProto.bridgeID(publicKey: pub), bridgePublicKey: pub,
            relayUrl: "wss://relay.nearcord.test", lastLanEndpoint: "192.168.10.2:7799",
            identityPin: NearcordProto.identityPin(secretKey: lanPeer.bridge.secretKey))
        let record = SavedBridge(binding: binding, grantId: UUID(), bearer: token, pin: nil, grantedAccess: "chat")
        _ = try await store.saveBinding(
            appId: app, data: JSONEncoder().encode(record), grantId: record.grantId, expecting: nil)
        let grant = PairedGrant(record, appId: app, store: store)
        let factory = PairingChannelFactory(appId: app, identity: identity, credentials: nil)
        let network = AdaptiveRoutes(
            localPeer: { _ in local.isAvailable() }, browse: { _ in [] },
            open: { factory, target, bearer, lan, _, hint in
                let channel = try RelayV2Transport(
                    endpoint: lan ? lanURL : wanURL, appId: factory.appId, bridgeId: target.bridgeId,
                    bridgePublicKey: target.bridgePublicKey, deviceSecret: factory.identity.secretKey,
                    devicePublicKey: factory.identity.publicKey,
                    grant: bearer, authorization: nil, lan: lan, allowLoopbackTests: true,
                    identityPin: target.identityPin, onRouteHint: hint)
                _ = try await channel.connect()
                return channel
            })
        let transport = AdaptiveRelayTransport(factory: factory, grant: grant, initial: nil, network: network)
        let first = Task {
            try await transport.request("/v1/threads/create", body: [:], options: RPCOptions(timeout: 5))
        }
        let deadline = ContinuousClock.now + .seconds(5)
        while !(await mutation.started) {
            if ContinuousClock.now > deadline { throw NearcordError("test_timeout") }
            try await Task.sleep(for: .milliseconds(5))
        }
        local.loseLAN()
        let newRoute = try await transport.request("/v1/models", body: [:], options: RPCOptions(timeout: 3))
        XCTAssertEqual(newRoute["route"], "WAN")
        await mutation.release()
        let result = try await first.value
        XCTAssertEqual(result["id"], "created-once")
        let localHeads = await lanPeer.requestHeads
        let remoteHeads = await wanPeer.requestHeads
        XCTAssertEqual(localHeads, 1)
        XCTAssertEqual(remoteHeads, 1)
        await transport.close()
    }

    func testRecoveryAndReconnectSendDeviceKindAndRefreshSessionGrant() async throws {
        let token = pairingBase64(Data(repeating: 7, count: 32))
        let receivedDeviceKinds = LockBoxAdaptive<[String?]>([])
        let relay = try LoopbackRelay { path, body, auth in
            XCTAssertEqual(path, "/v1/session")
            XCTAssertEqual(auth, "Bearer " + token)
            receivedDeviceKinds.withLock { $0.append(body["deviceKind"]?.string) }
            return [
                "paired": true,
                "capabilities": .object(["access": "full_agent", "openOnComputer": true]),
            ]
        }
        let listener = try LoopbackListener { ws, headers in await relay.serve(ws, headers: headers) }
        let url = try await listener.start()
        defer { listener.close() }

        let app = "test.nearcord"
        let store = InMemoryPairingStore()
        let identity = try await PairingIdentity.get(appId: app, store: store, create: true)
        let pub = relay.bridge.publicKey
        let binding = try BridgeBinding(
            bridgeId: NearcordProto.bridgeID(publicKey: pub), bridgePublicKey: pub,
            relayUrl: "wss://relay.nearcord.test", lastLanEndpoint: nil,
            identityPin: NearcordProto.identityPin(secretKey: relay.bridge.secretKey))
        let record = SavedBridge(binding: binding, grantId: UUID(), bearer: token, pin: nil, grantedAccess: "chat")
        _ = try await store.saveBinding(
            appId: app, data: JSONEncoder().encode(record), grantId: record.grantId, expecting: nil)
        let factory = PairingChannelFactory(appId: app, identity: identity, credentials: nil)
        let offline = FakeLocalReachability()
        let routes = AdaptiveRoutes(
            browse: { _ in [] },
            open: { factory, target, bearer, _, _, hint in
                if offline.isAvailable() { throw NearcordError("bridge_offline") }
                let channel = try RelayV2Transport(
                    endpoint: url, appId: app, bridgeId: target.bridgeId,
                    bridgePublicKey: target.bridgePublicKey, deviceSecret: factory.identity.secretKey,
                    devicePublicKey: factory.identity.publicKey,
                    grant: bearer, authorization: nil, allowLoopbackTests: true, identityPin: target.identityPin,
                    onRouteHint: hint,
                    deviceKind: .phone)
                _ = try await channel.connect()
                return channel
            })
        let transport = AdaptiveRelayTransport(
            factory: factory,
            grant: PairedGrant(record, appId: app, store: store),
            initial: nil,
            network: routes,
            deviceKind: .phone
        )
        let session = NearcordSession(
            transport: transport, deviceKind: .phone, grantedAccess: .chat, canOpenOnComputer: false)
        // Give observeRevocation() a moment to attach setSessionCheck on transport.
        try await Task.sleep(for: .milliseconds(30))

        do {
            _ = try await session.listChats()
            XCTFail("Expected bridge_offline")
        } catch let error as NearcordError { XCTAssertEqual(error.code, "bridge_offline") }

        offline.loseLAN()
        let deadline = ContinuousClock.now + .seconds(4)
        while await session.grantedAccess != .fullAgent, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(25))
        }
        let refreshedAccess = await session.grantedAccess
        let refreshedDesktop = await session.canOpenOnComputer
        XCTAssertEqual(refreshedAccess, .fullAgent)
        XCTAssertTrue(refreshedDesktop)
        XCTAssertEqual(receivedDeviceKinds.withLock { $0 }, ["phone"])

        await session.detach()
    }
}

private final class LockBoxAdaptive<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: T
    init(_ value: T) { self.value = value }
    func withLock<R>(_ body: (inout T) -> R) -> R { lock.withLock { body(&value) } }
}
