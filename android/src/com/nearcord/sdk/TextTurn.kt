package com.nearcord.sdk

import java.util.ArrayDeque
import java.util.concurrent.Callable
import java.util.concurrent.FutureTask

/** One handle per submitted text turn. It can be created before the SDK worker begins sending. */
class TextTurnCancellation {
    @Volatile var isRequested: Boolean = false
        private set

    /** Marks a queued turn immediately. Call session.cancelCurrentTurn(this) on a worker to stop active I/O. */
    fun requestCancellation() {
        isRequested = true
    }
}

/** Bridges blocking transport I/O to the SDK caller. Only that caller invokes its delta & event listeners. */
internal class TextTurn<T>(
    val cancellation: TextTurnCancellation,
    val isReview: Boolean = false,
) {
    val clientTurnId =
        java.util.UUID
            .randomUUID()
            .toString()

    @Volatile var cancelling = false
    lateinit var task: FutureTask<T>
        private set
    val signal = TransportCancellation()
    var thread: String? = null
    var finished = false
    var interruptPending = false

    private val monitor = Object()

    private sealed class Event {
        data class Text(
            val delta: String,
        ) : Event()

        data class Turn(
            val event: TurnEvent,
        ) : Event()
    }

    private val events = ArrayDeque<Event>()

    fun prepare(request: () -> T) {
        task =
            object : FutureTask<T>(Callable(request)) {
                override fun done() {
                    synchronized(monitor) { monitor.notifyAll() }
                }
            }
    }

    fun check() {
        if (cancelling) throw TurnCancelledException()
    }

    fun checkAdmission() {
        check()
        if (cancellation.isRequested) throw TurnCancelledException()
    }

    fun publish(text: String) = enqueue(Event.Text(text))

    fun publishEvent(event: TurnEvent) = enqueue(Event.Turn(event))

    private fun enqueue(event: Event) {
        synchronized(monitor) {
            while (events.size >= 64 && !task.isDone) {
                check()
                monitor.wait()
            }
            check()
            if (!task.isDone) events.addLast(event)
            monitor.notifyAll()
        }
    }

    fun await(
        listener: TextDeltaListener?,
        eventListener: TurnEventListener?,
    ): T {
        while (true) {
            val event =
                synchronized(monitor) {
                    while (events.isEmpty() && !task.isDone) monitor.wait()
                    check()
                    events.pollFirst().also { monitor.notifyAll() }
                } ?: break
            when (event) {
                is Event.Text -> listener?.onDelta(event.delta)
                is Event.Turn -> eventListener?.onEvent(event.event)
            }
        }
        return task.get()
    }
}
