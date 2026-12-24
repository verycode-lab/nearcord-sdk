package com.nearcord.sdk

import org.json.JSONObject
import java.io.IOException

internal interface PqChannel : NearcordTransport {
    fun connect(timeoutMs: Int = 10_000): String

    fun setBearer(value: String)
}

internal class LocalPqRoute(
    val networkHandle: Long,
    val create: () -> PqChannel,
)

internal class RemotePqRoute(
    val url: String,
    val create: () -> PqChannel,
)

/** Probe only the authenticated handshake. An application operation is never replayed on the other route. */
internal class AdaptiveRelayTransport
    @JvmOverloads
    constructor(
        private val local: () -> LocalPqRoute?,
        private val remote: () -> RemotePqRoute?,
        initial: PqChannel? = null,
        private var initialNetwork: Long? = null,
        private val clock: () -> Long = { System.nanoTime() / 1_000_000 },
        private val onSession: (JSONObject) -> Unit = {},
        observeNetwork: ((() -> Unit) -> AutoCloseable)? = null,
        initialRelayUrl: String? = null,
        private val deviceKind: DeviceKind? = null,
        private val rediscover: (() -> List<LocalPqRoute>)? = null,
    ) : NearcordTransport {
        private val changes = ConnectionEvents(initial?.connectionState ?: ConnectionState.RECONNECTING)
        private var lan = initial?.takeIf { initialNetwork != null }
        private var wan = initial?.takeIf { initialNetwork == null }
        private var wanUrl = initialRelayUrl
        private val users = mutableMapOf<PqChannel, Int>()
        private val retiring = mutableSetOf<PqChannel>()

        @Volatile private var selected = initial
        private var listener: AutoCloseable? = null
        private var retryAt = 0L

        @Volatile private var closed = false

        @Volatile private var revoked = false
        private val networkWork =
            java.util.concurrent.Executors.newSingleThreadScheduledExecutor { task ->
                Thread(task, "Nearcord route change").apply { isDaemon = true }
            }
        private var recovery: java.util.concurrent.ScheduledFuture<*>? = null
        private var backoffMs = 2_000L

        @Volatile var prepareSessionCheck: (() -> (JSONObject) -> Unit)? = null

        @Volatile private var recoveryRoute: PqChannel? = null
        private val queued =
            java.util.concurrent.atomic
                .AtomicBoolean()
        private val networkSubscription =
            observeNetwork?.invoke {
                if (!closed && queued.compareAndSet(false, true)) {
                    try {
                        networkWork.execute {
                            queued.set(false)
                            probe(networkChanged = true)
                        }
                    } catch (_: java.util.concurrent.RejectedExecutionException) {
                    }
                }
            }

        /** The encrypted replay window is short. After it closes, only recheck the grant.
         * Never repeat an application request that may already have reached the Bridge. */
        @Synchronized private fun retryOffline() {
            if (closed || revoked || recovery != null) return
            recovery =
                networkWork.schedule({
                    val offline =
                        synchronized(this) {
                            recovery = null
                            changes.state == ConnectionState.BRIDGE_OFFLINE
                        }
                    if (offline) probe(networkChanged = false)
                }, backoffMs, java.util.concurrent.TimeUnit.MILLISECONDS)
            backoffMs = minOf(backoffMs * 2, 60_000L)
        }

        private fun probe(networkChanged: Boolean) {
            if (closed || revoked) return
            val previousWan =
                synchronized(this) {
                    retryAt = 0
                    wan?.takeUnless { it in users }
                }
            try {
                withChannel(recovering = true) { route ->
                    if (networkChanged && route === previousWan) (route as? RelayV2Transport)?.reconnect()
                    val apply = prepareSessionCheck?.invoke()
                    val response = route.requestJson("/v1/session", sessionBody(), 5000, 4096)
                    synchronized(this) {
                        if (selected !== route || closed) return@synchronized
                        if (response.opt("paired") != true) throw BridgeOfflineException()
                        apply?.invoke(response)
                        recovery?.cancel(false)
                        recovery = null
                        recoveryRoute = null
                        backoffMs = 2_000L
                        changes.publish(route.connectionState, 0)
                        acceptSession(response)
                    }
                }
            } catch (_: PairingRevokedException) {
                revoke()
            } catch (_: IOException) {
                synchronized(this) {
                    // A failed probe on an old route must not take its replacement offline.
                    if (!closed && (selected == null || selected === recoveryRoute)) {
                        changes.publish(ConnectionState.BRIDGE_OFFLINE, 0)
                        retryOffline()
                    }
                }
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            } finally {
                recoveryRoute = null
            }
        }

        init {
            if (initial != null) listen(initial)
        }

        override val connectionState get() = changes.state

        override fun observeConnection(listener: ConnectionStateListener) = changes.subscribe(listener)

        private fun listen(
            channel: PqChannel,
            recovering: Boolean = false,
        ) {
            if (recovering) recoveryRoute = channel
            listener?.close()
            selected = channel
            listener =
                channel.observeConnection { state ->
                    if (selected === channel) {
                        if (state == ConnectionState.PAIRING_REVOKED) {
                            revoke()
                        } else if (state != ConnectionState.DISCONNECTED) {
                            // A recovered channel is usable once /v1/session has also restored its capabilities.
                            if (recoveryRoute === channel &&
                                (state == ConnectionState.CONNECTED_LAN || state == ConnectionState.CONNECTED_RELAY)
                            ) {
                                return@observeConnection
                            }
                            changes.publish(state, 0)
                            if (state == ConnectionState.BRIDGE_OFFLINE) retryOffline()
                        }
                    }
                }
        }

        private fun retire(old: PqChannel) {
            if (selected === old) selected = null
            if (old in users) retiring.add(old) else old.close()
        }

        private fun tryLocal(
            route: LocalPqRoute,
            discovered: Boolean,
            recovering: Boolean,
        ): PqChannel? {
            val channel = lan ?: route.create()
            try {
                channel.connect(if (discovered) 900 else 500)
                if (discovered) {
                    val reply = channel.requestJson("/v1/session", sessionBody(), 1500, 4096)
                    if (reply.opt("paired") != true) throw BridgeOfflineException()
                    acceptSession(reply)
                }
                lan = channel
                initialNetwork = route.networkHandle
                if (selected !== channel) listen(channel, recovering)
                return channel
            } catch (e: IOException) {
                retire(channel)
                lan = null
                if (e is PairingRevokedException || e is TurnCancelledException) throw e
                return null
            }
        }

        @Synchronized private fun select(recovering: Boolean): PqChannel {
            if (recovering) recoveryRoute = selected
            if (revoked) throw PairingRevokedException()
            if (closed) throw NearcordException("Connection closed.")
            val route = local()
            if (initialNetwork != route?.networkHandle) {
                lan?.let(::retire)
                lan = null
                initialNetwork = route?.networkHandle
                retryAt = 0
            }
            if (clock() >= retryAt) {
                if (route != null) tryLocal(route, false, recovering)?.let { return it }
                for (candidate in rediscover?.invoke().orEmpty()) {
                    tryLocal(candidate, true, recovering)?.let { return it }
                }
                retryAt = clock() + 30_000
            }
            val destination = remote()
            if (wanUrl != destination?.url) {
                wan?.let(::retire)
                wan = null
                wanUrl = destination?.url
            }
            val channel =
                wan ?: destination?.create()?.also { wan = it } ?: run {
                    changes.publish(ConnectionState.BRIDGE_OFFLINE, 0)
                    retryOffline()
                    throw BridgeOfflineException()
                }
            if (selected !== channel) listen(channel, recovering)
            return channel
        }

        private fun <T> withChannel(
            recovering: Boolean = false,
            action: (PqChannel) -> T,
        ): T {
            val channel = synchronized(this) { select(recovering).also { users[it] = (users[it] ?: 0) + 1 } }
            try {
                return action(channel)
            } finally {
                synchronized(this) {
                    val count = users.getValue(channel) - 1
                    if (count > 0) {
                        users[channel] = count
                    } else {
                        users.remove(channel)
                        if (retiring.remove(channel)) channel.close()
                    }
                }
            }
        }

        private fun <T> exchange(
            cancel: TransportCancellation?,
            action: (PqChannel) -> T,
        ): T {
            cancel?.requestQueued = false
            cancel?.check()
            return withChannel { channel ->
                cancel?.check()
                cancel?.requestQueued = null
                try {
                    action(channel)
                } catch (e: BridgeOfflineException) {
                    synchronized(this) {
                        if (lan === channel) retryAt = clock() + 30_000
                        if (selected === channel) {
                            changes.publish(ConnectionState.BRIDGE_OFFLINE, 0)
                            retryOffline()
                        }
                    }
                    throw e
                } catch (e: RelaySessionExpiredException) {
                    synchronized(this) {
                        if (lan === channel) {
                            retire(channel)
                            lan = null
                            retryAt = clock() + 30_000
                        }
                    }
                    throw e
                }
            }
        }

        override fun requestJson(
            path: String,
            body: JSONObject,
            timeoutMs: Int,
            limitBytes: Int,
            cancelSignal: TransportCancellation?,
        ) = exchange(cancelSignal) {
            val requestBody = if (path == "/v1/session") sessionBody(body) else body
            it.requestJson(path, requestBody, timeoutMs, limitBytes, cancelSignal)
        }.also {
            if (path == "/v1/session") acceptSession(it)
        }

        private fun sessionBody(body: JSONObject = JSONObject()): JSONObject =
            deviceKind?.let { JSONObject(body.toString()).put("deviceKind", it.wireName) } ?: body

        override fun requestAccess(
            access: AccessLevel,
            timeoutMs: Int,
            onSas: ((String) -> Unit)?,
        ) = exchange(null) { it.requestAccess(access, timeoutMs, onSas) }

        private fun acceptSession(response: JSONObject) {
            if (response.opt("paired") == true && !closed) onSession(response)
        }

        override fun requestNdjsonStream(
            path: String,
            body: JSONObject,
            timeoutMs: Int,
            onDelta: TextDeltaListener?,
            cancelSignal: TransportCancellation?,
            onEvent: TurnEventListener?,
        ) = exchange(cancelSignal) { it.requestNdjsonStream(path, body, timeoutMs, onDelta, cancelSignal, onEvent) }

        override fun requestJsonStream(
            path: String,
            body: JSONObject,
            timeoutMs: Int,
            limitBytes: Int,
            onDelta: TextDeltaListener?,
            cancelSignal: TransportCancellation?,
            onEvent: TurnEventListener?,
        ) = exchange(
            cancelSignal,
        ) { it.requestJsonStream(path, body, timeoutMs, limitBytes, onDelta, cancelSignal, onEvent) }

        fun revoke() {
            revoked = true
            close()
        }

        @Synchronized override fun close() {
            if (closed) return
            closed = true
            try {
                networkSubscription?.close()
            } catch (_: RuntimeException) {
            }
            recovery?.cancel(false)
            prepareSessionCheck = null
            networkWork.shutdownNow()
            selected = null
            listener?.close()
            lan?.close()
            wan?.close()
            retiring.forEach { it.close() }
            retiring.clear()
            changes.publish(
                if (revoked) ConnectionState.PAIRING_REVOKED else ConnectionState.DISCONNECTED,
                Long.MAX_VALUE,
            )
        }
    }
