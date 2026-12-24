package com.nearcord.sdk

import org.json.JSONObject
import java.io.IOException
import java.net.URI
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.Base64
import java.util.TreeMap
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLSocket
import com.nearcord.proto.NearcordProto as P

/** Multiplexed RPC over an authenticated PQ channel. Only encrypted DATA is retained for reconnect. */
class RelayV2Transport internal constructor(
    private val binding: BridgeBinding,
    private val appId: String,
    private val packageName: String,
    identity: P.Identity,
    bearer: String?,
    private val onRevoked: () -> Unit,
    private val localDial: ((Int) -> SSLSocket)?,
    relayCredentials: RelayAppCredentials?,
) : PqChannel {
    @JvmOverloads
    constructor(
        binding: BridgeBinding,
        appId: String,
        packageName: String,
        identity: P.Identity,
        bearer: String? = null,
        onRevoked: () -> Unit = {},
        localDial: ((Int) -> SSLSocket)? = null,
    ) :
        this(binding, appId, packageName, identity, bearer, onRevoked, localDial, null)

    private val endpoint =
        URI(
            if (localDial ==
                null
            ) {
                requireNotNull(binding.relayUrl)
            } else {
                "wss://${requireNotNull(binding.lastLanEndpoint)}/v2/client"
            },
        )

    @Volatile private var pin = binding.identityPin

    internal fun verifiedPin(): String = checkNotNull(pin)

    private val secret = identity.secretKey.clone()
    private val peer = Base64.getUrlDecoder().decode(binding.bridgePublicKey)
    private val headers =
        mutableMapOf(
            "X-Nearcord-App" to appId,
            "X-Nearcord-Target" to binding.bridgeId,
            "X-Nearcord-Device" to P.deviceMauHash(appId, identity.publicKey),
            "X-Nearcord-Bundle" to packageName,
        ).apply {
            if (localDial == null) relayCredentials?.authorizationFor(endpoint)?.let { put("Authorization", it) }
        }
    private val lock = Object()
    private val events = ConnectionEvents(ConnectionState.RECONNECTING)
    private val eventOrder = AtomicLong()
    private val connectedState =
        if (localDial !=
            null
        ) {
            ConnectionState.CONNECTED_LAN
        } else {
            ConnectionState.CONNECTED_RELAY
        }
    private val requests = mutableMapOf<Int, RelayMuxReply>()
    private val replay = TreeMap<Long, ByteArray>()
    private var replayBytes = 0
    private var sent = 0L
    private var highestDispatched = 0L
    private var received = 0L
    private var ackEpoch = 0L
    private var nextId = 1
    private var handle = 0L
    private var sessionId: String? = null
    private var resumeToken: String? = null
    private var socket: RelayWebSocket? = null
    private var available = false
    private var connectedOnce = false
    private var checkingGrant = false
    private var checkGrantAgain = false
    private var closed = false
    private var revoked = false
    private var notifiedRevocation = false
    private var displayedSasHandle = 0L
    private var bearer = bearer

    private class Attempt {
        var error: NearcordException? = null
    }

    private var attempt: Attempt? = null

    init {
        require(listOf(appId, packageName).all { it.matches(Regex("[A-Za-z0-9._-]{3,128}")) })
        require(P.publicKeyFromSecret(secret).contentEquals(identity.publicKey))
        require(bearer == null || (pin != null && tokenPattern.matches(bearer!!)))
    }

    override val connectionState get() = events.state

    override fun observeConnection(listener: ConnectionStateListener): AutoCloseable {
        val observer = RelayStateObserver(listener)
        val link = events.subscribe(observer)
        return AutoCloseable {
            link.close()
            observer.close()
        }
    }

    override fun setBearer(value: String) =
        synchronized(lock) {
            require(pin != null && tokenPattern.matches(value))
            checkOpen()
            bearer =
                value
        }

    /** Establish the authenticated channel before displaying the pairing SAS. */
    @Throws(NearcordException::class)
    override fun connect(timeoutMs: Int): String =
        synchronized(lock) {
            awaitConnection(deadline(timeoutMs), null)
            displayedSasHandle = handle
            P.sessionSas(handle)
        }

    fun sessionTranscript(): ByteArray =
        synchronized(lock) {
            checkOpen()
            check(handle != 0L)
            P.sessionTranscript(handle)
        }

    /** On a change of physical network the new socket resumes the existing encrypted stream. */
    fun reconnect() {
        synchronized(lock) { socket }?.close()
    }

    @Throws(NearcordException::class)
    override fun requestJson(
        path: String,
        body: JSONObject,
        timeoutMs: Int,
        limitBytes: Int,
        cancelSignal: TransportCancellation?,
    ): JSONObject {
        if (path.endsWith("/messages")) {
            // Open a mux stream silently even when caller chose stream=false so Bridge can still push
            // interaction lifecycle frames to extend the 5-minute turn timeout during approvals.
            val response = exchange(path, body, timeoutMs, limitBytes, true, null, null, cancelSignal)
            return if (response.opt("type") == "done" && response.opt("reply") is String) {
                JSONObject().put("reply", response.getString("reply"))
            } else {
                response
            }
        }
        return exchange(path, body, timeoutMs, limitBytes, false, null, null, cancelSignal)
    }

    @Throws(NearcordException::class)
    override fun requestNdjsonStream(
        path: String,
        body: JSONObject,
        timeoutMs: Int,
        onDelta: TextDeltaListener?,
        cancelSignal: TransportCancellation?,
        onEvent: TurnEventListener?,
    ): String {
        val response = exchange(path, body, timeoutMs, TextReply.MAX_LINE_BYTES, true, onDelta, onEvent, cancelSignal)
        return TextReply.requireSize(response.opt("reply") as? String ?: invalidRelayFrame())
    }

    @Throws(NearcordException::class)
    override fun requestJsonStream(
        path: String,
        body: JSONObject,
        timeoutMs: Int,
        limitBytes: Int,
        onDelta: TextDeltaListener?,
        cancelSignal: TransportCancellation?,
        onEvent: TurnEventListener?,
    ): JSONObject = exchange(path, body, timeoutMs, limitBytes, true, onDelta, onEvent, cancelSignal)

    override fun requestAccess(
        access: AccessLevel,
        timeoutMs: Int,
        onSas: ((String) -> Unit)?,
    ): JSONObject {
        val expectedHandle =
            onSas?.let { display ->
                val (session, sas) =
                    synchronized(lock) {
                        awaitConnection(deadline(timeoutMs), null)
                        handle to P.sessionSas(handle)
                    }
                display(sas)
                session
            }
        return exchange(
            "/v1/session/access",
            JSONObject().put("access", access.wireName),
            timeoutMs,
            1024,
            false,
            null,
            null,
            null,
            expectedHandle,
        )
    }

    private fun exchange(
        path: String,
        body: JSONObject,
        timeoutMs: Int,
        limit: Int,
        stream: Boolean,
        listener: TextDeltaListener?,
        eventListener: TurnEventListener?,
        signal: TransportCancellation?,
        expectedHandle: Long? = null,
    ): JSONObject {
        signal?.requestQueued = false
        require(path.length <= 256 && path.matches(Regex("/v[12]/[A-Za-z0-9_/-]+")) && "//" !in path)
        val responseLimit =
            if (path.endsWith("/image") ||
                path.endsWith("/workspace/read")
            ) {
                12 * 1024 * 1024
            } else {
                8 * 1024 * 1024
            }
        require(limit in 1..responseLimit)
        val end = deadline(timeoutMs)
        val maxEnd = System.nanoTime() + maxOf(timeoutMs.toLong(), 1_800_000L) * 1_000_000L
        val data =
            if (path == "/v1/capabilities") {
                require(body.length() == 0)
                byteArrayOf()
            } else {
                body.toString().toByteArray()
            }
        val requestLimit =
            when {
                path.endsWith("/interactions/respond") -> 32 * 1024 * 1024
                path == "/v1/signage" -> 10 * 1024 * 1024
                path.endsWith("/messages") || path.endsWith("/steer") -> 12 * 1024 * 1024
                path.endsWith("/live") -> 1024 * 1024
                else -> 96 * 1024
            }
        require(data.size <= requestLimit)
        var active: RelayMuxReply? = null
        val cancellation =
            signal?.onCancel {
                synchronized(lock) {
                    active?.let { call ->
                        cancelRequest(call)
                        if (!call.done &&
                            call.error == null
                        ) {
                            call.error = TurnCancelledException()
                        }
                    }
                    lock.notifyAll()
                }
            }
        try {
            val (call, token) =
                synchronized(lock) {
                    awaitConnection(end, signal)
                    if (expectedHandle != null && expectedHandle != handle) {
                        throw NearcordException("Connection changed. Repeat SAS verification.", "session_expired")
                    }
                    if (path == "/v1/pair" && displayedSasHandle != handle &&
                        (body.opt("mode") == "code" || body.optString("access", "chat") != "chat")
                    ) {
                        throw NearcordException(
                            "Connection changed. Repeat pairing to verify the SAS code.",
                            "session_expired",
                        )
                    }
                    if (requests.size >= 16) throw NearcordException("Too many concurrent requests.")
                    // A session never reuses IDs, even if a cancelled reply arrives late.
                    if (nextId <= 0) throw NearcordException("Reconnect to the computer.")
                    RelayMuxReply(nextId++, stream, limit, bearer != null, end, maxEnd).also {
                        active = it
                        requests[it.id] = it
                    } to
                        bearer
                }
            val metadata =
                JSONObject()
                    .put("content-type", "application/json")
                    .put("accept", if (stream) TextReply.NDJSON else "application/json")
            if (token != null) metadata.put("authorization", "Bearer $token")
            val pathBytes = path.toByteArray()
            val metaBytes = metadata.toString().toByteArray()
            val prefix =
                ByteBuffer
                    .allocate(
                        4 + pathBytes.size + metaBytes.size,
                    ).putShort(pathBytes.size.toShort())
                    .put(pathBytes)
                    .putShort(metaBytes.size.toShort())
                    .put(metaBytes)
                    .array()
            var offset = 0
            do {
                val head = offset == 0
                val header = if (head) prefix else empty
                val n = minOf(data.size - offset, MAX_BODY - header.size)
                val part =
                    ByteBuffer
                        .allocate(header.size + n)
                        .put(header)
                        .put(data, offset, n)
                        .array()
                val flags =
                    (if (head && stream) P.FLAG_WANT_STREAM else 0) or
                        (if (offset + n == data.size) P.FLAG_END_OF_BODY else 0)
                synchronized(lock) {
                    while (true) {
                        signal?.check()
                        call.error?.let { throw it }
                        checkOpen()
                        if (call.done) break
                        // 10 B wire + 24 B AEAD + 7 B mux; reserve capacity for cancellation.
                        if (available && replayBytes + 41 + part.size <= WINDOW - 8192 && replay.size < 240) {
                            queue(if (head) P.MSG_REQ_HEAD else P.MSG_REQ_BODY, call.id, flags, part)
                            signal?.requestQueued = true
                            call.startedRequest = true
                            break
                        }
                        waitUntil(end)
                    }
                }
                offset += n
            } while (offset < data.size && !synchronized(lock) { call.done })
            while (true) {
                val delivery = synchronized(lock) { awaitReply(call, signal) }
                if (delivery.delta.isNotEmpty()) listener?.onDelta(delivery.delta)
                if (delivery.events.isNotEmpty() && eventListener != null) {
                    for (ev in delivery.events) eventListener.onEvent(ev)
                }
                if (delivery.done) {
                    signal?.check()
                    return call.finish(path)
                }
            }
        } catch (e: PairingRevokedException) {
            markRevoked()
            throw e
        } finally {
            cancellation?.close()
            synchronized(lock) {
                active?.let { call ->
                    requests.remove(call.id)
                    cancelRequest(call)
                }
            }
        }
    }

    private fun cancelRequest(call: RelayMuxReply) {
        if (!closed && !call.done && call.startedRequest && handle != 0L) {
            // Every request reserves this control frame in the send window when admitted.
            queue(P.MSG_REQ_CANCEL, call.id, 0, empty)
            call.startedRequest = false
        }
    }

    private class ReplyBatch(
        val delta: String,
        val events: List<TurnEvent>,
        val done: Boolean,
    )

    private fun awaitReply(
        call: RelayMuxReply,
        signal: TransportCancellation?,
    ): ReplyBatch {
        while (true) {
            signal?.check()
            call.error?.let { throw it }
            val delta = call.takeDeltas()
            val evs = call.takeEvents()
            if (delta.isNotEmpty() || evs.isNotEmpty() || call.done) return ReplyBatch(delta, evs, call.done)
            waitUntil(call.deadlineNanos)
        }
    }

    private fun queue(
        kind: Int,
        id: Int,
        flags: Int,
        bytes: ByteArray,
    ) {
        val mux = P.encodeMuxFrame(kind, id, flags, bytes)
        val seq = sent + 1
        val wire = P.encodeClientFrame(P.FLAG_DATA, seq, P.sealPayload(handle, P.FLAG_DATA, seq, mux))
        replay[seq] = wire
        replayBytes += wire.size
        sent = seq
        lock.notifyAll()
    }

    private fun awaitConnection(
        end: Long,
        signal: TransportCancellation?,
    ) {
        checkOpen()
        signal?.check()
        val gate =
            attempt ?: Attempt().also {
                attempt = it
                background("connect") { channelLoop(it) }
            }
        while (true) {
            checkOpen()
            signal?.check()
            gate.error?.let { throw it }
            if (available && attempt === gate) return
            waitUntil(end)
        }
    }

    private fun waitUntil(end: Long) {
        val remaining = end - System.nanoTime()
        if (remaining <= 0) throw BridgeOfflineException("Timed out waiting for a response from the computer.")
        try {
            TimeUnit.NANOSECONDS.timedWait(lock, remaining)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            throw TurnCancelledException()
        }
    }

    private fun checkOpen() {
        if (revoked) throw PairingRevokedException()
        if (closed) throw NearcordException("Connection closed.")
    }

    private fun channelLoop(gate: Attempt) {
        var reconnectSince = 0L
        var backoff = 100L
        var freshAfterExpiry = false
        while (true) {
            var link: RelayWebSocket? = null
            var established = false
            val error =
                try {
                    val openingHeaders =
                        synchronized(lock) {
                            checkOpen()
                            headers.toMutableMap().also { out ->
                                sessionId?.let { sid ->
                                    out["X-Nearcord-Session"] = sid
                                    out["X-Nearcord-Resume-Token"] = requireNotNull(resumeToken)
                                    out["X-Nearcord-Last-Seq"] = received.toString()
                                }
                            }
                        }
                    val ws = RelayWebSocket.open(endpoint, openingHeaders, 8000, localDial)
                    link = ws
                    synchronized(lock) {
                        checkOpen()
                        socket = ws
                    }
                    val accepted = ws.duringHandshake { handshake(ws) }
                    established = true
                    freshAfterExpiry = false
                    val reconnected =
                        synchronized(lock) {
                            checkOpen()
                            available = true
                            lock.notifyAll()
                            connectedOnce.also { connectedOnce = true }
                        }
                    publish(connectedState)
                    ws.readTimeout(65_000)
                    background("sender") { writer(ws, accepted) }
                    if (reconnected) verifyReconnectedGrant()
                    readMessages(ws)
                } catch (
                    e: RelayClose,
                ) {
                    relayError(e.reason.takeIf { e.status == 4403 }, e.status)
                } catch (
                    e: NearcordException,
                ) {
                    e
                } catch (
                    _: SSLHandshakeException,
                ) {
                    NearcordException("Could not verify the Relay TLS certificate.", "invalid_relay_certificate")
                } catch (
                    _: IOException,
                ) {
                    BridgeOfflineException("Could not reach the computer over the network.")
                } catch (
                    _: Exception,
                ) {
                    NearcordException("Could not verify a secure connection to the computer.", "handshake_failed")
                } finally {
                    synchronized(lock) {
                        if (socket ===
                            link
                        ) {
                            socket = null
                        }
                        ; available = false
                        lock.notifyAll()
                    }
                    link?.close()
                }
            // Direct LAN PQ channels have no replay ring and reject X-Nearcord-Session with 4410.
            // Emit BRIDGE_OFFLINE immediately on LAN drop so AdaptiveRelayTransport can fail over to Relay.
            val canResume = synchronized(lock) { localDial == null && sessionId != null && !closed }
            val now = System.nanoTime()
            if (established || reconnectSince == 0L) {
                reconnectSince = now
                backoff = 100L
            }
            if (canResume && error.code == "session_expired" && !freshAfterExpiry) {
                // An in-flight mutation can have committed. Abandon started requests rather than submitting them again,
                // while unstarted queued requests wait cleanly for the fresh session opened immediately below.
                synchronized(lock) {
                    failStartedRequests(error)
                    resetSession()
                }
                freshAfterExpiry = true
                publish(ConnectionState.RECONNECTING)
                continue
            }
            if (canResume && error is BridgeOfflineException && now - reconnectSince < 55_000_000_000L) {
                publish(ConnectionState.RECONNECTING)
                synchronized(lock) { if (!closed) lock.wait(backoff) }
                backoff = minOf(2000L, backoff * 2)
                continue
            }
            val reported = if (error is RelayOffline) BridgeOfflineException() else error
            val order =
                synchronized(lock) {
                    gate.error = reported
                    failRequests(reported)
                    resetSession()
                    attempt = null
                    if (reported is PairingRevokedException) revoked = true
                    lock.notifyAll()
                    eventOrder.incrementAndGet()
                }
            if (reported is PairingRevokedException) {
                markRevoked()
            } else {
                events.publish(ConnectionState.BRIDGE_OFFLINE, order)
            }
            return
        }
    }

    /** Returns the relay's last accepted client DATA seq, the writer's replay cursor. */
    private fun handshake(ws: RelayWebSocket): Long {
        val first = ws.read()
        if (first.binary) invalidRelayFrame()
        val ready = control(first)
        if (ready.opt("type") != "session_ready") invalidRelayFrame()
        val sid = ready.opt("sessionId") as? String ?: invalidRelayFrame()
        val token = ready.opt("resumeToken") as? String ?: invalidRelayFrame()
        if (UUID.fromString(sid).toString() != sid || !tokenPattern.matches(token)) invalidRelayFrame()
        val accepted = sequence(ready, "lastClientSeq")
        val lastBridge = sequence(ready, "lastBridgeSeq")
        synchronized(lock) {
            checkOpen()
            if (sessionId != null) {
                if (ready.opt("resumed") != true || sid != sessionId || token != resumeToken ||
                    accepted !in 0..highestDispatched ||
                    (accepted < sent && !replay.containsKey(accepted + 1)) || lastBridge < received
                ) {
                    invalidRelayFrame()
                }
                return accepted
            }
        }
        if (ready.opt("resumed") != false || accepted != 0L || lastBridge != 0L) invalidRelayFrame()
        val init =
            synchronized(lock) {
                checkOpen()
                P.startClientHandshake(secret)
            }
        var installed = false
        try {
            ws.send(P.encodeClientFrame(P.FLAG_HANDSHAKE, 0, init.clientHello))
            val response = ws.read()
            if (!response.binary) {
                control(response)
                invalidRelayFrame()
            }
            val hello = P.parseClientFrame(response.bytes)
            if (hello.flags != P.FLAG_HANDSHAKE || hello.seq != 0L) invalidRelayFrame()
            val finish = P.clientHandshakeFinish(init.handle, hello.payload, peer)
            // The pinned Ed25519 proof was checked by JNI. Enforce continuity of BOTH keys
            // before sending ClientFinish, any invitation secret, or an existing bearer.
            val verified = Base64.getUrlEncoder().withoutPadding().encodeToString(P.peerIdentityPin(init.handle))
            if (pin != null &&
                pin != verified
            ) {
                throw NearcordException("The computer's identity key changed.", "handshake_failed")
            }
            pin = verified
            ws.send(P.encodeClientFrame(P.FLAG_HANDSHAKE, 0, finish))
            synchronized(lock) {
                checkOpen()
                handle = init.handle
                sessionId = sid
                resumeToken = token
                installed = true
            }
            return 0
        } finally {
            if (!installed) P.closeSession(init.handle)
        }
    }

    private fun sequence(
        ready: JSONObject,
        field: String,
    ): Long =
        when (val value = ready.opt(field)) {
            is Long -> value
            is Int -> value.toLong()
            else -> invalidRelayFrame()
        }.also { if (it < 0) invalidRelayFrame() }

    private fun writer(
        ws: RelayWebSocket,
        firstSeq: Long,
    ) {
        var cursor = firstSeq
        var ack = 0L
        var epoch = 0L
        var pingAt = System.nanoTime() + HEARTBEAT
        try {
            while (true) {
                val bytes: ByteArray? =
                    synchronized(lock) {
                        var data: ByteArray? = null
                        while (data == null) {
                            if (socket !== ws || closed) return
                            if (epoch != ackEpoch) {
                                ack = 0
                                epoch = ackEpoch
                            }
                            if (received > ack) {
                                ack = received
                                data = P.encodeClientFrame(P.FLAG_ACK, ack, empty)
                                continue
                            }
                            val next = if (available) replay.higherEntry(cursor) else null
                            if (next !=
                                null
                            ) {
                                cursor = next.key
                                highestDispatched = maxOf(highestDispatched, cursor)
                                data = next.value
                                continue
                            }
                            val wait = pingAt - System.nanoTime()
                            if (wait <= 0) break
                            TimeUnit.NANOSECONDS.timedWait(lock, wait)
                        }
                        data
                    }
                if (bytes == null) ws.ping() else ws.send(bytes)
                pingAt = System.nanoTime() + HEARTBEAT
            }
        } catch (_: Exception) {
            ws.close()
        }
    }

    private fun readMessages(ws: RelayWebSocket): Nothing {
        while (true) receive(ws.read())
    }

    private fun control(message: RelayWebSocket.Message): JSONObject {
        if (message.bytes.size > 8192) invalidRelayFrame()
        val obj = relayJson(message.bytes)
        if (obj.opt("type") == "error") throw relayError(obj.optString("code"), 0)
        return obj
    }

    private fun receive(message: RelayWebSocket.Message) {
        if (!message.binary) {
            val online =
                when (control(message).opt("type")) {
                    "bridge_disconnected" -> false
                    "bridge_reconnected" -> true
                    else -> invalidRelayFrame()
                }
            val reconnected =
                synchronized(lock) {
                    checkOpen()
                    val restored = !available && online
                    available = online
                    if (online) ackEpoch++
                    lock.notifyAll()
                    restored
                }
            publish(if (online) connectedState else ConnectionState.RECONNECTING)
            if (reconnected) verifyReconnectedGrant()
            return
        }
        val frame = P.parseClientFrame(message.bytes)
        synchronized(lock) {
            checkOpen()
            when (frame.flags) {
                P.FLAG_ACK -> {
                    if (frame.seq !in 0..highestDispatched || frame.payload.isNotEmpty()) invalidRelayFrame()
                    while (replay.isNotEmpty() &&
                        replay.firstKey() <= frame.seq
                    ) {
                        replayBytes -= requireNotNull(replay.pollFirstEntry()).value.size
                    }
                }

                P.FLAG_EPHEMERAL -> {
                    P.openPayload(handle, frame.flags, frame.seq, frame.payload)
                }

                P.FLAG_DATA -> {
                    val plain = P.openPayload(handle, frame.flags, frame.seq, frame.payload) ?: return
                    if (frame.seq != received + 1) invalidRelayFrame()
                    val mux = P.parseMuxFrame(plain)
                    if (mux.msgType == P.MSG_PAIRING_REVOKED) {
                        // Only the pinned Bridge can authenticate this notice. A late notice
                        // for a replaced grant must never invalidate its successor.
                        bearer?.let { token ->
                            val digest =
                                MessageDigest
                                    .getInstance(
                                        "SHA-256",
                                    ).digest(token.toByteArray(Charsets.US_ASCII))
                            if (MessageDigest.isEqual(digest, mux.body)) throw PairingRevokedException()
                        }
                    } else if (mux.msgType != P.MSG_ROUTE_HINT) {
                        val call = requests[mux.requestId]
                        // Late frames for a cancelled/expired request have no live consumer.
                        if (call != null) {
                            try {
                                call.accept(mux)
                            } catch (e: NearcordException) {
                                call.error = e
                            }
                        }
                    }
                    received = frame.seq
                }

                else -> {
                    invalidRelayFrame()
                }
            }
            lock.notifyAll()
        }
    }

    /** A fresh tunnel can authenticate the computer even when it forgot this phone while offline. */
    private fun verifyReconnectedGrant() {
        synchronized(lock) {
            if (bearer == null || closed) return
            if (checkingGrant) {
                checkGrantAgain = true
                return
            }
            checkingGrant = true
        }
        background("verify grant") {
            do {
                try {
                    requestJson("/v1/session", JSONObject(), 5000, 4096)
                } catch (_: IOException) {
                    // The exchange handles authenticated revocation. A transient failure keeps the grant.
                }
                val again =
                    synchronized(lock) {
                        val pending = checkGrantAgain && !closed
                        checkGrantAgain = false
                        if (!pending) checkingGrant = false
                        pending
                    }
            } while (again)
        }
    }

    private fun publish(state: ConnectionState) = events.publish(state, eventOrder.incrementAndGet())

    private fun failRequests(error: NearcordException) {
        requests.values.filterNot { it.done }.forEach {
            if (it.error ==
                null
            ) {
                it.error = error
            }
            ; it.startedRequest = false
        }
        lock.notifyAll()
    }

    private fun failStartedRequests(error: NearcordException) {
        requests.values.filter { !it.done && it.startedRequest }.forEach {
            if (it.error ==
                null
            ) {
                it.error = error
            }
            ; it.startedRequest = false
        }
        lock.notifyAll()
    }

    private fun resetSession() {
        if (handle != 0L) P.closeSession(handle)
        handle = 0
        displayedSasHandle = 0
        sessionId = null
        resumeToken = null
        sent = 0
        highestDispatched = 0
        received = 0
        replay.clear()
        replayBytes =
            0
    }

    private fun markRevoked() {
        val notify =
            synchronized(lock) {
                revoked = true
                (!notifiedRevocation && !closed).also { notifiedRevocation = true }
            }
        if (notify) {
            close()
            // A locked vault may be checked again after unlock. Preserve the authoritative error for callers.
            try {
                onRevoked()
            } catch (_: Exception) {
            }
        }
    }

    override fun close() {
        val old =
            synchronized(lock) {
                if (closed) return
                closed = true
                available = false
                secret.fill(0)
                bearer = null
                resetSession()
                failRequests(if (revoked) PairingRevokedException() else NearcordException("Connection closed."))
                socket.also { socket = null }
            }
        // Always bound a graceful close, including when a mobile radio stalls inside a write.
        if (old != null) {
            val force = RelayIo.timer.schedule({ old.close() }, 250, TimeUnit.MILLISECONDS)
            background("close") {
                try {
                    old.goodbye()
                } catch (
                    _: IOException,
                ) {
                } finally {
                    old.close()
                    force.cancel(false)
                }
            }
        }
        events.publish(if (revoked) ConnectionState.PAIRING_REVOKED else ConnectionState.DISCONNECTED, Long.MAX_VALUE)
    }

    private class RelayOffline : NearcordException("The computer is currently offline.", "bridge_offline")

    private fun relayError(
        code: String?,
        ws: Int,
    ): NearcordException =
        when (
            code ?: when (ws) {
                4401 -> "app_unauthorized"
                4402 -> "quota_exceeded"
                4403 -> "bridge_offline"
                4404 -> "bridge_offline"
                4410 -> "session_expired"
                4429 -> "rate_limited"
                else -> null
            }
        ) {
            // Carrier control and WebSocket close reasons are outside the PQ channel.
            "bridge_offline", "pairing_revoked" -> {
                RelayOffline()
            }

            "app_unauthorized" -> {
                RelayAppUnauthorizedException()
            }

            "quota_exceeded" -> {
                RelayQuotaExceededException()
            }

            "session_expired" -> {
                RelaySessionExpiredException()
            }

            "rate_limited", "bridge_busy", "busy" -> {
                NearcordException(
                    "Relay is busy. Try again later.",
                    code ?: "rate_limited",
                )
            }

            "handshake_failed" -> {
                NearcordException("The computer did not authenticate the secure connection.", "handshake_failed")
            }

            else -> {
                NearcordException("Relay closed the connection.", "relay_closed")
            }
        }

    companion object {
        private val tokenPattern = Regex("[A-Za-z0-9_-]{43}")
        private val empty = ByteArray(0)
        private const val HEARTBEAT = 20_000_000_000L
        private const val WINDOW = 1024 * 1024
        private const val MAX_BODY = 65529

        private fun background(
            label: String,
            run: () -> Unit,
        ) = Thread(run, "Nearcord relay $label").apply {
            isDaemon =
                true
            ; start()
        }

        private fun deadline(timeoutMs: Int): Long {
            require(timeoutMs in 1..1_800_000)
            return System.nanoTime() +
                timeoutMs * 1_000_000L
        }
    }
}

class RelayAppUnauthorizedException :
    NearcordException("This app is not authorized to use Relay.", "app_unauthorized")

class RelaySessionExpiredException :
    NearcordException("Connection was interrupted. Check the operation status on your computer.", "session_expired")
