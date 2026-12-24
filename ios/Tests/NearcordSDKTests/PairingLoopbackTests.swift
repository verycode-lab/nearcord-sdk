import Foundation
import XCTest

@testable import NearcordSDK

private actor GrantFixture {
    let codeHash: String
    let deviceKind: DeviceKind?
    let ticket = pairingBase64(Data(repeating: 3, count: 32))
    let token = pairingBase64(Data(repeating: 4, count: 32))
    let secret = pairingBase64(Data(repeating: 5, count: 32))
    private(set) var access: AccessLevel = .workspace
    private(set) var paths: [String] = []
    private(set) var sas: String?

    init(deviceKind: DeviceKind?) throws {
        self.deviceKind = deviceKind
        codeHash = try NearcordProto.pairCodeHash("001002003")
    }
    func presented(_ value: String) { sas = value }

    func dispatch(_ path: String, _ body: JSONObject, _ auth: String?) throws -> JSONObject {
        paths.append(path)
        switch path {
        case "/v1/pair-code/resolve":
            XCTAssertNil(auth)
            XCTAssertEqual(body, ["codeHash": .string(codeHash)])
            return ["pairTicket": .string(ticket)]
        case "/v1/pair":
            XCTAssertNil(auth)
            XCTAssertEqual(body["deviceKind"]?.string, deviceKind?.rawValue)
            XCTAssertEqual(body["appId"], "test.nearcord")
            XCTAssertEqual(body["projectName"], "Swift Tests")
            XCTAssertEqual(body["access"], "workspace")
            XCTAssertNotNil(body["ownerKey"]?.string.flatMap(pairingKey))
            XCTAssertNotNil(sas)
            if let mode = body["mode"] {
                XCTAssertEqual(mode, "code")
                XCTAssertEqual(body["codeHash"], .string(codeHash))
                XCTAssertEqual(body["pairTicket"], .string(ticket))
                XCTAssertNil(body["secret"])
            } else {
                XCTAssertEqual(body["secret"], .string(secret))
            }
            return [
                "token": .string(token), "replacement": .bool(deviceKind == .phone),
                "capabilities": .object(["access": "workspace", "openOnComputer": true]),
            ]
        case "/v1/session":
            XCTAssertEqual(auth, "Bearer " + token)
            XCTAssertEqual(body["deviceKind"]?.string, deviceKind?.rawValue)
            return [
                "paired": true, "capabilities": .object(["access": .string(access.rawValue), "openOnComputer": true]),
            ]
        case "/v1/session/access":
            XCTAssertEqual(auth, "Bearer " + token)
            access = try XCTUnwrap(body["access"]?.string.flatMap(AccessLevel.init(rawValue:)))
            return ["access": .string(access.rawValue)]
        default: throw NearcordError("unexpected_test_rpc", path)
        }
    }
}

final class PairingLoopbackTests: XCTestCase, @unchecked Sendable {
    enum Source { case qr, codeLAN, codeWAN }

    func testQRAndCodePairingOverPQIncludingAuthenticatedGrantAndSAS() async throws {
        for source in [Source.qr, .codeLAN, .codeWAN] {
            let kind: DeviceKind? = source == .qr ? .tablet : source == .codeWAN ? .phone : nil
            let handler = try GrantFixture(deviceKind: kind)
            let store = InMemoryPairingStore()
            let relay = try LoopbackRelay { path, body, auth in
                if path == "/v1/session" {
                    let saved = try await SavedBridge.load(appId: "test.nearcord", store: store)
                    XCTAssertEqual(saved?.bearer, handler.token)
                }
                return try await handler.dispatch(path, body, auth)
            }
            let listener = try LoopbackListener { socket, headers in await relay.serve(socket, headers: headers) }
            let url = try await listener.start()
            defer { listener.close() }
            let publicKey = relay.bridge.publicKey
            let bridgeId = try NearcordProto.bridgeID(publicKey: publicKey)
            let region = "wss://eu.relay.nearcord.com/v2/client"
            let endpoint = "192.168.10.2:7799"
            let binding = try BridgeBinding(
                bridgeId: bridgeId, bridgePublicKey: publicKey, relayUrl: region,
                lastLanEndpoint: source == .codeLAN ? endpoint : nil)
            var services = PairingServices()
            services.deviceKind = { kind }
            services.open = { factory, target, local, _, hint in
                XCTAssertEqual(local, source == .codeLAN)
                return try RelayV2Transport(
                    endpoint: url, appId: factory.appId, bridgeId: target.bridgeId,
                    bridgePublicKey: target.bridgePublicKey, deviceSecret: factory.identity.secretKey,
                    devicePublicKey: factory.identity.publicKey, grant: nil, authorization: nil,
                    allowLoopbackTests: true, identityPin: target.identityPin, onRouteHint: hint)
            }
            services.browse = { _ in
                source == .codeLAN ? [BonjourCandidate(endpoint: endpoint, bridgeId: bridgeId)] : []
            }
            services.descriptor = { host, id in
                XCTAssertEqual(host, endpoint)
                XCTAssertEqual(id, bridgeId)
                return (binding, String(repeating: "a", count: 64))
            }
            services.redeem = { _, hash, app, _ in
                XCTAssertEqual(source, .codeWAN)
                XCTAssertEqual(hash, handler.codeHash)
                XCTAssertEqual(app, "test.nearcord")
                return (binding, handler.ticket)
            }
            if source == .codeWAN {
                let prior = SavedBridge(
                    binding: try binding.pinned(NearcordProto.identityPin(secretKey: relay.bridge.secretKey)),
                    grantId: UUID(), bearer: handler.secret, pin: nil, grantedAccess: "chat")
                _ = try await PairingIdentity.get(appId: "test.nearcord", store: store, create: true)
                _ = try await store.saveBinding(
                    appId: "test.nearcord", data: JSONEncoder().encode(prior),
                    grantId: prior.grantId, expecting: nil)
            }
            let flow = try await PairingFlow(
                appId: "test.nearcord", projectName: "Swift Tests", access: .workspace,
                credentials: nil, store: store, services: services)
            let hash = try NearcordProto.pairCodeHash(pairDigits("001-002-003"))
            let attempt: PairingAttempt
            if source == .qr {
                let qr =
                    "nearcord://pair?v=4&pq=\(pairingBase64(try NearcordProto.identityPin(secretKey: relay.bridge.secretKey)))&ik=\(pairingBase64(publicKey))&bid=\(bridgeId)&s=\(handler.secret)&relay=\(region)"
                attempt = try await flow.qr(PairingInvitation(qr))
            } else {
                attempt = try await flow.code(hash, relay: URL(string: "wss://relay.nearcord.com")!)
            }
            let session = try await flow.finish(attempt, hash: source == .qr ? nil : hash) {
                await handler.presented($0)
            }
            let actualSas = await relay.sas
            let shownSas = await handler.sas
            XCTAssertEqual(actualSas, shownSas)
            XCTAssertNotNil(shownSas?.wholeMatch(of: /^[0-9]{3}-[0-9]{3}$/))
            let paths = await handler.paths
            let expected = source == .codeLAN ? ["/v1/pair-code/resolve", "/v1/pair"] : ["/v1/pair"]
            XCTAssertEqual(paths, source == .codeWAN ? expected + ["/v1/session"] : expected)

            if source != .codeLAN {
                let verified = try await session.verifyPairing()
                XCTAssertEqual(verified, .connected)
                let updated = try await session.requestAccess(.chat)
                XCTAssertEqual(updated, .chat)
                await handler.presented("")
                _ = try await session.requestAccess(.workspace) { await handler.presented($0) }
                let upgradeCode = await handler.sas
                let channelCode = await relay.sas
                XCTAssertNotNil(upgradeCode)
                XCTAssertEqual(upgradeCode, channelCode)
                _ = try await session.requestAccess(.chat) { _ in XCTFail("Downgrade displayed a code") }
            }
            let saved = await store.load(appId: "test.nearcord", kind: .binding)
            let grant = try JSONDecoder().decode(SavedBridge.self, from: XCTUnwrap(saved))
            XCTAssertEqual(grant.binding.identityPin, try NearcordProto.identityPin(secretKey: relay.bridge.secretKey))
            let restored = try await NearcordSession.restore(appId: "test.nearcord", store: store)
            let access = await restored?.grantedAccess
            XCTAssertEqual(access, source == .codeLAN ? .workspace : .chat)
            await restored?.detach()
            if source == .codeWAN {
                let stream = await session.observeConnection()
                try await relay.revokeActive(bearer: handler.token)
                let last = try await withThrowingTaskGroup(of: ConnectionState?.self) { tasks in
                    tasks.addTask {
                        var last: ConnectionState?
                        for await state in stream { last = state }
                        return last
                    }
                    tasks.addTask {
                        try await Task.sleep(for: .seconds(3))
                        throw NearcordError("test_timeout")
                    }
                    defer { tasks.cancelAll() }
                    return try await tasks.next() ?? nil
                }
                XCTAssertEqual(last, .pairingRevoked)
                let absent = try await NearcordSession.restore(appId: "test.nearcord", store: store)
                XCTAssertNil(absent)
            }
            await session.detach()
        }
    }
}
