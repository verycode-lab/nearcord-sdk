package com.nearcord.sdk

import org.json.JSONObject

enum class ConnectionState {
    CONNECTED_LAN,
    CONNECTED_RELAY,
    RECONNECTING,
    BRIDGE_OFFLINE,
    DISCONNECTED,
    PAIRING_REVOKED,
}

fun interface ConnectionStateListener {
    fun onState(state: ConnectionState)
}

/** A scoped, authenticated channel. A mutation is dispatched at most once per call. */
interface NearcordTransport : AutoCloseable {
    val connectionState: ConnectionState

    /** Delivers the current snapshot and subsequent changes. Closing the subscription removes it. */
    fun observeConnection(listener: ConnectionStateListener): AutoCloseable

    @Throws(NearcordException::class)
    fun requestJson(
        path: String,
        body: JSONObject,
        timeoutMs: Int,
        limitBytes: Int,
        cancelSignal: TransportCancellation? = null,
    ): JSONObject

    /** Display the SAS of the channel which will carry this access request. Custom transports
     * that support SAS confirmation must bind it to that same channel until dispatch. */
    @Throws(NearcordException::class)
    fun requestAccess(
        access: AccessLevel,
        timeoutMs: Int,
        onSas: ((String) -> Unit)?,
    ): JSONObject {
        if (onSas != null) throw NearcordException("This transport does not support SAS verification.", "sas_unavailable")
        return requestJson("/v1/session/access", JSONObject().put("access", access.wireName), timeoutMs, 1024)
    }

    /** Returns the authoritative final text, or throws if no terminal success frame was received. */
    @Throws(NearcordException::class)
    fun requestNdjsonStream(
        path: String,
        body: JSONObject,
        timeoutMs: Int,
        onDelta: TextDeltaListener?,
        cancelSignal: TransportCancellation? = null,
        onEvent: TurnEventListener? = null,
    ): String

    /** Streams structured TurnEvents and returns the full terminal JSON payload. Falls back to requestJson for simple mocks. */
    @Throws(NearcordException::class)
    fun requestJsonStream(
        path: String,
        body: JSONObject,
        timeoutMs: Int,
        limitBytes: Int,
        onDelta: TextDeltaListener? = null,
        cancelSignal: TransportCancellation? = null,
        onEvent: TurnEventListener? = null,
    ): JSONObject = requestJson(path, body, timeoutMs, limitBytes, cancelSignal)

    override fun close()
}

/** One operation's cancellation. Registration also observes cancellation that already happened. */
class TransportCancellation {
    /** Unknown for custom transports. The PQ transport records when the request enters its replay queue. */
    @Volatile internal var requestQueued: Boolean? = null
    private val callbacks = LinkedHashSet<Runnable>()

    @Volatile var isCancelled = false
        private set

    fun onCancel(callback: Runnable): AutoCloseable {
        synchronized(callbacks) {
            if (!isCancelled) {
                callbacks.add(callback)
                return AutoCloseable { synchronized(callbacks) { callbacks.remove(callback) } }
            }
        }
        callback.run()
        return AutoCloseable {}
    }

    fun cancel() {
        val copy =
            synchronized(callbacks) {
                if (isCancelled) return
                isCancelled = true
                callbacks.toList().also { callbacks.clear() }
            }
        for (callback in copy) {
            try {
                callback.run()
            } catch (_: RuntimeException) {
            }
        }
    }

    internal fun check() {
        if (isCancelled) throw TurnCancelledException()
    }
}

/** Deliver state in publication order even if a listener closes the channel inside its callback. */
internal class ConnectionEvents(
    initial: ConnectionState,
) {
    private var draining = false
    private var newest = 0L
    private val listeners = LinkedHashSet<Subscription>()
    private val events = java.util.ArrayDeque<Pair<List<Subscription>, ConnectionState>>()

    @Volatile var state = initial
        private set

    private inner class Subscription(
        val listener: ConnectionStateListener,
    ) : AutoCloseable {
        @Volatile var active = true

        override fun close() {
            synchronized(events) {
                active = false
                listeners.remove(this)
            }
        }
    }

    fun subscribe(listener: ConnectionStateListener): AutoCloseable {
        val subscription = Subscription(listener)
        synchronized(events) {
            listeners.add(subscription)
            events.addLast(listOf(subscription) to state)
        }
        drain()
        return subscription
    }

    fun publish(
        next: ConnectionState,
        request: Long,
    ) {
        synchronized(events) {
            if (state == ConnectionState.DISCONNECTED || state == ConnectionState.PAIRING_REVOKED ||
                request < newest
            ) {
                return
            }
            newest = request
            if (state == next) return
            state = next
            events.addLast(listeners.toList() to next)
        }
        drain()
    }

    private fun drain() {
        synchronized(events) {
            if (draining) return
            draining = true
        }
        while (true) {
            val (targets, value) =
                synchronized(events) {
                    events.pollFirst() ?: run {
                        draining = false
                        return
                    }
                }
            targets.forEach {
                if (it.active) {
                    try {
                        it.listener.onState(value)
                    } catch (_: RuntimeException) {
                    }
                }
            }
        }
    }
}
