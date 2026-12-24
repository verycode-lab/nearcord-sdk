import Foundation

internal struct PairingChannelFactory: Sendable {
    let appId: String
    let identity: PairingIdentity
    let credentials: RelayAppCredentials?

    func open(
        _ binding: BridgeBinding, bearer: String?, local: Bool, pin: String? = nil,
        onHint: @escaping @Sendable (JSONObject) -> Void = { _ in }
    ) async throws -> RelayV2Transport {
        let endpoint: URL
        let session: URLSession?
        if local {
            guard let raw = binding.lastLanEndpoint, let lan = lanEndpoint(raw), let host = lan.host,
                isLocalPeer(lan)
            else { throw NearcordError("bridge_offline") }
            let fingerprint: String
            if let pin {
                fingerprint = pin
            } else {
                (_, fingerprint) = try await DiscoveryHTTP.descriptor(endpoint: raw, expectedId: binding.bridgeId)
            }
            endpoint = lan
            session = DiscoveryTLS(
                .local(host: host.trimmingCharacters(in: CharacterSet(charactersIn: "[]")), pin: fingerprint)
            ).makeSession()
        } else {
            guard let raw = binding.relayUrl, let wan = relayEndpoint(raw) else {
                throw NearcordError("bridge_offline")
            }
            endpoint = wan
            session = nil
        }
        let channel = try RelayV2Transport(
            endpoint: endpoint, appId: appId, bridgeId: binding.bridgeId,
            bridgePublicKey: binding.bridgePublicKey, deviceSecret: identity.secretKey,
            devicePublicKey: identity.publicKey,
            grant: bearer, authorization: local ? nil : credentials?.authorization(for: endpoint), lan: local,
            session: session, identityPin: binding.identityPin, onRouteHint: onHint)
        do {
            if local {
                try await withThrowingTaskGroup(of: Void.self) { group in
                    group.addTask { _ = try await channel.connect() }
                    group.addTask {
                        try await Task.sleep(for: .seconds(2))
                        throw NearcordError("bridge_offline")
                    }
                    defer { group.cancelAll() }
                    _ = try await group.next()
                }
            } else {
                _ = try await channel.connect()
            }
            try Task.checkCancellation()
            return channel
        } catch {
            await channel.close()
            session?.invalidateAndCancel()
            throw error
        }
    }
}

internal actor PairedGrant {
    private(set) var value: SavedBridge
    private(set) var accessRevision = 0
    private var revision = 0
    private var writing: Task<Void, any Error>?
    let appId: String
    let store: any PairingStore

    init(_ value: SavedBridge, appId: String, store: any PairingStore) {
        self.value = value
        self.appId = appId
        self.store = store
    }

    func applySession(_ reply: JSONObject, expectedRevision: Int) async throws {
        guard reply["paired"]?.bool == true else { return }
        var next = try value.updating(reply)
        if expectedRevision != accessRevision { next.grantedAccess = value.grantedAccess }
        try await replace(next)
    }

    func applyAccess(_ access: AccessLevel) async throws {
        accessRevision += 1
        var next = value
        next.grantedAccess = access.rawValue
        try await replace(next)
    }

    func acceptHint(_ hint: JSONObject) async {
        let old = value
        let lan = hint["lastLanEndpoint"]?.string ?? old.binding.lastLanEndpoint
        let relay = hint["relayUrl"]?.string ?? old.binding.relayUrl
        guard
            let binding = try? BridgeBinding(
                bridgeId: old.binding.bridgeId, bridgePublicKey: old.binding.bridgePublicKey,
                relayUrl: relay, lastLanEndpoint: lan, identityPin: old.binding.identityPin)
        else { return }
        var next = old
        next.binding = binding
        if lan != old.binding.lastLanEndpoint { next.pin = nil }
        try? await replace(next)
    }

    private func replace(_ next: SavedBridge) async throws {
        guard value.binding.identityPin == nil || value.binding.identityPin == next.binding.identityPin else {
            throw NearcordError("handshake_failed")
        }
        guard next.binding != value.binding || next.pin != value.pin || next.grantedAccess != value.grantedAccess else {
            return
        }
        let previous = value
        let priorWrite = writing
        revision += 1
        let current = revision
        let task = Task { [appId, store] in
            _ = try? await priorWrite?.value
            var data = try JSONEncoder().encode(next)
            defer { data.resetBytes(in: data.startIndex..<data.endIndex) }
            guard
                try await store.saveBinding(
                    appId: appId, data: data, grantId: next.grantId, expecting: previous.grantId)
            else {
                throw NearcordError("pairing_revoked")
            }
        }
        writing = task
        value = next
        defer { if current == revision { writing = nil } }
        do { try await task.value } catch {
            if current == revision { value = previous }
            throw error
        }
    }

    func forget() async throws {
        try await store.removeBinding(appId: appId, expecting: value.grantId)
    }
}
