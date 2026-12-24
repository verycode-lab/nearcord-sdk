package com.nearcord.sdk

import java.io.IOException
import java.net.Socket
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit

/** Socket.soTimeout covers individual reads only. A stalled TLS write needs an independent closer. */
internal object RelayIo {
    val timer =
        ScheduledThreadPoolExecutor(2) { task ->
            Thread(task, "Nearcord relay I/O deadline").apply { isDaemon = true }
        }.apply { removeOnCancelPolicy = true }

    fun <T> within(
        socket: Socket,
        ms: Int,
        block: () -> T,
    ): T {
        val timeout =
            timer.schedule({
                try {
                    socket.close()
                } catch (
                    _: IOException,
                ) {
                }
            }, ms.toLong(), TimeUnit.MILLISECONDS)
        try {
            return block()
        } finally {
            timeout.cancel(false)
        }
    }
}

/** A state listener may itself make a blocking RPC. Keep callbacks off the network reader and
 * keep only the latest snapshot while the consumer is busy. Deltas use the requesting thread. */
internal class RelayStateObserver(
    private val listener: ConnectionStateListener,
) : ConnectionStateListener,
    AutoCloseable {
    private var pending: ConnectionState? = null
    private var active = false
    private var closed = false

    override fun onState(state: ConnectionState) {
        synchronized(this) {
            if (closed) return
            pending = state
            if (active) return
            active = true
        }
        callbacks.execute {
            while (true) {
                val next =
                    synchronized(this) {
                        pending.also {
                            pending = null
                            if (it == null) active = false
                        }
                    } ?: return@execute
                try {
                    listener.onState(next)
                } catch (_: Exception) {
                }
            }
        }
    }

    override fun close() {
        synchronized(this) {
            closed = true
            pending = null
        }
    }

    companion object {
        private val callbacks =
            Executors.newFixedThreadPool(2) { task ->
                Thread(task, "Nearcord route status").apply {
                    isDaemon =
                        true
                }
            }
    }
}
