package com.nearcord.sdk

import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import com.nearcord.proto.NearcordProto as P

internal fun invalidRelayFrame(): Nothing =
    throw NearcordException("Invalid Relay response format.", "relay_protocol_error")

internal fun relayText(bytes: ByteArray): String =
    Charsets.UTF_8
        .newDecoder()
        .decode(ByteBuffer.wrap(bytes))
        .toString()

internal fun relayJson(bytes: ByteArray): JSONObject {
    val tokens = JSONTokener(relayText(bytes))
    val obj = tokens.nextValue() as? JSONObject ?: invalidRelayFrame()
    if (tokens.nextClean() != '\u0000') invalidRelayFrame()
    return obj
}

/** One ordered HTTP-equivalent reply. Supports interleaved UTF-8 text deltas and structured JSON TurnEvents. */
internal class RelayMuxReply(
    val id: Int,
    val streaming: Boolean,
    private val limit: Int,
    private val authenticated: Boolean,
    var deadlineNanos: Long = Long.MAX_VALUE,
    val maxDeadlineNanos: Long = Long.MAX_VALUE,
) {
    var startedRequest = false
    var done = false
        private set
    var error: NearcordException? = null
    private val body = ByteArrayOutputStream()
    private var status = 0
    private var streamStarted = false
    private var streamEnding = false
    private var deltaBytes = 0
    private val deltas = StringBuilder()
    private val eventPart = ByteArrayOutputStream()

    private enum class Priority { OUTPUT, LIFECYCLE, CLOSED_INTERACTION, PENDING_INTERACTION }

    private class QueuedEvent(
        val event: TurnEvent,
        val bytes: Int,
        var priority: Priority,
    )

    private val events = ArrayList<QueuedEvent>()
    private var queuedBytes = 0
    private var omittedCount = 0L
    private var gapIndex = Int.MAX_VALUE
    private var gapType = ""
    private var recoverInteractions = false

    fun takeDeltas(): String = deltas.toString().also { deltas.setLength(0) }

    fun takeEvents(): List<TurnEvent> {
        if (events.isEmpty() && omittedCount == 0L) return emptyList()
        val batch = events.mapTo(ArrayList<TurnEvent>(events.size + 1)) { it.event }
        if (omittedCount > 0) {
            val payload =
                JSONObject()
                    .put("source", "android_sdk")
                    .put("reason", "backpressure")
                    .put("eventType", gapType)
                    .put("count", omittedCount)
            if (recoverInteractions) payload.put("recoverPendingInteractions", true)
            batch.add(gapIndex, TurnEvent.Warning("nearcord_event_omitted", payload))
            omittedCount = 0
            gapIndex = Int.MAX_VALUE
            recoverInteractions = false
        }
        events.clear()
        queuedBytes = 0
        return batch
    }

    fun accept(frame: P.DecodedMuxFrame) {
        if (done || error != null) return
        when (frame.msgType) {
            P.MSG_STREAM_START -> {
                if (!streaming || streamStarted || status != 0 || frame.meta !in 200..599) invalidRelayFrame()
                streamStarted = true
            }

            P.MSG_STREAM_DELTA -> {
                if (!streamStarted || status != 0) invalidRelayFrame()
                when (frame.meta) {
                    0 -> {
                        deltaBytes += frame.body.size
                        if (deltaBytes > TextReply.MAX_BYTES) tooLarge()
                        deltas.append(relayText(frame.body))
                    }

                    STREAM_EVENT_SINGLE -> {
                        if (eventPart.size() > 0 || frame.body.size > MAX_EVENT_BYTES) invalidRelayFrame()
                        enqueueEvent(frame.body)
                    }

                    STREAM_EVENT_PART -> {
                        if (eventPart.size() + frame.body.size > MAX_EVENT_BYTES) tooLarge()
                        eventPart.write(frame.body)
                    }

                    STREAM_EVENT_END -> {
                        if (eventPart.size() + frame.body.size > MAX_EVENT_BYTES) tooLarge()
                        eventPart.write(frame.body)
                        val bytes = eventPart.toByteArray()
                        eventPart.reset()
                        enqueueEvent(bytes)
                    }

                    else -> {
                        invalidRelayFrame()
                    }
                }
            }

            P.MSG_STREAM_END, P.MSG_RESP_HEAD -> {
                streamEnding = frame.msgType == P.MSG_STREAM_END
                if (status != 0 || (streamEnding && !streaming) || (!streamEnding && streamStarted) ||
                    frame.meta and 0x7c00 != 0
                ) {
                    invalidRelayFrame()
                }
                status = frame.meta and 1023
                if (status !in 200..599) invalidRelayFrame()
                append(frame.body, frame.meta and 0x8000 != 0)
            }

            P.MSG_RESP_BODY -> {
                if (status == 0 || frame.meta !in listOf(0, P.FLAG_END_OF_BODY)) invalidRelayFrame()
                append(frame.body, frame.meta == P.FLAG_END_OF_BODY)
            }

            else -> {
                invalidRelayFrame()
            }
        }
    }

    private fun enqueueEvent(bytes: ByteArray) {
        val json =
            try {
                relayJson(bytes)
            } catch (_: Exception) {
                invalidRelayFrame()
            }
        val event = TurnEvent.parse(json)
        if (event is TurnEvent.InteractionRequested || event is TurnEvent.InteractionResolved) {
            // Give the user the full 5-minute interaction window even if the prompt arrives late in the turn.
            val extended = System.nanoTime() + INTERACTION_EXTENSION_NANOS
            if (extended > deadlineNanos) {
                deadlineNanos = minOf(maxDeadlineNanos, extended)
            }
        }
        val priority = priorityOf(event)
        if (event is TurnEvent.InteractionResolved) {
            // A resolved prompt may yield space to a newer prompt still awaiting the user's decision.
            events
                .firstOrNull {
                    (it.event as? TurnEvent.InteractionRequested)?.interaction?.id == event.id
                }?.priority = Priority.CLOSED_INTERACTION
        }
        if (events.size >= MAX_QUEUED_EVENTS || queuedBytes + bytes.size > MAX_QUEUED_EVENT_BYTES) {
            if (!makeRoom(priority, bytes.size)) {
                recordOmission(events.size, event)
                return
            }
        }
        events.add(QueuedEvent(event, bytes.size, priority))
        queuedBytes += bytes.size
    }

    private fun makeRoom(
        priority: Priority,
        incomingBytes: Int,
    ): Boolean {
        if (priority == Priority.OUTPUT) return false
        val evict = ArrayList<Int>()
        var freedBytes = 0
        // Discard output first. Keep the existing batch intact if the incoming event cannot fit.
        for (rank in Priority.values()) {
            if (rank > priority || (rank == priority && rank != Priority.CLOSED_INTERACTION)) break
            for (index in events.indices) {
                val entry = events[index]
                if (entry.priority != rank) continue
                evict.add(index)
                freedBytes += entry.bytes
                if (queuedBytes - freedBytes + incomingBytes <= MAX_QUEUED_EVENT_BYTES) {
                    evict.sortDescending()
                    for (removeAt in evict) {
                        val removed = events.removeAt(removeAt)
                        recordOmission(removeAt, removed.event)
                    }
                    queuedBytes -= freedBytes
                    return true
                }
            }
        }
        return false
    }

    private fun recordOmission(
        index: Int,
        event: TurnEvent,
    ) {
        omittedCount++
        if (index < gapIndex) {
            gapIndex = index
            gapType = event.type
        }
        if (event is TurnEvent.InteractionRequested || event is TurnEvent.InteractionResolved) {
            recoverInteractions = true
        }
    }

    private fun priorityOf(event: TurnEvent): Priority =
        when (event) {
            is TurnEvent.InteractionRequested -> Priority.PENDING_INTERACTION

            is TurnEvent.InteractionResolved -> Priority.CLOSED_INTERACTION

            is TurnEvent.TurnStarted,
            is TurnEvent.ItemStarted,
            is TurnEvent.ItemCompleted,
            is TurnEvent.PlanUpdated,
            is TurnEvent.PatchUpdated,
            is TurnEvent.DiffUpdated,
            is TurnEvent.ModelRerouted,
            is TurnEvent.AutoApprovalReview,
            is TurnEvent.HookEvent,
            is TurnEvent.Warning,
            -> Priority.LIFECYCLE

            else -> Priority.OUTPUT
        }

    private fun append(
        bytes: ByteArray,
        end: Boolean,
    ) {
        if (bytes.size > limit - body.size()) tooLarge()
        body.write(bytes)
        done = end
    }

    fun finish(requestPath: String): JSONObject {
        if (!done) invalidRelayFrame()
        val json =
            if (body.size() == 0 && status >= 400) {
                JSONObject()
            } else {
                try {
                    relayJson(body.toByteArray())
                } catch (_: Exception) {
                    invalidRelayFrame()
                }
            }
        if (status !in 200..299 || (streamEnding && json.opt("type") == "error")) {
            val code = json.opt(if (streamEnding) "code" else "error") as? String
            throw httpFailure(status, code, authenticated, json.opt("mediaType") as? String, requestPath)
        }
        if (streamEnding &&
            (json.opt("type") != "done" || (json.opt("reply") !is String && json.opt("started") != true))
        ) {
            invalidRelayFrame()
        }
        return json
    }

    private fun tooLarge(): Nothing = throw NearcordException("Response from the computer is too large.")

    companion object {
        private const val STREAM_EVENT_SINGLE = 1
        private const val STREAM_EVENT_PART = 2
        private const val STREAM_EVENT_END = 3
        private const val MAX_EVENT_BYTES = 256 * 1024
        private const val MAX_QUEUED_EVENTS = 512

        // Bridge permits up to 16 simultaneous approvals per turn, each up to MAX_EVENT_BYTES.
        private const val MAX_QUEUED_EVENT_BYTES = 16 * MAX_EVENT_BYTES
        private const val INTERACTION_EXTENSION_NANOS = 330_000_000_000L
    }
}
