import CryptoKit
import Foundation

/// One Bridge channel. Only ciphertext and its sequence number survive replacement of the socket.
actor RelayV2Transport: SessionTransport {
    private static let window = 1_048_576
    private let endpoint: URL
    private let headers: [String: String]
    private let peer: Data
    private var expectedPin: Data?
    private let lan: Bool
    private let session: URLSession
    private let onRouteHint: @Sendable (JSONObject) -> Void
    private var deviceKind: DeviceKind?
    private var sessionCheck: (@Sendable () async -> @Sendable (JSONObject) async -> Void)?
    private var secret: Data
    private var bearer: String?
    private var crypto: PqClientSession?
    private var sid: String?
    private var resumeToken: String?
    private var sasSession: String?
    private var socket: URLSessionWebSocketTask?
    // A clean WebSocket close instructs Relay to destroy the session. During migration
    // retain the previous socket until its replacement has claimed the resume token.
    private var superseded: URLSessionWebSocketTask?
    private var revocation: NearcordError?
    private var receiver: Task<Void, Never>?
    private var heartbeat: Task<Void, Never>?
    private var dialTask: Task<Void, Never>?
    private var handshakeTimer: Task<Void, Never>?
    private var grantCheck: Task<Void, Never>?
    private var checkAgain = false
    private var connectedOnce = false
    private var retrySince: ContinuousClock.Instant?
    private var retryDelay = 100
    private var closed = false
    private var online = false
    private var writeInProgress = false
    private var highest: UInt64 = 0
    private var highestDispatched: UInt64 = 0
    private var received: UInt64 = 0
    private var cursor: UInt64 = 0
    private var ackSent: UInt64 = 0
    private var retained: [UInt64: Data] = [:]
    private var retainedBytes = 0
    private var calls: [UInt32: MuxCall] = [:]
    private var nextId: UInt32 = 1
    private var lastCall: UInt32 = 0
    private var observers: [UUID: AsyncStream<ConnectionState>.Continuation] = [:]
    private var state: ConnectionState = .reconnecting
    private var waiters: [UUID: CheckedContinuation<Void, any Error>] = [:]

    init(
        endpoint: URL, appId: String, bundleId: String? = nil, bridgeId: String, bridgePublicKey: Data,
        deviceSecret: Data, devicePublicKey: Data, grant: String?, authorization: String?, lan: Bool = false,
        session: URLSession? = nil, allowLoopbackTests: Bool = false, identityPin: Data? = nil,
        onRouteHint: @escaping @Sendable (JSONObject) -> Void = { _ in },
        deviceKind: DeviceKind? = nil
    ) throws {
        let bundle = bundleId ?? Bundle.main.bundleIdentifier ?? appId
        guard
            [appId, bundle].allSatisfy({
                $0.range(of: #"^[A-Za-z0-9._-]{3,128}\z"#, options: .regularExpression) != nil
            }),
            deviceSecret.count == 64, devicePublicKey.count == 32,
            grant == nil || identityPin?.count == 32,
            try NearcordProto.bridgeID(publicKey: bridgePublicKey) == bridgeId,
            endpoint.user == nil, endpoint.password == nil, endpoint.fragment == nil, endpoint.query == nil,
            endpoint.path == "/v2/client", endpoint.host != nil,
            endpoint.scheme == "wss"
                || (allowLoopbackTests && endpoint.scheme == "ws" && endpoint.host == "127.0.0.1"
                    && authorization == nil),
            !lan || authorization == nil,
            grant.map(Self.validToken) ?? true
        else { throw NearcordError("invalid_configuration") }
        var headers = [
            "X-Nearcord-App": appId, "X-Nearcord-Bundle": bundle,
            "X-Nearcord-Target": bridgeId,
            "X-Nearcord-Device": try NearcordProto.deviceMAUHash(appID: appId, publicKey: devicePublicKey),
        ]
        if let authorization {
            guard authorization.hasPrefix("Bearer "),
                authorization.dropFirst(7).utf8.allSatisfy({ (33...126).contains($0) }),
                (8...519).contains(authorization.utf8.count)
            else {
                throw NearcordError("invalid_configuration")
            }
            headers["Authorization"] = authorization
        }
        self.headers = headers
        self.endpoint = endpoint
        self.secret = deviceSecret
        self.peer = bridgePublicKey
        self.expectedPin = identityPin
        self.bearer = grant
        self.lan = lan
        self.onRouteHint = onRouteHint
        self.deviceKind = deviceKind
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        self.session = session ?? URLSession(configuration: config, delegate: RelaySocketDelegate(), delegateQueue: nil)
    }

    private static func validToken(_ token: String) -> Bool {
        token.utf8.count == 43
            && token.utf8.allSatisfy {
                (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95
            }
    }

    func setBearer(_ value: String) throws {
        guard !closed, expectedPin != nil, Self.validToken(value) else { throw NearcordError("invalid_grant") }
        bearer = value
    }

    func states() -> AsyncStream<ConnectionState> {
        let id = UUID()
        let (stream, continuation) = AsyncStream<ConnectionState>.makeStream(bufferingPolicy: .bufferingNewest(1))
        continuation.yield(state)
        if closed {
            continuation.finish()
        } else {
            observers[id] = continuation
            continuation.onTermination = { [weak self] _ in Task { await self?.removeObserver(id) } }
        }
        return stream
    }

    private func removeObserver(_ id: UUID) { observers.removeValue(forKey: id) }

    private func publish(_ value: ConnectionState) {
        guard state != value else { return }
        state = value
        for observer in observers.values { observer.yield(value) }
    }

    func connect() async throws -> String {
        try await ensureOnline(timeout: 12)
        guard let crypto else { throw NearcordError("session_expired") }
        sasSession = sid
        return try crypto.sasCode()
    }

    func pairingProof() -> PairingProof? {
        guard online, let crypto, let sas = try? crypto.sasCode(),
            let transcript = try? crypto.transcript()
        else { return nil }
        return PairingProof(sasCode: sas, transcript: transcript)
    }

    func verifiedIdentityPin() throws -> Data {
        guard let crypto else { throw NearcordError("session_expired") }
        return try crypto.peerIdentityPin()
    }

    func sessionTranscript() throws -> Data {
        guard let crypto else { throw NearcordError("session_expired") }
        return try crypto.transcript()
    }

    func reconnect() async throws -> String {
        if let socket { lost(socket, NearcordError("bridge_offline")) }
        return try await connect()
    }

    private func ensureOnline(timeout: TimeInterval) async throws {
        try Task.checkCancellation()
        if let revocation { throw revocation }
        guard !closed else { throw NearcordError("disconnected") }
        if online { return }
        let id = UUID()
        let timer = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(timeout)) } catch { return }
            await self?.finishWait(id, NearcordError("bridge_offline"))
        }
        defer { timer.cancel() }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (waiter: CheckedContinuation<Void, any Error>) in
                waiters[id] = waiter
                if socket == nil, dialTask == nil { scheduleDial() }
            }
        } onCancel: { [weak self] in
            Task { await self?.finishWait(id, CancellationError()) }
        }
        try Task.checkCancellation()
    }

    private func finishWait(_ id: UUID, _ error: any Error) {
        waiters.removeValue(forKey: id)?.resume(throwing: error)
    }

    private func wakeWaiters(_ error: (any Error)? = nil) {
        let pending = waiters.values
        waiters.removeAll()
        for waiter in pending {
            if let error { waiter.resume(throwing: error) } else { waiter.resume() }
        }
    }

    private func scheduleDial(after milliseconds: Int = 0) {
        publish(.reconnecting)
        dialTask = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(milliseconds)) } catch { return }
            await self?.dial()
        }
    }

    private func dial() async {
        guard !closed else { return }
        var request = URLRequest(url: endpoint)
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        if !lan, let sid, let resumeToken {
            request.setValue(sid, forHTTPHeaderField: "X-Nearcord-Session")
            request.setValue(resumeToken, forHTTPHeaderField: "X-Nearcord-Resume-Token")
            request.setValue(String(received), forHTTPHeaderField: "X-Nearcord-Last-Seq")
        }
        let ws = session.webSocketTask(with: request)
        ws.maximumMessageSize = 262_128
        socket = ws
        ws.resume()
        handshakeTimer = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(8)) } catch { return }
            await self?.lost(ws, NearcordError("bridge_offline"))
        }
        do {
            try await handshake(ws)
            guard socket === ws else { return }
            handshakeTimer?.cancel()
            handshakeTimer = nil
            dialTask = nil
            superseded?.cancel(with: .goingAway, reason: nil)
            superseded = nil
            online = true
            retrySince = nil
            retryDelay = 100
            publish(lan ? .connectedLAN : .connectedRelay)
            wakeWaiters()
            if connectedOnce { verifyReconnectedGrant() }
            connectedOnce = true
            receiver = Task { [weak self] in
                do {
                    while !Task.isCancelled {
                        let message = try await ws.receive()
                        guard let self else { return }
                        try await self.receive(message, on: ws)
                    }
                } catch { await self?.lost(ws, relaySocketError(error, socket: ws)) }
            }
            heartbeat = Task { [weak self] in
                while !Task.isCancelled {
                    do { try await Task.sleep(for: .seconds(20)) } catch { return }
                    let alarm = Task { [weak self] in
                        do { try await Task.sleep(for: .seconds(10)) } catch { return }
                        await self?.lost(ws, NearcordError("bridge_offline"))
                    }
                    do {
                        try await withCheckedThrowingContinuation { (reply: CheckedContinuation<Void, any Error>) in
                            ws.sendPing { error in
                                if let error { reply.resume(throwing: error) } else { reply.resume() }
                            }
                        }
                    } catch { await self?.lost(ws, relaySocketError(error, socket: ws)) }
                    alarm.cancel()
                }
            }
            drive()
        } catch { lost(ws, relaySocketError(error, socket: ws)) }
    }

    private func handshake(_ ws: URLSessionWebSocketTask) async throws {
        let ready = try relayControl(try await ws.receive())
        guard socket === ws, ready["type"]?.string == "session_ready",
            let id = ready["sessionId"]?.string, UUID(uuidString: id)?.uuidString.lowercased() == id,
            let token = ready["resumeToken"]?.string, Self.validToken(token),
            case .integer(let a) = ready["lastClientSeq"], case .integer(let b) = ready["lastBridgeSeq"],
            let accepted = UInt64(exactly: a), let lastBridge = UInt64(exactly: b)
        else { throw relayProtocolError() }
        if let sid {
            guard ready["resumed"]?.bool == true, id == sid, token == resumeToken, accepted <= highestDispatched,
                accepted == highest || retained[accepted + 1] != nil, lastBridge >= received
            else { throw relayProtocolError() }
            cursor = accepted
            ackSent = 0
            return
        }
        guard ready["resumed"]?.bool == false, accepted == 0, lastBridge == 0 else { throw relayProtocolError() }
        let initial = try PqClientSession.clientInit(secretKey: secret)
        var installed = false
        defer { if !installed { initial.session.close() } }
        try await ws.send(.data(try NearcordProto.encodeClientFrame(flags: 0, seq: 0, payload: initial.hello)))
        let message = try await ws.receive()
        guard case .data(let data) = message else {
            _ = try relayControl(message)
            throw relayProtocolError()
        }
        let frame = try NearcordProto.decodeClientFrame(data)
        guard frame.flags == 0, frame.seq == 0 else { throw relayProtocolError() }
        let finish: Data
        do {
            finish = try initial.session.clientFinish(serverHello: frame.payload, expectedBridgePublicKey: peer)
        } catch { throw NearcordError("handshake_failed") }
        let pin = try initial.session.peerIdentityPin()
        if let expectedPin {
            guard expectedPin == pin else { throw NearcordError("handshake_failed") }
        } else if bearer != nil {
            throw NearcordError("handshake_failed")
        }
        try Task.checkCancellation()
        guard socket === ws, !closed else { throw NearcordError("disconnected") }
        expectedPin = pin
        try await ws.send(.data(try NearcordProto.encodeClientFrame(flags: 0, seq: 0, payload: finish)))
        guard socket === ws else { throw NearcordError("disconnected") }
        crypto = initial.session
        installed = true
        sid = id
        resumeToken = token
    }

    func request(_ path: String, body: JSONObject, options: RPCOptions) async throws -> JSONObject {
        guard options.timeout.isFinite, options.timeout > 0, options.timeout <= 1_800 else {
            throw NearcordError("invalid_timeout")
        }
        let deadline = ContinuousClock.now.advanced(by: .seconds(options.timeout))
        try await ensureOnline(timeout: options.timeout)
        guard online else { throw NearcordError("bridge_offline") }
        if let display = options.onSas {
            guard let channel = crypto else { throw NearcordError("session_expired") }
            await display(try channel.sasCode())
            try Task.checkCancellation()
            guard online, channel === crypto else { throw NearcordError("session_expired") }
        }
        if path == "/v1/pair", sid != sasSession,
            body["mode"]?.string == "code" || (body["access"]?.string ?? "chat") != "chat"
        {
            throw NearcordError("session_expired")
        }
        guard calls.count < 16, nextId < .max else { throw NearcordError("busy") }
        let id = nextId
        let call = try MuxCall(id: id, path: path, body: body, bearer: bearer, options: options)
        nextId += 1
        call.deadline = deadline
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                call.completion = continuation
                calls[id] = call
                armTimer(for: call)
                drive()
            }
        } onCancel: { [weak self] in
            Task { await self?.cancel(id, error: CancellationError()) }
        }
    }

    private func armTimer(for call: MuxCall) {
        let id = call.id
        let deadline = call.deadline
        call.timeout?.cancel()
        call.timeout = Task { [weak self] in
            do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
            await self?.timeout(id)
        }
    }

    private func timeout(_ id: UInt32) {
        guard let call = calls[id] else { return }
        if call.deadline > .now { armTimer(for: call) } else { cancel(id, error: NearcordError("request_timeout")) }
    }

    private func cancel(_ id: UInt32, error: any Error) {
        guard let call = calls.removeValue(forKey: id) else { return }
        call.timeout?.cancel()
        call.completion?.resume(throwing: error)
        guard call.dispatched, crypto != nil else { return }
        do {
            try retainFrame(NearcordProto.encodeMuxFrame(type: 0x12, requestID: id, meta: 0, body: Data()))
            drive()
        } catch { if let socket { lost(socket, relayProtocolError()) } }
    }

    private func retainFrame(_ plain: Data) throws {
        guard let crypto, highest < .max else { throw relayProtocolError() }
        let seq = highest + 1
        let encrypted = try crypto.seal(flags: 1, seq: seq, payload: plain)
        let wire = try NearcordProto.encodeClientFrame(flags: 1, seq: seq, payload: encrypted)
        guard retainedBytes + wire.count <= Self.window else { throw relayProtocolError() }
        retained[seq] = wire
        highest = seq
        retainedBytes += wire.count
    }

    private func nextWrite() throws -> Data? {
        if received > ackSent {
            ackSent = received
            return try NearcordProto.encodeClientFrame(flags: 4, seq: received, payload: Data())
        }
        guard online else { return nil }
        if cursor < highest {
            guard let wire = retained[cursor + 1] else { throw relayProtocolError() }
            cursor += 1
            highestDispatched = max(highestDispatched, cursor)
            return wire
        }
        // Each live request reserves room for one REQ_CANCEL even at a full window.
        let eligible = calls.values.filter {
            $0.hasMore && retained.count < 240 && retainedBytes + $0.nextWireSize + 16 * 41 <= Self.window
        }.map(\.id).sorted()
        guard let id = eligible.first(where: { $0 > lastCall }) ?? eligible.first, let call = calls[id] else {
            return nil
        }
        let first = !call.dispatched
        try retainFrame(call.nextFrame())
        cursor = highest
        highestDispatched = highest
        lastCall = id
        if first { call.options.onDispatched?() }
        return retained[cursor]
    }

    private func drive() {
        guard !writeInProgress, let ws = socket, crypto != nil, dialTask == nil else { return }
        do {
            guard let bytes = try nextWrite() else { return }
            writeInProgress = true
            Task { [weak self] in
                do {
                    try await ws.send(.data(bytes))
                    await self?.writeDone(ws)
                } catch { await self?.lost(ws, relaySocketError(error, socket: ws)) }
            }
        } catch { lost(ws, relayProtocolError()) }
    }

    private func writeDone(_ ws: URLSessionWebSocketTask) {
        guard socket === ws else { return }
        writeInProgress = false
        drive()
    }

    private func receive(_ message: URLSessionWebSocketTask.Message, on ws: URLSessionWebSocketTask) async throws {
        guard socket === ws, let crypto else { throw CancellationError() }
        guard case .data(let data) = message else {
            switch try relayControl(message)["type"]?.string {
            case "bridge_disconnected":
                online = false
                publish(.reconnecting)
            case "bridge_reconnected":
                online = true
                ackSent = 0
                publish(lan ? .connectedLAN : .connectedRelay)
                wakeWaiters()
                verifyReconnectedGrant()
                drive()
            default: throw relayProtocolError()
            }
            return
        }
        let frame: (flags: UInt8, seq: UInt64, payload: Data)
        do { frame = try NearcordProto.decodeClientFrame(data) } catch { throw relayProtocolError() }
        if frame.flags == 4 {
            guard frame.seq <= highestDispatched else { throw relayProtocolError() }
            cursor = max(cursor, frame.seq)
            for seq in retained.keys.filter({ $0 <= frame.seq }) {
                retainedBytes -= retained.removeValue(forKey: seq)!.count
            }
        } else {
            guard frame.flags == 1 || frame.flags == 2 else { throw relayProtocolError() }
            let plain: Data?
            do { plain = try crypto.open(flags: frame.flags, seq: frame.seq, payload: frame.payload) } catch {
                throw relayProtocolError()
            }
            guard frame.flags == 1 else { return }
            guard let plain else {
                if received > 0 {
                    try await ws.send(
                        .data(try NearcordProto.encodeClientFrame(flags: 4, seq: received, payload: Data())))
                }
                return
            }
            guard received < .max, frame.seq == received + 1 else { throw relayProtocolError() }
            let mux: (type: UInt8, requestID: UInt32, meta: UInt16, body: Data)
            do { mux = try NearcordProto.decodeMuxFrame(plain) } catch { throw relayProtocolError() }
            received = frame.seq
            ackSent = received
            if mux.type == 0x31 {
                if let bearer, SHA256.hash(data: Data(bearer.utf8)) == mux.body {
                    lost(ws, NearcordError("pairing_revoked"))
                    return
                }
            } else if mux.type == 0x30 {
                onRouteHint(try muxObject(mux.body))
            } else if let call = calls[mux.requestID] {
                do {
                    if let response = try call.accept(type: mux.type, meta: mux.meta, bytes: mux.body) {
                        calls.removeValue(forKey: call.id)
                        call.timeout?.cancel()
                        call.completion?.resume(returning: response)
                    }
                } catch {
                    if let e = error as? NearcordError, e.httpStatus != nil {
                        calls.removeValue(forKey: call.id)
                        call.timeout?.cancel()
                        call.completion?.resume(throwing: error)
                        if e.code == "pairing_revoked", call.authenticated {
                            lost(ws, e)
                            return
                        }
                    } else {
                        cancel(call.id, error: error)
                    }
                }
            }
            // Await ACK before reading another DATA message, bounding credit even with a slow socket.
            try await ws.send(.data(try NearcordProto.encodeClientFrame(flags: 4, seq: frame.seq, payload: Data())))
        }
        drive()
    }

    func setSessionCheck(_ prepare: (@Sendable () async -> @Sendable (JSONObject) async -> Void)?) {
        sessionCheck = prepare
    }

    func setSessionCheck(
        deviceKind: DeviceKind?, _ prepare: (@Sendable () async -> @Sendable (JSONObject) async -> Void)?
    ) {
        self.deviceKind = deviceKind
        sessionCheck = prepare
    }

    private func verifyReconnectedGrant() {
        guard bearer != nil, online, !closed else { return }
        if grantCheck != nil {
            checkAgain = true
            return
        }
        let body: JSONObject = deviceKind.map { ["deviceKind": .string($0.rawValue)] } ?? [:]
        let prepare = sessionCheck
        grantCheck = Task { [weak self] in
            guard let self else { return }
            let apply = await prepare?()
            if let reply = try? await self.request(
                "/v1/session", body: body, options: RPCOptions(limit: 4096, timeout: 5))
            {
                await apply?(reply)
            }
            await self.verified()
        }
    }

    private func verified() {
        grantCheck = nil
        if checkAgain {
            checkAgain = false
            verifyReconnectedGrant()
        }
    }

    private func lost(_ ws: URLSessionWebSocketTask, _ cause: NearcordError) {
        guard socket === ws else { return }
        let established = dialTask == nil && crypto != nil
        let error =
            lan && !established && cause.code == "bridge_offline" && cause.wsCode == 4403
            ? NearcordError("handshake_failed", wsCode: cause.wsCode) : cause
        if error.code == "pairing_revoked" { revocation = error }
        // Only Relay retains a replay window. Report LAN loss to the route
        // selector without resending the operation or handing off its token.
        let canResume = !lan && !closed && sid != nil
        stopSocket(preserving: canResume && established && error.code == "bridge_offline" && error.wsCode == nil)
        if canResume, error.code == "session_expired" {
            failCalls(error)
            resetCrypto()
            scheduleDial()
            return
        }
        if canResume, error.code == "bridge_offline", error.wsCode == nil {
            if retrySince == nil { retrySince = .now }
            if retrySince!.duration(to: .now) < .seconds(55) {
                scheduleDial(after: retryDelay)
                retryDelay = min(2000, retryDelay * 2)
                return
            }
        }
        wakeWaiters(error)
        failCalls(error)
        resetCrypto()
        if !closed { publish(revocation == nil ? .bridgeOffline : .pairingRevoked) }
    }

    private func stopSocket(preserving: Bool = false) {
        let old = socket
        socket = nil
        if preserving { superseded = old } else { old?.cancel(with: .goingAway, reason: nil) }
        handshakeTimer?.cancel()
        handshakeTimer = nil
        dialTask?.cancel()
        dialTask = nil
        heartbeat?.cancel()
        heartbeat = nil
        // An outstanding receive on the old socket exits on replacement or explicit close.
        if !preserving { receiver?.cancel() }
        receiver = nil
        writeInProgress = false
        online = false
    }

    private func failCalls(_ error: any Error) {
        for call in calls.values {
            call.timeout?.cancel()
            call.completion?.resume(throwing: error)
        }
        calls.removeAll()
    }

    private func resetCrypto() {
        superseded?.cancel(with: .goingAway, reason: nil)
        superseded = nil
        crypto?.close()
        crypto = nil
        sid = nil
        sasSession = nil
        resumeToken = nil
        retained.removeAll()
        retainedBytes = 0
        received = 0
        highest = 0
        highestDispatched = 0
        cursor = 0
        ackSent = 0
        retrySince = nil
    }

    func close() {
        guard !closed else { return }
        closed = true
        stopSocket()
        resetCrypto()
        grantCheck?.cancel()
        sessionCheck = nil
        let error = revocation ?? NearcordError("disconnected")
        wakeWaiters(error)
        failCalls(error)
        publish(revocation == nil ? .disconnected : .pairingRevoked)
        for observer in observers.values { observer.finish() }
        observers.removeAll()
        secret.resetBytes(in: secret.startIndex..<secret.endIndex)
        bearer = nil
        session.invalidateAndCancel()
    }

    deinit {
        socket?.cancel(with: .goingAway, reason: nil)
        superseded?.cancel(with: .goingAway, reason: nil)
        for observer in observers.values { observer.finish() }
        dialTask?.cancel()
        heartbeat?.cancel()
        receiver?.cancel()
        handshakeTimer?.cancel()
        grantCheck?.cancel()
        crypto?.close()
        session.invalidateAndCancel()
        secret.resetBytes(in: secret.startIndex..<secret.endIndex)
    }
}
