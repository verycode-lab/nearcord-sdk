import Foundation
import Network

internal struct AdaptiveRoutes: Sendable {
    var localPeer: @Sendable (URL) -> Bool = isLocalPeer
    var browse: @Sendable (TimeInterval) async -> [BonjourCandidate] = browseNearcord
    var open:
        @Sendable (
            PairingChannelFactory, BridgeBinding, String, Bool, String?, @escaping @Sendable (JSONObject) -> Void
        ) async throws -> RelayV2Transport = {
            try await $0.open($1, bearer: $2, local: $3, pin: $4, onHint: $5)
        }
}

internal actor AdaptiveRelayTransport: SessionTransport {
    struct Route: Sendable {
        let local: Bool
        let endpoint: String
        let channel: RelayV2Transport
    }
    private let factory: PairingChannelFactory
    private let grant: PairedGrant
    private let network: AdaptiveRoutes
    private let deviceKind: DeviceKind?
    private var sessionCheck: (@Sendable () async -> @Sendable (JSONObject) async -> Void)?
    private let monitor = NWPathMonitor()
    private var monitoring = false
    private var priorPath: NWPath?
    private var route: Route?
    private var selecting: (UUID, Task<Route, any Error>)?
    private var listening: Task<Void, Never>?
    private var recovery: Task<Void, Never>?
    private var recoveryDelay = 2
    private var leases = [ObjectIdentifier: Int]()
    private var retiring = [ObjectIdentifier: RelayV2Transport]()
    private var retryLAN = ContinuousClock.now
    private var closed = false
    private var ending: ConnectionState?
    private var state: ConnectionState = .reconnecting
    private var subscribers = [UUID: AsyncStream<ConnectionState>.Continuation]()

    init(
        factory: PairingChannelFactory, grant: PairedGrant, initial: Route?,
        network: AdaptiveRoutes = AdaptiveRoutes(), deviceKind: DeviceKind? = nil
    ) {
        self.factory = factory
        self.grant = grant
        self.network = network
        self.deviceKind = deviceKind
        route = initial
        if let initial { state = initial.local ? .connectedLAN : .connectedRelay }
    }

    func setSessionCheck(_ prepare: (@Sendable () async -> @Sendable (JSONObject) async -> Void)?) {
        sessionCheck = prepare
        if let route { configureSessionCheck(route.channel) }
    }

    private func prepareSessionUpdate() async -> (@Sendable (JSONObject) async -> Void)? {
        await sessionCheck?()
    }

    private func configureSessionCheck(_ channel: RelayV2Transport) {
        let kind = deviceKind
        Task { [weak self, grant] in
            await channel.setSessionCheck(deviceKind: kind) { [weak self, grant] in
                let revision = await grant.accessRevision
                let applyToSession = await self?.prepareSessionUpdate()
                return { reply in
                    try? await grant.applySession(reply, expectedRevision: revision)
                    await applyToSession?(reply)
                }
            }
        }
    }

    private func sessionBody(_ body: JSONObject = [:]) -> JSONObject {
        guard let deviceKind, body["deviceKind"] == nil else { return body }
        var next = body
        next["deviceKind"] = .string(deviceKind.rawValue)
        return next
    }

    func startMonitoring() {
        guard !monitoring, !closed else { return }
        monitoring = true
        monitor.pathUpdateHandler = { [weak self] path in Task { await self?.pathChanged(path) } }
        monitor.start(queue: DispatchQueue(label: "com.nearcord.sdk.path"))
        if let route { listen(route) }
    }

    private func pathChanged(_ path: NWPath) async {
        let previous = priorPath
        priorPath = path
        guard !closed, let previous, path != previous else { return }
        retryLAN = .now
        if path.status != .satisfied {
            publish(.reconnecting)
            return
        }
        let old = route
        do {
            let next = try await select(recheckLAN: true)
            if !next.local, old?.channel === next.channel { _ = try await next.channel.reconnect() }
        } catch { if !closed { publish(.bridgeOffline) } }
    }

    private func listen(_ selected: Route) {
        configureSessionCheck(selected.channel)
        listening?.cancel()
        listening = Task { [weak self, channel = selected.channel] in
            for await status in await channel.states() {
                if Task.isCancelled { break }
                await self?.heard(status, from: channel)
            }
        }
    }

    private func heard(_ next: ConnectionState, from channel: RelayV2Transport) async {
        guard !closed, route?.channel === channel else { return }
        if next == .pairingRevoked { await revoke() } else { publish(next) }
    }

    func pairingProof() async -> PairingProof? {
        guard !closed, let current = route?.channel else { return nil }
        let proof = await current.pairingProof()
        return !closed && current === route?.channel ? proof : nil
    }

    private func retryOffline() {
        guard !closed, recovery == nil else { return }
        let delay = recoveryDelay
        recoveryDelay = min(delay * 2, 60)
        recovery = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            await self?.recover()
        }
    }

    private func recover() async {
        recovery = nil
        guard !closed, state == .bridgeOffline else { return }
        retryLAN = .now
        // Resume a saved pairing, never the caller's possibly committed operation.
        do {
            _ = try await request("/v1/session", body: sessionBody(), options: RPCOptions(limit: 4096, timeout: 5))
            recoveryDelay = 2
        } catch {
            if !closed, state == .bridgeOffline { retryOffline() }
        }
    }

    private func publish(_ next: ConnectionState) {
        if next == .bridgeOffline { retryOffline() }
        guard state != next else { return }
        state = next
        for sink in subscribers.values { sink.yield(next) }
    }

    func states() -> AsyncStream<ConnectionState> {
        startMonitoring()
        let id = UUID()
        let (stream, sink) = AsyncStream<ConnectionState>.makeStream(bufferingPolicy: .bufferingNewest(1))
        sink.yield(state)
        if closed, state == ending {
            sink.finish()
        } else {
            subscribers[id] = sink
            sink.onTermination = { [weak self] _ in Task { await self?.removeObserver(id) } }
        }
        return stream
    }

    private func removeObserver(_ id: UUID) { subscribers.removeValue(forKey: id) }

    private func select(recheckLAN: Bool = false) async throws -> Route {
        guard !closed else { throw closedError() }
        let record = await grant.value
        guard !closed else { throw closedError() }
        let binding = record.binding
        let probeLAN = ContinuousClock.now >= retryLAN
        let local = probeLAN && binding.lastLanEndpoint.flatMap(lanEndpoint).map(network.localPeer) == true
        let target = local ? binding.lastLanEndpoint : binding.relayUrl
        if let route, route.local == local, route.endpoint == target, !recheckLAN, state != .bridgeOffline {
            return route
        }
        if let selecting { return try await awaitSelection(selecting) }

        let pending = (
            UUID(),
            Task { [factory, grant, route, network] () throws -> Route in
                let hint: @Sendable (JSONObject) -> Void = { value in Task { await grant.acceptHint(value) } }
                if local, let lan = binding.lastLanEndpoint {
                    // A renewed certificate must still prove the previously pinned PQ identity.
                    let pins: [String?] = record.pin.map { [$0, nil] } ?? [nil]
                    for pin in pins {
                        do {
                            let channel = try await network.open(factory, binding, record.bearer, true, pin, hint)
                            return Route(local: true, endpoint: lan, channel: channel)
                        } catch let error as NearcordError where error.code == "pairing_revoked" { throw error } catch {
                            try Task.checkCancellation()
                        }
                    }
                }
                if probeLAN {
                    // A Bonjour answer proposes an address only. The saved verification
                    // key remains authoritative and only a verified session can persist it.
                    let candidates = await network.browse(0.8).filter {
                        $0.bridgeId == binding.bridgeId && $0.endpoint != binding.lastLanEndpoint
                            && lanEndpoint($0.endpoint).map(network.localPeer) == true
                    }
                    for item in candidates.prefix(2) {
                        try Task.checkCancellation()
                        do {
                            let moved = try BridgeBinding(
                                bridgeId: binding.bridgeId, bridgePublicKey: binding.bridgePublicKey,
                                relayUrl: binding.relayUrl, lastLanEndpoint: item.endpoint,
                                identityPin: binding.identityPin)
                            let channel = try await network.open(factory, moved, record.bearer, true, nil, hint)
                            return Route(local: true, endpoint: item.endpoint, channel: channel)
                        } catch let error as NearcordError where error.code == "pairing_revoked" { throw error } catch {
                            try Task.checkCancellation()
                        }
                    }
                    try Task.checkCancellation()
                }
                guard let wan = binding.relayUrl else { throw NearcordError("bridge_offline") }
                if let route, !route.local, route.endpoint == wan { return route }
                let channel = try await network.open(factory, binding, record.bearer, false, nil, hint)
                return Route(local: false, endpoint: wan, channel: channel)
            }
        )
        selecting = pending
        return try await awaitSelection(pending)
    }

    private func awaitSelection(_ pending: (UUID, Task<Route, any Error>)) async throws -> Route {
        let next: Route
        do { next = try await pending.1.value } catch {
            if selecting?.0 == pending.0 { selecting = nil }
            throw error
        }
        guard !closed else {
            await next.channel.close()
            throw closedError()
        }
        if selecting?.0 == pending.0 {
            selecting = nil
            let previous = route
            route = next
            if !next.local { retryLAN = .now + .seconds(30) }
            if previous?.channel !== next.channel {
                listen(next)
                if let previous { await retire(previous.channel) }
            }
        }
        return route ?? next
    }

    private func retire(_ channel: RelayV2Transport) async {
        let id = ObjectIdentifier(channel)
        if leases[id] != nil { retiring[id] = channel } else { await channel.close() }
    }

    private func release(_ channel: RelayV2Transport) async {
        let id = ObjectIdentifier(channel)
        guard let count = leases[id] else { return }
        if count == 1 {
            leases.removeValue(forKey: id)
            if let old = retiring.removeValue(forKey: id) { await old.close() }
        } else {
            leases[id] = count - 1
        }
    }

    func request(_ path: String, body: JSONObject, options: RPCOptions) async throws -> JSONObject {
        startMonitoring()
        let selected: Route
        do { selected = try await select() } catch {
            if let e = error as? NearcordError, e.code == "pairing_revoked" {
                await revoke()
            } else if !closed {
                publish(.bridgeOffline)
            }
            throw error
        }
        try Task.checkCancellation()
        guard !closed else { throw closedError() }
        let id = ObjectIdentifier(selected.channel)
        leases[id, default: 0] += 1
        do {
            let wireBody = path == "/v1/session" ? sessionBody(body) : body
            let applySession = path == "/v1/session" ? await sessionCheck?() : nil
            let revision = await grant.accessRevision
            let reply = try await selected.channel.request(path, body: wireBody, options: options)
            if path == "/v1/session" {
                try await grant.applySession(reply, expectedRevision: revision)
                await applySession?(reply)
            }
            if path == "/v1/session/access", let raw = reply["access"]?.string, raw == body["access"]?.string,
                let access = AccessLevel(rawValue: raw)
            {
                try await grant.applyAccess(access)
            }
            await release(selected.channel)
            return reply
        } catch {
            await release(selected.channel)
            if let e = error as? NearcordError {
                if e.code == "pairing_revoked" {
                    await revoke()
                } else if selected.local, e.httpStatus == nil, route?.channel === selected.channel {
                    retryLAN = .now + .seconds(30)
                }
            }
            throw error
        }
    }

    private func closedError() -> NearcordError {
        ending == .pairingRevoked ? NearcordError("pairing_revoked") : NearcordError("disconnected")
    }

    private func revoke() async {
        await terminate(.pairingRevoked)
    }

    func close() async { await terminate(.disconnected) }

    private func terminate(_ terminal: ConnectionState) async {
        guard !closed else { return }
        closed = true
        ending = terminal
        monitor.cancel()
        recovery?.cancel()
        listening?.cancel()
        selecting?.1.cancel()
        sessionCheck = nil
        let channels = Array(retiring.values) + [route?.channel].compactMap { $0 }
        retiring.removeAll()
        route = nil
        if terminal == .pairingRevoked { try? await grant.forget() }
        publish(terminal)
        for sink in subscribers.values { sink.finish() }
        subscribers.removeAll()
        for channel in channels { await channel.close() }
    }

    deinit {
        monitor.cancel()
        recovery?.cancel()
        listening?.cancel()
        selecting?.1.cancel()
        let channels = Array(retiring.values) + [route?.channel].compactMap { $0 }
        Task { for channel in channels { await channel.close() } }
    }
}
