package com.nearcord.sdk

import org.json.JSONArray
import org.json.JSONObject
import java.util.Collections
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executor

private val functionName = Regex("[a-z][a-z0-9_]{0,47}")

internal fun validLiveField(s: String) = functionName.matches(s) && s != "constructor"

internal fun checkedLiveText(
    s: String,
    limit: Int,
) = s.also {
    require(it.isNotBlank())
    checkText(it, limit)
}

enum class LiveCallOrigin { CODEX, APP }

enum class LiveCallState { RECEIVED, RUNNING, CANCELLING, SUCCEEDED, FAILED, CANCELLED, EXPIRED }

enum class LiveCallDelivery { NOT_APPLICABLE, PENDING, CONFIRMED, UNCONFIRMED }

/** Immutable metadata only. Use id for control. Only Codex issues turnId and callId. */
data class LiveCallStatus(
    val id: String,
    val sessionId: String,
    val name: String,
    val origin: LiveCallOrigin,
    val turnId: String?,
    val callId: String?,
    val state: LiveCallState,
    val delivery: LiveCallDelivery,
)

fun interface LiveCallListener {
    fun onCall(status: LiveCallStatus)
}

fun interface LiveResultListener {
    fun onResult(result: LiveFunctionResult)
}

/**
 * Choose a trusted phrase (up to 4,000 UTF-8 bytes) from a confirmed native result, or return null.
 * The first non-null phrase per Codex turn is submitted to Live. Runs off the UI thread.
 * In this mode steer text is also sent to Live as a developer instruction. Only steer with
 * trusted app instructions. The latest accepted correction is scoped to the entire turn.
 */
fun interface LiveFunctionSpeech {
    fun render(
        call: LiveCallStatus,
        result: LiveFunctionResult,
        correction: String?,
    ): String?
}

/** The same application handler can serve a native tool request or an explicit app action. */
class LiveFunctionCall internal constructor(
    val id: String,
    val sessionId: String,
    val threadId: String,
    val turnId: String?,
    val callId: String?,
    val name: String,
    val arguments: Map<String, String>,
    private val active: () -> Boolean,
    private val steerTurn: (String) -> Unit,
) {
    val origin = if (callId == null) LiveCallOrigin.APP else LiveCallOrigin.CODEX

    /** Check again before committing delayed work. A call that already ran is never rolled back. */
    val isCancelled: Boolean get() = !active()

    /** Submit a correction to the owning Codex turn. With functionSpeech, use trusted developer text only. */
    fun steer(text: String) {
        if (isCancelled) throw TurnCancelledException()
        steerTurn(checkedLiveText(text, 8192))
    }
}

class LiveFunctionResult private constructor(
    private val data: String?,
    val errorMessage: String?,
) {
    val success: Boolean get() = data != null

    /** A fresh copy of the value supplied by the handler. */
    val structuredContent: JSONObject? get() = data?.let { JSONObject(it) }

    internal fun json(): JSONObject =
        if (success) {
            JSONObject().put("success", true).put("structuredContent", structuredContent)
        } else {
            JSONObject().put("success", false).put("errorMessage", errorMessage)
        }

    companion object {
        @JvmStatic fun success(value: JSONObject) =
            LiveFunctionResult(
                snapshotSchema(value, 32 * 1024, allowEmpty = true),
                null,
            )

        @JvmStatic fun failure(message: String) = LiveFunctionResult(null, checkedLiveText(message, 1024))
    }
}

fun interface LiveFunctionHandler {
    /** Runs off the UI thread, serially by default. Treat arguments as untrusted. Check permissions and confirm side effects here. */
    fun invoke(call: LiveFunctionCall): LiveFunctionResult
}

/** Native calls only. RPC retries count in toolRequests, never twice in issued or handlerRuns. */
data class LiveFunctionDiagnostics(
    val userFinals: Int,
    val handoffs: Int,
    val emptyHandoffs: Int,
    val delegatedTurns: Int,
    val toolRequests: Int,
    val rejected: Int,
    val issued: Int,
    val handlerRuns: Int,
    val succeeded: Int,
    val failed: Int,
    val withdrawn: Int,
    val pending: Int,
)

/**
 * One catalog per Live session. Register before creating the thread. Enable and disable at any time.
 * Native calls and explicit app actions share the same concurrency limit.
 */
class LiveFunctions
    @JvmOverloads
    constructor(
        val maxConcurrentCalls: Int = 1,
        private val onError: (Exception) -> Unit = {},
    ) {
        init {
            require(maxConcurrentCalls in 1..8)
        }

        internal class Entry(
            val definition: JSONObject,
            val fields: Set<String>,
            var enabled: Boolean,
            val oncePerTurn: Boolean,
            val handler: LiveFunctionHandler,
        )

        private val entries = linkedMapOf<String, Entry>()

        @Volatile private var bound: LiveFunctionChannel? = null

        /**
         * All declared parameters are required strings. With oncePerTurn, the first native handler
         * start consumes this name for the entire Codex turn, even on failure or cancellation.
         * App actions are independent. Use a business operation ID for retries across turns.
         */
        @JvmOverloads @Synchronized
        fun register(
            name: String,
            description: String,
            parameters: Map<String, String> = emptyMap(),
            enabled: Boolean = true,
            oncePerTurn: Boolean = false,
            handler: LiveFunctionHandler,
        ) {
            check(bound == null) { "Register functions before starting Live" }
            require(entries.size < 32 && validLiveField(name) && name !in entries)
            require(parameters.size <= 16)
            val fields = JSONObject()
            for ((key, value) in parameters) {
                require(validLiveField(key))
                fields.put(key, checkedLiveText(value, 512))
            }
            val definition =
                JSONObject()
                    .put(
                        "name",
                        name,
                    ).put("description", checkedLiveText(description, 1024))
                    .put("parameters", fields)
            entries[name] = Entry(definition, parameters.keys.toSet(), enabled, oncePerTurn, handler)
        }

        /** Disabling prevents new invocations. It does not undo work that has already started. */
        @Synchronized fun disable(name: String) {
            entries.getValue(name).enabled = false
        }

        @Synchronized fun enable(name: String) {
            entries.getValue(name).enabled = true
        }

        @Synchronized fun isEnabled(name: String) = entries.getValue(name).enabled

        private val listeners = CopyOnWriteArrayList<Subscription>()

        private inner class Subscription(
            val listener: LiveCallListener,
        ) : AutoCloseable {
            @Volatile var open = true

            override fun close() {
                open = false
                listeners.remove(this)
            }
        }

        /** Updates are ordered and delivered off the UI thread. Close the subscription to unsubscribe. */
        fun observeCalls(listener: LiveCallListener): AutoCloseable = Subscription(listener).also { listeners.add(it) }

        val activeCalls: List<LiveCallStatus> get() = bound?.activeCalls.orEmpty()

        /** Returns true only for the first cancellation request. The handler may already have committed. */
        fun cancel(id: String): Boolean = bound?.cancel(id) == true

        /** Call off the UI thread. All siblings share the correction. With functionSpeech, use trusted developer text only. */
        @Throws(NearcordException::class)
        fun steer(
            id: String,
            text: String,
        ) = channel().steer(id, text)

        /** Run locally and return the new ID. Sending the result to Live is an explicit app decision. */
        @JvmOverloads
        @Throws(NearcordException::class)
        fun invoke(
            name: String,
            arguments: Map<String, String> = emptyMap(),
            onResult: LiveResultListener? = null,
        ): String {
            val channel = channel()
            val inputs = immutableArguments(arguments)
            require(
                synchronized(this) { entries[name]?.fields == inputs.keys },
            ) { "Unknown Live function or invalid arguments" }
            return channel.invoke(name, inputs, onResult)
        }

        private fun channel() = bound ?: throw NearcordException("No active voice call.", "live_inactive")

        /** One read from the active Bridge. No speech or tool data is returned. */
        @Throws(NearcordException::class)
        fun diagnostics(): LiveFunctionDiagnostics = channel().diagnostics()

        @Synchronized internal fun catalog(): JSONArray {
            require(entries.isNotEmpty())
            val data = JSONArray(entries.values.map { it.definition }).toString()
            require(data.toByteArray().size <= 32 * 1024)
            return JSONArray(data)
        }

        @Synchronized internal fun bind(channel: LiveFunctionChannel) {
            check(bound == null) { "This function catalog is already in use" }
            bound = channel
        }

        @Synchronized internal fun release(channel: LiveFunctionChannel) {
            if (bound === channel) bound = null
        }

        internal fun fail(e: Exception) {
            try {
                onError(e)
            } catch (_: Exception) {
                // Observers do not choose a tool result.
            }
        }

        internal fun publish(
            executor: Executor,
            status: LiveCallStatus,
        ) {
            if (listeners.isEmpty()) return
            val current = listeners.iterator()
            executor.execute {
                for (subscription in current) {
                    if (subscription.open) {
                        try {
                            subscription.listener.onCall(status)
                        } catch (e: Exception) {
                            fail(e)
                        }
                    }
                }
            }
        }

        @Synchronized internal fun resolve(
            owner: LiveFunctionChannel,
            call: LiveFunctionCall,
        ): Entry? {
            val entry = entries[call.name] ?: return null
            if (bound !== owner || !entry.enabled || entry.fields != call.arguments.keys) return null
            return entry
        }
    }

internal fun immutableArguments(arguments: Map<String, String>): Map<String, String> {
    require(arguments.size <= 16)
    val copy = LinkedHashMap(arguments)
    for ((key, value) in copy) {
        require(validLiveField(key))
        checkText(value, 4096)
    }
    require(JSONObject(copy).toString().toByteArray().size <= 24 * 1024)
    return Collections.unmodifiableMap(copy)
}
