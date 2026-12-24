package com.nearcord.sdk

import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/** One poll per session. Handler work and observer notifications never run on the poller. */
internal class LiveFunctionChannel(
    private val catalog: LiveFunctions,
    private val client: TransportSessionClient,
    private val sessionId: String,
    private val speech: LiveFunctionSpeech?,
    private val connected: () -> Boolean,
) : AutoCloseable {
    private val signal = TransportCancellation()
    private val stopped = AtomicBoolean()
    val handlerRuns = AtomicInteger()
    private val lock = Any()
    private val calls = linkedMapOf<String, Operation>()
    private val completed = linkedMapOf<String, Completion>()
    private val invoked = mutableSetOf<Pair<String, String>>()
    private val handlers =
        ThreadPoolExecutor(
            catalog.maxConcurrentCalls,
            catalog.maxConcurrentCalls,
            0L,
            TimeUnit.MILLISECONDS,
            LinkedBlockingQueue(),
        ) { task ->
            Thread(task, "Nearcord Live handler").apply { isDaemon = true }
        }

    // Reply delivery and its network retries must not hold an application execution slot.
    private val replies =
        Executors.newFixedThreadPool(catalog.maxConcurrentCalls) { task ->
            Thread(task, "Nearcord Live replies").apply { isDaemon = true }
        }
    private val notifications =
        Executors.newSingleThreadExecutor { task ->
            Thread(task, "Nearcord Live updates").apply { isDaemon = true }
        }
    private val voice =
        speech?.let {
            Executors.newSingleThreadExecutor { task -> Thread(task, "Nearcord Live speech").apply { isDaemon = true } }
        }

    @Volatile private var currentTurn: SpeechTurn? = null
    private var pollStarted = 0L

    @Volatile private var connection: AutoCloseable? = null

    @Volatile private lateinit var worker: Thread
    private lateinit var threadId: String

    fun start(thread: String) {
        threadId = thread
        // A terminal disconnect can arrive while a long poll or a developer handler is blocked.
        val observer =
            client.observeConnection { state ->
                if (state == ConnectionState.DISCONNECTED || state == ConnectionState.PAIRING_REVOKED) close()
            }
        connection = observer
        if (stopped.get()) {
            observer.close() // observeConnection may deliver the terminal state synchronously.
            throw NearcordException("Connection closed.", "live_inactive")
        }
        worker = Thread(::run, "Nearcord Live functions").apply { isDaemon = true }
        worker.start()
    }

    private fun active() =
        ::worker.isInitialized && !stopped.get() && !signal.isCancelled && connected() &&
            client.currentThreadId == threadId &&
            client.connectionState !in setOf(ConnectionState.DISCONNECTED, ConnectionState.PAIRING_REVOKED)

    fun diagnostics(): LiveFunctionDiagnostics {
        if (!active()) {
            throw NearcordException("No active voice call.", "live_inactive")
        }
        val data = send("functions/diagnostics", retry = false)
        if (!active()) throw TurnCancelledException()

        fun invalid(): Nothing = throw NearcordException("Invalid Live voice diagnostics counters.", "invalid_response")
        if (data.length() != 11) invalid()

        fun count(key: String) =
            (data.opt(key) as? Int)?.takeIf { it >= 0 }
                ?: invalid()
        return LiveFunctionDiagnostics(
            count("userFinals"),
            count("handoffs"),
            count("emptyHandoffs"),
            count("delegatedTurns"),
            count("toolRequests"),
            count("rejected"),
            count("issued"),
            handlerRuns.get(),
            count("succeeded"),
            count("failed"),
            count("withdrawn"),
            count("pending"),
        )
    }

    private fun send(
        action: String,
        body: JSONObject = JSONObject(),
        retry: Boolean = true,
    ): JSONObject {
        var attempts = 0
        while (active()) {
            try {
                if (action == "functions") pollStarted = System.nanoTime()
                return client.liveFunctionRequest(threadId, action, body.put("sessionId", sessionId), signal)
            } catch (e: NearcordException) {
                if (!retry || !client.isTransportInterruption(e) || attempts >= 4) throw e
                Thread.sleep(200L shl attempts++)
            }
        }
        throw TurnCancelledException()
    }

    private data class Request(
        val id: String,
        val name: String,
        val arguments: Map<String, String>,
        val turnId: String? = null,
        val callId: String? = null,
    )

    private class Completion(
        val request: Request,
        val result: LiveFunctionResult,
        var status: LiveCallStatus,
        val canSpeak: Boolean,
    )

    val activeCalls: List<LiveCallStatus> get() = synchronized(lock) { calls.values.map { it.status } }

    fun invoke(
        name: String,
        arguments: Map<String, String>,
        listener: LiveResultListener?,
    ): String {
        val request = Request(UUID.randomUUID().toString(), name, arguments)
        synchronized(lock) {
            if (!active()) throw NearcordException("No active voice call.", "live_inactive")
            if (calls.values.count { it.request.callId == null } >= 8) {
                throw NearcordException("Too many concurrent app calls.", "live_busy")
            }
            submit(Operation(request, null, listener))
        }
        return request.id
    }

    fun cancel(id: String): Boolean = synchronized(lock) { calls[id]?.cancel() == true }

    fun steer(
        id: String,
        text: String,
    ) {
        val current =
            synchronized(lock) { calls[id]?.takeIf { it.status.state == LiveCallState.RUNNING } }
                ?: throw NearcordException("No active function call.", "no_active_turn")
        current.call.steer(text)
    }

    // Only the poller owns pollStarted. Include the last round trip so the local deadline
    // can be earlier than Bridge's, but never later.
    private fun run() {
        try {
            while (active()) {
                val inFlight =
                    synchronized(lock) {
                        calls.values.filter { it.request.callId != null && !it.closed }.map { it.request.id }
                    }
                val response =
                    send(
                        "functions",
                        JSONObject()
                            .put("inFlight", JSONArray(inFlight))
                            .put("maxConcurrentCalls", catalog.maxConcurrentCalls),
                    )
                if (!active()) return
                require(response.has("request") && response.length() == if (response.has("closed")) 2 else 1)
                if (response.has("closed")) {
                    val closed = response.getJSONArray("closed")
                    require(closed.length() <= inFlight.size)
                    for (i in 0 until closed.length()) {
                        val id = closed.getString(i)
                        require(id in inFlight)
                        synchronized(lock) { calls[id]?.withdraw() }
                    }
                }
                if (!response.isNull("request")) receive(response.getJSONObject("request"))
            }
        } catch (e: Exception) {
            if (active()) catalog.fail(e)
        } finally {
            close()
        }
    }

    private fun receive(data: JSONObject) {
        require(data.length() == 6)
        val args = data.getJSONObject("arguments")
        val request =
            Request(
                checkedLiveText(data.getString("id"), 64),
                data.getString("name").also { require(validLiveField(it)) },
                immutableArguments(args.keys().asSequence().associateWith { requireNotNull(args.opt(it) as? String) }),
                checkedLiveText(data.getString("turnId"), 256),
                checkedLiveText(data.getString("callId"), 256),
            )
        val remaining = requireNotNull(data.opt("remainingMs") as? Int)
        require(remaining in 0..45_000)
        val deadline = pollStarted + TimeUnit.MILLISECONDS.toNanos(remaining.toLong())
        val prior =
            synchronized(lock) {
                if (!active()) return
                val previous = completed[request.callId]
                if (previous != null) {
                    check(previous.request == request) { "Conflicting function request" }
                    previous
                } else {
                    val running = calls.values.firstOrNull { it.request.callId == request.callId }
                    if (running != null) {
                        check(running.request == request) { "Conflicting function request" }
                        return
                    }
                    check(completed.size < 256 && completed.values.none { it.request.id == request.id })
                    if (speech != null && currentTurn?.id != request.turnId) {
                        currentTurn = SpeechTurn(checkNotNull(request.turnId))
                    }
                    submit(Operation(request, deadline, null))
                    return
                }
            }
        deliver(prior)
    }

    // A redelivery can confirm an earlier uncertain result. Never downgrade a confirmed one.
    private fun deliver(entry: Completion) {
        val confirmed =
            try {
                val reply =
                    send(
                        "functions/respond",
                        JSONObject().put("id", entry.request.id).put("result", entry.result.json()),
                    )
                require(reply.length() == 1 && reply.opt("resolved") is Boolean)
                reply.getBoolean("resolved").also { if (!it && active()) catalog.fail(InteractionExpiredException()) }
            } catch (e: Exception) {
                if (active()) catalog.fail(e)
                false
            }
        synchronized(lock) {
            val delivery = if (confirmed) LiveCallDelivery.CONFIRMED else LiveCallDelivery.UNCONFIRMED
            if (entry.status.delivery != LiveCallDelivery.CONFIRMED && entry.status.delivery != delivery &&
                !notifications.isShutdown
            ) {
                entry.status = entry.status.copy(delivery = delivery)
                catalog.publish(notifications, entry.status)
                if (confirmed && entry.canSpeak && active()) voice?.execute { speak(entry) }
            }
            calls[entry.request.id]?.retire()
        }
    }

    // Never hold the operation lock across RPCs or application rendering. Each turn has its
    // own ordering boundary so a late confirmation cannot speak into a newer turn.
    private class SpeechTurn(
        val id: String,
    ) {
        var correction: String? = null
        var synced = true
        var claimed = false
    }

    private fun steer(
        request: Request,
        text: String,
        allowed: () -> Boolean,
    ) {
        val id = request.turnId ?: throw NearcordException("App-triggered call has no Codex turn.", "no_active_turn")

        fun submit() {
            if (!allowed()) throw TurnCancelledException()
            val reply =
                send(
                    "steer",
                    JSONObject()
                        .put("id", request.id)
                        .put("expectedTurnId", id)
                        .put("text", text),
                    retry = false,
                )
            if (reply.opt("steered") != true) throw NearcordException("Steer request was not accepted.", "no_active_turn")
        }
        if (speech == null) return submit()
        val turn = currentTurn?.takeIf { it.id == id } ?: throw TurnCancelledException()
        synchronized(turn) {
            if (turn !== currentTurn) throw TurnCancelledException()
            turn.synced = false
            submit()
            turn.correction = text
            turn.synced = true
        }
    }

    private fun speak(entry: Completion) {
        val turn = currentTurn?.takeIf { it.id == entry.request.turnId } ?: return

        fun eligible() = active() && currentTurn === turn && turn.synced && !turn.claimed
        try {
            val correction =
                synchronized(turn) {
                    if (!eligible()) return
                    turn.correction
                }
            val text = speech?.render(entry.status, entry.result, correction) ?: return
            // Codex v3 truncates standalone speech at 1,000 estimated tokens (4 UTF-8 bytes each).
            checkedLiveText(text, 4_000)
            synchronized(turn) {
                if (!eligible() || turn.correction != correction) return
                // Claim before either append. A lost acknowledgement must never replay speech.
                turn.claimed = true
            }
            // Live can answer a standalone instruction. Send it only with a selected result.
            if (correction != null) {
                val context = JSONObject().put("role", "developer").put("text", correction)
                if (send("text", context, retry = false).opt("appended") != true) {
                    throw NearcordException("Live steer update was not acknowledged.", "invalid_response")
                }
                synchronized(turn) {
                    if (!turn.synced || turn.correction != correction) return
                }
            }
            if (turn !== currentTurn || !active()) return
            val reply = send("speech", JSONObject().put("text", text), retry = false)
            if (reply.opt("requested") !=
                true
            ) {
                throw NearcordException("Live speech request was not acknowledged.", "invalid_response")
            }
        } catch (e: Exception) {
            if (active()) catalog.fail(e)
        }
    }

    private fun submit(operation: Operation) {
        val id = operation.request.id
        check(!calls.containsKey(id)) { "Conflicting Live request ID" }
        calls[id] = operation
        catalog.publish(notifications, operation.status)
        operation.enqueue()
    }

    // All transitions and worker ownership are protected by lock. Never call app code or RPCs under it.
    private inner class Operation(
        val request: Request,
        val deadline: Long?,
        val listener: LiveResultListener?,
    ) : Runnable {
        private var runner: Thread? = null
        private var timer: ScheduledFuture<*>? = null
        private var cancelled = false
        private var finished = false
        var closed = false
            private set

        private fun expired() = deadline != null && System.nanoTime() - deadline >= 0

        private fun open() = !finished && !cancelled && !expired() && active()

        val call =
            LiveFunctionCall(
                request.id,
                sessionId,
                threadId,
                request.turnId,
                request.callId,
                request.name,
                request.arguments,
                { synchronized(lock) { open() } },
            ) { text ->
                steer(request, text) { synchronized(lock) { open() } }
            }
        var status =
            LiveCallStatus(
                request.id,
                sessionId,
                request.name,
                call.origin,
                request.turnId,
                request.callId,
                LiveCallState.RECEIVED,
                if (request.callId ==
                    null
                ) {
                    LiveCallDelivery.NOT_APPLICABLE
                } else {
                    LiveCallDelivery.PENDING
                },
            )
            private set

        private fun update(
            state: LiveCallState,
            delivery: LiveCallDelivery = status.delivery,
        ) {
            status = status.copy(state = state, delivery = delivery)
            catalog.publish(notifications, status)
        }

        fun enqueue() {
            if (deadline != null) {
                timer =
                    RelayIo.timer.schedule(
                        { synchronized(lock) { cancel() } },
                        deadline - System.nanoTime(),
                        TimeUnit.NANOSECONDS,
                    )
            }
            handlers.execute(this)
        }

        fun withdraw() {
            closed = true
            cancel()
        }

        fun cancel(): Boolean {
            if (cancelled || finished) return false
            cancelled = true
            val thread = runner
            if (thread == null) {
                handlers.remove(this)
                finish(null)
            } else {
                update(LiveCallState.CANCELLING)
                thread.interrupt()
            }
            return true
        }

        override fun run() {
            val handler =
                synchronized(lock) {
                    if (finished) return
                    if (!open()) return finish(null)
                    val selected =
                        catalog.resolve(this@LiveFunctionChannel, call)
                            ?: return finish(LiveFunctionResult.failure("Function disabled or arguments invalid"))
                    val turn = request.turnId
                    if (turn != null && selected.oncePerTurn && !invoked.add(turn to request.name)) {
                        return finish(LiveFunctionResult.failure("Already invoked in this turn. Do not retry."))
                    }
                    runner = Thread.currentThread()
                    if (request.callId != null) handlerRuns.incrementAndGet()
                    update(LiveCallState.RUNNING)
                    selected.handler
                }
            val result =
                try {
                    handler.invoke(call)
                } catch (e: Exception) {
                    if (!call.isCancelled) catalog.fail(e)
                    null
                }
            synchronized(lock) { finish(result) }
        }

        private fun finish(result: LiveFunctionResult?) {
            timer?.cancel(false)
            val fromHandler = runner != null && result != null
            runner = null
            finished = true
            // The handler may have committed just before cancellation. Preserve its actual success.
            val state =
                when {
                    result?.success == true -> LiveCallState.SUCCEEDED
                    expired() -> LiveCallState.EXPIRED
                    cancelled || !active() -> LiveCallState.CANCELLED
                    else -> LiveCallState.FAILED
                }
            val outcome =
                when (state) {
                    LiveCallState.CANCELLED -> {
                        LiveFunctionResult.failure("Application call cancelled. Do not retry automatically.")
                    }

                    LiveCallState.EXPIRED -> {
                        LiveFunctionResult.failure("Application request expired. Do not retry automatically.")
                    }

                    else -> {
                        result
                            ?: LiveFunctionResult.failure(
                                "The application could not confirm the result. Do not retry automatically.",
                            )
                    }
                }
            if (request.callId == null) {
                update(state)
                if (listener != null) {
                    notifications.execute {
                        try {
                            listener.onResult(outcome)
                        } catch (e: Exception) {
                            catalog.fail(e)
                        }
                    }
                }
                retire()
                return
            }
            val deliverable = !closed && active()
            update(state, if (deliverable) LiveCallDelivery.PENDING else LiveCallDelivery.UNCONFIRMED)
            val entry = Completion(request, outcome, status, fromHandler && !cancelled && !expired() && deliverable)
            completed[request.callId] = entry
            if (deliverable) replies.execute { deliver(entry) } else retire()
        }

        fun retire() {
            calls.remove(request.id)
            if (stopped.get() && calls.isEmpty()) notifications.shutdown()
        }
    }

    override fun close() {
        if (!stopped.compareAndSet(false, true)) return
        connection?.close()
        signal.cancel()
        if (::worker.isInitialized && Thread.currentThread() !== worker) worker.interrupt()
        synchronized(lock) {
            calls.values.toList().forEach { it.withdraw() }
            handlers.shutdown()
            replies.shutdown()
            voice?.shutdown()
            if (calls.isEmpty()) notifications.shutdown()
        }
        catalog.release(this)
    }
}
