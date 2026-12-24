package com.nearcord.sdk

import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.TimeUnit

/** In-memory peer for the production LiveFunctionChannel. It never invokes a handler directly. */
internal class MockLive(
    val id: String,
    catalog: JSONArray?,
) {
    private val fields =
        catalog
            ?.elements()
            ?.map { it as JSONObject }
            ?.associate {
                it.getString("name") to
                    it
                        .getJSONObject("parameters")
                        .keys()
                        .asSequence()
                        .toSet()
            }.orEmpty()

    private class Call(
        val request: JSONObject,
        val deadline: Long,
    ) {
        val id = request.getString("id")
        val turn = request.getString("turnId")
        var issued = false
        var result: JSONObject? = null
        var withdrawn = false
        val pending get() = result == null && !withdrawn
    }

    private val lock = java.lang.Object()
    private var ended = false
    private val calls = linkedMapOf<String, Call>()
    private val lines = mutableListOf<LiveTranscriptLine>()
    private val steered = mutableListOf<String>()
    private var attempts = 0
    private var rejected = 0

    fun spoken() = synchronized(lock) { lines.filter { it.role == "assistant" }.map { it.text } }

    fun corrections() = synchronized(lock) { steered.toList() }

    fun result(requestId: String) =
        synchronized(lock) {
            calls.values
                .find { it.id == requestId }
                ?.result
                ?.let { JSONObject(it.toString()) }
        }

    fun enqueue(
        name: String,
        args: Map<String, String>,
        turnId: String,
        callId: String,
        remainingMs: Int,
    ): String =
        synchronized(lock) {
            if (ended) throw httpFailure(409, "live_inactive", true)
            attempts++

            fun reject(): Nothing {
                rejected++
                throw httpFailure(400, "invalid_live_function", true)
            }
            if (fields[name] != args.keys || remainingMs !in 0..45_000) reject()
            val arguments =
                try {
                    checkedLiveText(turnId, 256)
                    checkedLiveText(callId, 256)
                    JSONObject(immutableArguments(args))
                } catch (_: IllegalArgumentException) {
                    reject()
                }
            val prior = calls[callId]
            if (prior != null) {
                if (prior.turn != turnId || prior.request.opt("name") != name ||
                    !mockEqual(prior.request.opt("arguments"), arguments)
                ) {
                    reject()
                }
                return prior.id
            }
            expire()
            if (calls.size >= 256 || calls.values.count { it.pending } >= 8) reject()
            val key = UUID.randomUUID().toString()
            val request =
                JSONObject()
                    .put("id", key)
                    .put("name", name)
                    .put("arguments", arguments)
                    .put("turnId", turnId)
                    .put("callId", callId)
            calls[callId] = Call(request, System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(remainingMs.toLong()))
            lock.notifyAll()
            key
        }

    private fun expire() {
        val now = System.nanoTime()
        calls.values.forEach { if (it.pending && now >= it.deadline) it.withdrawn = true }
    }

    private fun poll(
        body: JSONObject,
        signal: TransportCancellation?,
    ): JSONObject {
        val running = body.getJSONArray("inFlight").elements()
        val limit = body.getInt("maxConcurrentCalls")
        val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        val registration = signal?.onCancel { synchronized(lock) { lock.notifyAll() } }
        try {
            while (true) {
                signal?.check()
                if (ended) throw httpFailure(409, "live_inactive", true)
                expire()
                val pending = calls.values.filter { it.pending }
                val closed = running.filter { key -> pending.none { it.id == key } }
                val call = if (running.size >= limit) null else pending.find { it.id !in running }
                val now = System.nanoTime()
                if (call != null || closed.isNotEmpty() || now >= until) {
                    val request =
                        call?.let {
                            it.issued = true
                            JSONObject(it.request.toString()).put(
                                "remainingMs",
                                TimeUnit.NANOSECONDS
                                    .toMillis(it.deadline - now)
                                    .toInt()
                                    .coerceAtLeast(0),
                            )
                        }
                    return JSONObject().put("request", request ?: JSONObject.NULL).put("closed", JSONArray(closed))
                }
                val wake = minOf(until, pending.minOfOrNull { it.deadline } ?: until)
                lock.wait(TimeUnit.NANOSECONDS.toMillis(wake - now).coerceAtLeast(1))
            }
        } finally {
            registration?.close()
        }
    }

    fun end() =
        synchronized(lock) {
            ended = true
            calls.values.forEach { if (it.pending) it.withdrawn = true }
            lock.notifyAll()
        }

    fun handle(
        action: String,
        body: JSONObject,
        signal: TransportCancellation?,
    ): JSONObject =
        synchronized(lock) {
            if (ended || id != body.opt("sessionId")) throw httpFailure(409, "live_inactive", true)
            signal?.check()
            expire()
            when (action) {
                "live/functions" -> {
                    poll(body, signal)
                }

                "live/functions/respond" -> {
                    val call = calls.values.find { it.id == body.opt("id") && it.issued && !it.withdrawn }
                    val response = body.getJSONObject("result")
                    val accepted = call != null && (call.result == null || mockEqual(call.result, response))
                    if (accepted) {
                        call!!.result = JSONObject(response.toString())
                        lock.notifyAll()
                    }
                    JSONObject().put("resolved", accepted)
                }

                "live/functions/diagnostics" -> {
                    val all = calls.values
                    val turns = all.map { it.turn }.distinct().size
                    JSONObject()
                        .put("userFinals", lines.count { it.role == "user" })
                        .put("handoffs", turns)
                        .put("emptyHandoffs", 0)
                        .put("delegatedTurns", turns)
                        .put("toolRequests", attempts)
                        .put("rejected", rejected)
                        .put("issued", all.count { it.issued })
                        .put("succeeded", all.count { it.result?.opt("success") == true })
                        .put("failed", all.count { it.result?.opt("success") == false })
                        .put("withdrawn", all.count { it.withdrawn })
                        .put("pending", all.count { it.pending })
                }

                "live/steer" -> {
                    if (calls.values.none {
                            it.id == body.opt("id") && it.pending && it.issued &&
                                it.turn == body.opt("expectedTurnId")
                        }
                    ) {
                        throw httpFailure(409, "no_active_turn", true)
                    }
                    steered.add(body.getString("text"))
                    JSONObject().put("steered", true)
                }

                "live/text", "live/speech" -> {
                    val speech = action == "live/speech"
                    val role = if (speech) "assistant" else body.getString("role")
                    if (role !=
                        "developer"
                    ) {
                        lines.add(LiveTranscriptLine(UUID.randomUUID().toString(), role, body.getString("text")))
                    }
                    JSONObject().put(if (speech) "requested" else "appended", true)
                }

                "live/stop" -> {
                    end()
                    val transcript =
                        JSONArray(lines.map { JSONObject().put("role", it.role).put("text", it.text).put("id", it.id) })
                    JSONObject().put("stopped", true).put("transcriptsComplete", true).put("transcripts", transcript)
                }

                else -> {
                    throw httpFailure(404, "not_found", true)
                }
            }
        }
}
