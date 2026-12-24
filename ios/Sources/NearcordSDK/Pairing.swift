import Foundation

#if canImport(UIKit)
    import UIKit
#endif

internal enum DeviceKind: String, Sendable {
    case tv, phone, tablet

    @MainActor static func current() -> DeviceKind? {
        #if canImport(UIKit)
            guard !ProcessInfo.processInfo.isiOSAppOnMac, !ProcessInfo.processInfo.isMacCatalystApp else { return nil }
            switch UIDevice.current.userInterfaceIdiom {
            case .tv: return .tv
            case .phone: return .phone
            case .pad: return .tablet
            default: return nil
            }
        #else
            return nil
        #endif
    }
}

private actor PairingHints {
    var grant: PairedGrant?
    func attach(_ grant: PairedGrant) { self.grant = grant }
    func receive(_ value: JSONObject) async { await grant?.acceptHint(value) }
}

internal struct PairingAttempt {
    let binding: BridgeBinding
    let channel: RelayV2Transport
    let local: Bool
    let credential: String
}

/// Inject discovery and socket dialing independently so pairing can be exercised over a real local
/// tunnel without changing the production rules for public origins and LAN subnets.
internal struct PairingServices: Sendable {
    var deviceKind: @MainActor @Sendable () -> DeviceKind? = DeviceKind.current
    var browse: @Sendable (TimeInterval) async -> [BonjourCandidate] = browseNearcord
    var descriptor: @Sendable (String, String) async throws -> (BridgeBinding, String) = DiscoveryHTTP.descriptor
    var redeem: @Sendable (URL, String, String, RelayAppCredentials?) async throws -> (BridgeBinding, String) = {
        try await DiscoveryHTTP.redeem(relay: $0, hash: $1, appId: $2, credentials: $3)
    }
    var open:
        @Sendable (PairingChannelFactory, BridgeBinding, Bool, String?, @escaping @Sendable (JSONObject) -> Void)
            async throws -> RelayV2Transport = {
                try await $0.open($1, bearer: nil, local: $2, pin: $3, onHint: $4)
            }
}

internal struct PairingFlow {
    let appId: String
    let projectName: String
    let access: AccessLevel
    let store: any PairingStore
    let factory: PairingChannelFactory
    private let previous: SavedBridge?
    private let hints = PairingHints()
    private let services: PairingServices

    init(
        appId: String, projectName: String, access: AccessLevel, credentials: RelayAppCredentials?,
        store: any PairingStore, services: PairingServices = PairingServices()
    ) async throws {
        try validatePairingAppId(appId)
        guard !projectName.isEmpty, projectName.unicodeScalars.count <= 64,
            projectName == projectName.trimmingCharacters(in: .whitespacesAndNewlines),
            !projectName.unicodeScalars.contains(where: {
                $0.properties.generalCategory == .control || $0 == "\u{2028}" || $0 == "\u{2029}"
            })
        else { throw NearcordError("invalid_project_name") }
        self.appId = appId
        self.projectName = projectName
        self.access = access
        self.store = store
        self.services = services
        previous = try await SavedBridge.load(appId: appId, store: store)
        let identity = try await PairingIdentity.get(appId: appId, store: store, create: true)
        factory = PairingChannelFactory(appId: appId, identity: identity, credentials: credentials)
    }

    private func channel(_ binding: BridgeBinding, local: Bool, pin: String? = nil) async throws -> RelayV2Transport {
        try await services.open(factory, binding, local, pin) { [hints] value in
            Task { await hints.receive(value) }
        }
    }

    func qr(_ qr: PairingInvitation) async throws -> PairingAttempt {
        let binding = try qr.binding.preservingPin(of: previous)
        if let lan = binding.lastLanEndpoint.flatMap(lanEndpoint), isLocalPeer(lan) {
            do {
                return PairingAttempt(
                    binding: binding, channel: try await channel(binding, local: true),
                    local: true, credential: qr.secret)
            } catch let error as NearcordError where error.code == "pairing_revoked" { throw error } catch {
                try Task.checkCancellation()
            }
        }
        return PairingAttempt(
            binding: binding, channel: try await channel(binding, local: false), local: false, credential: qr.secret)
    }

    func code(_ hash: String, relay: URL) async throws -> PairingAttempt {
        var tried = Set<String>()
        func discover(timeout: TimeInterval) async throws -> PairingAttempt? {
            for item in await services.browse(timeout) where tried.insert(item.endpoint).inserted {
                try Task.checkCancellation()
                var opened: RelayV2Transport?
                do {
                    let (descriptor, pin) = try await services.descriptor(item.endpoint, item.bridgeId)
                    let binding = try descriptor.preservingPin(of: previous)
                    let lan = try await channel(binding, local: true, pin: pin)
                    opened = lan
                    let reply = try await lan.request(
                        "/v1/pair-code/resolve", body: ["codeHash": .string(hash)],
                        options: RPCOptions(limit: 4096, timeout: 1.5))
                    guard let ticket = reply["pairTicket"]?.string, pairingKey(ticket) != nil else {
                        throw NearcordError("invalid_invitation")
                    }
                    return PairingAttempt(binding: binding, channel: lan, local: true, credential: ticket)
                } catch {
                    await opened?.close()
                    try Task.checkCancellation()
                }
            }
            return nil
        }
        if let result = try await discover(timeout: 0.6) { return result }
        try Task.checkCancellation()
        do {
            let (descriptor, ticket) = try await services.redeem(relay, hash, appId, factory.credentials)
            let binding = try descriptor.preservingPin(of: previous)
            return PairingAttempt(
                binding: binding, channel: try await channel(binding, local: false), local: false, credential: ticket)
        } catch let error as NearcordError where ["bridge_offline", "invalid_invitation"].contains(error.code) {
            if let result = try await discover(timeout: 2.5) { return result }
            throw error
        }
    }

    func finish(_ attempt: PairingAttempt, hash: String?, onSas: @Sendable (String) async -> Void) async throws
        -> NearcordSession
    {
        let chan = attempt.channel
        do {
            let sas = try await chan.connect()
            let verified = try await chan.verifiedIdentityPin()
            let pinned = try attempt.binding.preservingPin(of: previous).pinned(verified)
            var body: JSONObject = [
                "appId": .string(appId), "projectName": .string(projectName),
                "ownerKey": .string(pairingBase64(factory.identity.ownerKey)), "access": .string(access.rawValue),
                "deviceLabel": .string(Self.deviceLabel),
            ]
            let deviceKind = await services.deviceKind()
            body["deviceKind"] = deviceKind.map { .string($0.rawValue) }
            if let hash {
                body["mode"] = "code"
                body["codeHash"] = .string(hash)
                body["pairTicket"] = .string(attempt.credential)
            } else {
                body["secret"] = .string(attempt.credential)
            }
            if hash != nil || access != .chat { await onSas(sas) }
            try Task.checkCancellation()
            let reply = try await chan.request("/v1/pair", body: body, options: RPCOptions(limit: 4096, timeout: 70))
            guard let token = reply["token"]?.string, pairingKey(token) != nil else {
                throw NearcordError("invalid_response")
            }
            let grant = try SavedBridge(
                binding: pinned, grantId: UUID(), bearer: token,
                pin: nil, grantedAccess: nil
            ).updating(reply)
            guard let access = grant.grantedAccess.flatMap(AccessLevel.init(rawValue:)) else {
                throw NearcordError("invalid_response")
            }
            var encoded = try JSONEncoder().encode(grant)
            defer { encoded.resetBytes(in: encoded.startIndex..<encoded.endIndex) }
            let stored: Bool
            do {
                stored = try await store.saveBinding(
                    appId: appId, data: encoded, grantId: grant.grantId, expecting: previous?.grantId)
            } catch {
                // A failed save can still be durable. Release only an initial grant with a confirmed empty store.
                if previous == nil && reply["replacement"]?.bool != true {
                    do {
                        if try await store.load(appId: appId, kind: .binding) == nil {
                            try await chan.setBearer(token)
                            _ = try await chan.request(
                                "/v1/disconnect", body: ["uncommitted": .bool(true)],
                                options: RPCOptions(limit: 1024, timeout: 2))
                        }
                    } catch {
                        // Preserve the original storage error.
                    }
                }
                throw error
            }
            guard stored else { throw NearcordError("pairing_changed") }
            let paired = PairedGrant(grant, appId: appId, store: store)
            try await chan.setBearer(token)
            if reply["replacement"]?.bool == true {
                var confirm: JSONObject = [:]
                confirm["deviceKind"] = deviceKind.map { .string($0.rawValue) }
                do {
                    _ = try await chan.request(
                        "/v1/session", body: confirm, options: RPCOptions(limit: 4096, timeout: 5))
                } catch let error as NearcordError where error.code == "pairing_revoked" {
                    try await paired.forget()
                    throw error
                } catch {
                    // A lost confirmation can be repeated after restore. Keep the durable grant.
                    try Task.checkCancellation()
                }
            }
            await hints.attach(paired)
            let initial = AdaptiveRelayTransport.Route(
                local: attempt.local,
                endpoint: attempt.local ? (attempt.binding.lastLanEndpoint ?? "") : (attempt.binding.relayUrl ?? ""),
                channel: chan)
            let transport = AdaptiveRelayTransport(
                factory: factory, grant: paired, initial: initial, deviceKind: deviceKind)
            await transport.startMonitoring()
            return NearcordSession(
                transport: transport, deviceKind: deviceKind, grantedAccess: access,
                canOpenOnComputer: reply["capabilities"]?.object?["openOnComputer"]?.bool == true,
                onForget: { try await paired.forget() })
        } catch {
            await chan.close()
            throw error
        }
    }

    private static var deviceLabel: String {
        #if os(iOS)
            "iOS"
        #else
            "Mac"
        #endif
    }
}

extension NearcordSession {
    /// Accept a v4 QR or a nine-digit pairing code. Display SAS during code or elevated pairing.
    public static func pair(
        invitation: String, appId: String, projectName: String, access: AccessLevel = .chat,
        relayCredentials: RelayAppCredentials? = nil, store: any PairingStore = KeychainPairingStore.shared,
        onSas: @escaping @Sendable (String) async -> Void
    ) async throws -> NearcordSession {
        guard invitation.hasPrefix("nearcord://pair?") else {
            return try await pairCode(
                invitation, appId: appId, projectName: projectName, access: access,
                relayCredentials: relayCredentials, store: store, onSas: onSas)
        }
        let invite = try PairingInvitation(invitation)
        let flow = try await PairingFlow(
            appId: appId, projectName: projectName, access: access, credentials: relayCredentials, store: store)
        return try await flow.finish(flow.qr(invite), hash: nil, onSas: onSas)
    }

    public static func pairCode(
        _ code: String, appId: String, projectName: String, access: AccessLevel = .chat,
        relayUrl: String? = nil, relayCredentials: RelayAppCredentials? = nil,
        store: any PairingStore = KeychainPairingStore.shared,
        onSas: @escaping @Sendable (String) async -> Void
    ) async throws -> NearcordSession {
        let hash = try NearcordProto.pairCodeHash(pairDigits(code))
        guard
            let endpoint = relayEndpoint(
                relayUrl ?? relayCredentials?.trustedRelayUrl ?? "wss://relay.nearcord.com/v2/client")
        else {
            throw NearcordError("invalid_invitation")
        }
        let flow = try await PairingFlow(
            appId: appId, projectName: projectName, access: access, credentials: relayCredentials, store: store)
        return try await flow.finish(flow.code(hash, relay: endpoint), hash: hash, onSas: onSas)
    }

    /// Restore the local binding without starting network I/O.
    public static func restore(
        appId: String, relayCredentials: RelayAppCredentials? = nil,
        store: any PairingStore = KeychainPairingStore.shared
    ) async throws -> NearcordSession? {
        try validatePairingAppId(appId)
        guard let saved = try await SavedBridge.load(appId: appId, store: store) else { return nil }
        let identity = try await PairingIdentity.get(appId: appId, store: store, create: false)
        let grant = PairedGrant(saved, appId: appId, store: store)
        let factory = PairingChannelFactory(appId: appId, identity: identity, credentials: relayCredentials)
        let deviceKind = await DeviceKind.current()
        return NearcordSession(
            transport: AdaptiveRelayTransport(factory: factory, grant: grant, initial: nil, deviceKind: deviceKind),
            deviceKind: deviceKind,
            grantedAccess: saved.grantedAccess.flatMap(AccessLevel.init(rawValue:)),
            onForget: { try await grant.forget() })
    }

    /// Remove the saved binding even if it cannot be decoded, then try to notify Bridge.
    public static func forget(
        appId: String, relayCredentials: RelayAppCredentials? = nil,
        store: any PairingStore = KeychainPairingStore.shared
    ) async throws {
        try validatePairingAppId(appId)
        var session: NearcordSession?
        var loadError: (any Error)?
        do { session = try await restore(appId: appId, relayCredentials: relayCredentials, store: store) } catch {
            loadError = error
        }
        try await store.removeBinding(appId: appId, expecting: nil)
        if let session { try? await session.disconnect() }
        if let loadError, (loadError as? NearcordError)?.code != "corrupt_pairing" { throw loadError }
    }
}
