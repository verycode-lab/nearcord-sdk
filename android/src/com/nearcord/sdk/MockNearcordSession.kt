package com.nearcord.sdk

import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.TimeUnit

/** Input snapshot from the same serializers used by a paired session. */
class MockTurnRequest internal constructor(
    val threadId: String,
    val threadAccess: AccessLevel,
    val text: String,
    val attachments: List<Attachment>,
    val stream: Boolean,
    val options: JSONObject,
    val review: Boolean,
    val interactionResponses: Map<String, JSONObject>,
    private val cancelled: () -> Boolean,
    private val corrections: () -> List<JSONObject>,
) {
    val outputSchema get() = options.optJSONObject("outputSchema")
    val isCancelled get() = cancelled()

    /** Steers delivered while this fixture is working. */
    val steers get() = corrections()
}

fun interface MockTurnHandler {
    /** Runs on a turn worker, outside the session lock. Check isCancelled during long-running work. */
    fun handle(request: MockTurnRequest): MockTurnOutcome
}

data class MockTurnOutcome
    @JvmOverloads
    constructor(
        val reply: String,
        val updatedFiles: Map<String, ByteArray> = emptyMap(),
        val deletedPaths: List<String> = emptyList(),
        val events: List<TurnEvent> = emptyList(),
    )

/**
 * In-memory Bridge for previews, offline demos and tests. Use it anywhere a NearcordSession is required.
 * Live simulates signaling, transcripts and native functions. It never opens a microphone or a socket.
 * Pass null as liveAnswerSdp to exercise a peer without voice support.
 */
class MockNearcordSession private constructor(
    private val mock: MockTransport,
) : NearcordSession by PairedSession(TransportSessionClient(mock, false, mock.access)),
    AutoCloseable {
    @JvmOverloads
    constructor(
        access: AccessLevel = AccessLevel.CHAT,
        reply: String = "Hello from Nearcord!",
        workspaceFiles: Map<String, ByteArray> = emptyMap(),
        liveAnswerSdp: String? = "v=0\r\nm=audio 9 RTP/AVP 0\r\n",
        backgroundReviews: Boolean = false,
        turnHandler: MockTurnHandler? = null,
    ) : this(MockTransport(access, reply, workspaceFiles, liveAnswerSdp, backgroundReviews, turnHandler))

    /** Complete a review accepted with backgroundReviews enabled. Stale IDs never release newer work. */
    fun finishReview(
        threadId: String,
        turnId: String,
    ): Boolean = mock.finishReview(threadId, turnId)

    /** Queue a real interactive wait on the next full-agent turn. Nothing is auto-approved. */
    fun enqueueInteraction(
        threadId: String,
        kind: InteractionKind,
        data: JSONObject,
    ): String = mock.enqueue(threadId, kind, data)

    @JvmOverloads fun enqueueLiveFunctionCall(
        threadId: String,
        name: String,
        arguments: Map<String, String> = emptyMap(),
        turnId: String = "mock-live-turn",
        callId: String = UUID.randomUUID().toString(),
        remainingMs: Int = 30_000,
    ): String = mock.live(threadId).enqueue(name, arguments, turnId, callId, remainingMs)

    fun spokenLivePhrases(threadId: String) = mock.live(threadId, includeStopped = true).spoken()

    fun steeredLiveTexts(threadId: String) = mock.live(threadId, includeStopped = true).corrections()

    fun liveFunctionResult(
        threadId: String,
        requestId: String,
    ) = mock.live(threadId, includeStopped = true).result(requestId)

    fun setWorkspaceFile(
        threadId: String,
        path: String,
        data: ByteArray?,
    ) = mock.workspace(threadId) {
        if (data == null) update(emptyMap(), listOf(path)) else update(mapOf(path to data), emptyList())
    }

    fun readMockWorkspaceFiles(threadId: String): Map<String, ByteArray> = mock.workspace(threadId) { snapshot() }

    /** Exercise recovery or permanent revocation without changing any saved pairing. */
    fun setConnectionState(state: ConnectionState) = mock.change(state)

    override fun close() = detach()
}

private class MockTransport(
    initialAccess: AccessLevel,
    private val reply: String,
    files: Map<String, ByteArray>,
    private val sdp: String?,
    private val backgroundReviews: Boolean,
    private val handler: MockTurnHandler?,
) : NearcordTransport {
    private val lock = java.lang.Object()
    private val events = ConnectionEvents(ConnectionState.CONNECTED_RELAY)
    private val seed = MockWorkspace(files).snapshot()
    private val chats = linkedMapOf<String, Chat>()
    private var revision = 0L
    var access = initialAccess
        private set
    private var voice = "maple"

    private class Chat(
        val access: AccessLevel,
        var title: String,
        val functions: JSONArray?,
        val workspace: MockWorkspace,
    ) {
        var updated = System.currentTimeMillis() / 1000
        val messages = mutableListOf<ChatMessage>()
        val images = mutableMapOf<String, Attachment>()
        val queued = mutableListOf<CodexInteraction>()
        var active: Turn? = null
        var live: MockLive? = null
        var stopped: MockLive? = null
    }

    private class Turn(
        val id: String,
        val review: Boolean,
        val signal: TransportCancellation?,
    ) {
        val pending = linkedMapOf<String, CodexInteraction>()
        val responses = linkedMapOf<String, JSONObject>()
        val steers = mutableListOf<JSONObject>()
        var background = false

        @Volatile var cancelled = false

        fun cancelled() = cancelled || signal?.isCancelled == true

        fun check() {
            if (cancelled()) throw TurnCancelledException()
        }
    }

    override val connectionState get() = events.state

    override fun observeConnection(listener: ConnectionStateListener) = events.subscribe(listener)

    fun finishReview(
        threadId: String,
        turnId: String,
    ): Boolean =
        synchronized(lock) {
            val chat = chats[threadId] ?: return@synchronized false
            val turn = chat.active ?: return@synchronized false
            if (!turn.background || turn.id != turnId) return@synchronized false
            chat.active = null
            true
        }

    private fun stop(
        chat: Chat,
        keepReview: Boolean = false,
    ) {
        if (chat.active?.background == true) {
            if (!keepReview) chat.active = null
        } else {
            chat.active?.cancelled = true
        }
        if (!keepReview) chat.queued.clear()
        chat.live?.let {
            it.end()
            chat.stopped = it
        }
        chat.live = null
        lock.notifyAll()
    }

    fun change(state: ConnectionState) {
        val rev =
            synchronized(lock) {
                if (state !in setOf(ConnectionState.CONNECTED_LAN, ConnectionState.CONNECTED_RELAY)) {
                    val transient = state == ConnectionState.BRIDGE_OFFLINE || state == ConnectionState.RECONNECTING
                    chats.values.forEach { stop(it, keepReview = transient) }
                }
                ++revision
            }
        events.publish(state, rev)
    }

    override fun close() = change(ConnectionState.DISCONNECTED)

    private fun fail(
        status: Int,
        code: String,
    ): Nothing = throw httpFailure(status, code, true)

    private fun connected() {
        when (connectionState) {
            ConnectionState.CONNECTED_LAN, ConnectionState.CONNECTED_RELAY -> Unit
            ConnectionState.PAIRING_REVOKED -> throw PairingRevokedException()
            else -> throw BridgeOfflineException()
        }
    }

    private fun chat(id: String): Chat = chats[id] ?: fail(404, "not_found")

    private fun grant(required: AccessLevel) {
        if (!access.permits(required)) fail(403, "access_denied")
    }

    private fun full(chat: Chat) {
        if (chat.access != AccessLevel.FULL_AGENT) fail(403, "access_denied")
    }

    fun <T> workspace(
        id: String,
        action: MockWorkspace.() -> T,
    ): T =
        synchronized(lock) {
            connected()
            val chat = chat(id)
            grant(chat.access)
            if (chat.access == AccessLevel.CHAT) fail(403, "access_denied")
            chat.workspace.action()
        }

    fun enqueue(
        id: String,
        kind: InteractionKind,
        data: JSONObject,
    ): String =
        synchronized(lock) {
            connected()
            val chat = chat(id)
            grant(chat.access)
            full(chat)
            if (chat.active != null || chat.live != null || chat.queued.size >= 16) fail(409, "thread_busy")
            val key = UUID.randomUUID().toString()
            chat.queued.add(
                CodexInteraction(
                    key,
                    "mock-turn",
                    null,
                    kind,
                    System.currentTimeMillis() + 300_000,
                    mockOffer(kind, data),
                ),
            )
            key
        }

    fun live(
        id: String,
        includeStopped: Boolean = false,
    ): MockLive =
        synchronized(lock) {
            connected()
            val chat = chat(id)
            grant(chat.access)
            chat.live ?: chat.stopped?.takeIf { includeStopped } ?: fail(409, "live_inactive")
        }

    override fun requestAccess(
        access: AccessLevel,
        timeoutMs: Int,
        onSas: ((String) -> Unit)?,
    ): JSONObject {
        connected()
        if (synchronized(lock) { !this.access.permits(access) }) onSas?.invoke("123-456")
        return synchronized(lock) {
            connected()
            this.access = access
            chats.values.filterNot { access.permits(it.access) }.forEach { stop(it) }
            JSONObject().put("access", access.wireName)
        }
    }

    private fun capabilities(): JSONObject {
        val media =
            listOf(
                "image/jpeg",
                "image/png",
                "image/webp",
                "audio/wav",
                "audio/ogg",
                "audio/mpeg",
                "audio/mp4",
                "audio/m4a",
                "application/pdf",
                "application/json",
                "text/plain",
                "text/csv",
            )
        val enabled = sdp != null
        val caps =
            HarnessCapabilities(
                true,
                media,
                true,
                enabled,
                enabled,
                enabled,
                if (enabled) "openai-webrtc-sdp" else "none",
                true,
                true,
                AccessLevel.FULL_AGENT,
            )
        return BridgeCapabilities(
            2,
            "mock",
            "codex",
            listOf(HarnessDescriptor("codex", "Codex", "ready", true, caps)),
        ).toJson()
    }

    private fun create(body: JSONObject): JSONObject {
        val required = AccessLevel.fromWire(body.opt("access")) ?: access
        grant(required)
        if (body.has("cwd") && required != AccessLevel.FULL_AGENT) fail(403, "access_denied")
        if (sdp == null && (body.has("liveFunctions") || body.opt("mode") == "voice")) fail(501, "live_unavailable")
        val id = UUID.randomUUID().toString()
        chats[id] =
            Chat(
                required,
                body.optString("title", "Preview chat"),
                body.optJSONArray("liveFunctions"),
                MockWorkspace(if (required == AccessLevel.CHAT) emptyMap() else seed),
            )
        return JSONObject().put("threadId", id).put("access", required.wireName)
    }

    override fun requestJson(
        path: String,
        body: JSONObject,
        timeoutMs: Int,
        limitBytes: Int,
        cancelSignal: TransportCancellation?,
    ): JSONObject {
        connected()
        cancelSignal?.check()
        if (body.has("harnessId") && body.opt("harnessId") != "codex") fail(503, "harness_unavailable")
        if (path.endsWith("/messages") || path.endsWith("/review")) {
            return runTurn(path, body, timeoutMs, false, null, cancelSignal, null)
        }
        if (path.contains("/live/")) {
            val id = path.removePrefix("/v1/threads/").substringBefore('/')
            val channel = live(id)
            val action = path.substringAfter("/$id/")
            val result = channel.handle(action, body, cancelSignal)
            if (action == "live/stop") {
                synchronized(lock) {
                    chats[id]?.takeIf { it.live === channel }?.let {
                        it.stopped = channel
                        it.live = null
                    }
                }
            }
            return result
        }
        return synchronized(lock) {
            connected()
            val out = JSONObject()
            when (path) {
                "/v1/session" -> {
                    out.put("paired", true).put(
                        "capabilities",
                        JSONObject()
                            .put(
                                "openOnComputer",
                                false,
                            ).put("gameStream", false)
                            .put("access", access.wireName),
                    )
                }

                "/v1/disconnect" -> {
                    out.put("disconnected", true)
                }

                "/v1/capabilities" -> {
                    capabilities()
                }

                "/v1/models" -> {
                    ModelCatalog(
                        listOf(
                            TextModel(
                                "mock",
                                "Preview",
                                listOf("medium"),
                                "medium",
                                true,
                                listOf("text", "image", "audio"),
                            ),
                        ),
                        TextModelDefaults("mock", "medium"),
                    ).toJson()
                }

                "/v1/projects", "/v1/skills" -> {
                    grant(AccessLevel.FULL_AGENT)
                    out.put(path.substringAfterLast('/'), JSONArray())
                }

                "/v1/collaboration-modes" -> {
                    out.put("modes", JSONArray())
                }

                "/v1/voices" -> {
                    out.put("currentVoice", voice).put(
                        "voices",
                        JSONArray(
                            listOf(
                                JSONObject().put("voice", "maple").put("name", "Maple"),
                                JSONObject().put("voice", "juniper").put("name", "Juniper"),
                            ),
                        ),
                    )
                }

                "/v1/voices/select" -> {
                    if (body.opt("voice") !in listOf("maple", "juniper")) fail(400, "invalid_voice")
                    voice = body.getString("voice")
                    out.put("currentVoice", voice)
                }

                "/v1/threads" -> {
                    create(body)
                }

                "/v1/threads/list" -> {
                    ChatListPage(
                        chats
                            .map { (id, value) -> ChatSummary(id, value.title, value.updated) }
                            .sortedByDescending { it.updatedAt },
                        null,
                    ).toJson()
                }

                else -> {
                    val route = path.removePrefix("/v1/threads/")
                    requestThread(route.substringBefore('/'), route.substringAfter('/'), body)
                }
            }
        }
    }

    private fun requestThread(
        id: String,
        action: String,
        body: JSONObject,
    ): JSONObject {
        val chat = chat(id)
        val out = JSONObject()
        when (action) {
            "history" -> {
                return ChatHistoryPage(chat.messages, null, chat.access).toJson()
            }

            "rename" -> {
                chat.title = body.getString("title")
                return out.put("renamed", true)
            }

            "archive" -> {
                stop(chat)
                chats.remove(id)
                return out.put("archived", true)
            }

            "image" -> {
                val image = chat.images[body.getString("id")] ?: fail(404, "not_found")
                return out.put("mediaType", image.mediaType).put("data", image.toJson().getString("data"))
            }

            "open-on-computer" -> {
                fail(501, "open_unavailable")
            }
        }
        grant(chat.access)
        val turn = chat.active
        return when (action) {
            "compact" -> {
                out.put("compacted", true)
            }

            "workspace/read" -> {
                workspace(id) { read(body) }
            }

            "workspace/list" -> {
                workspace(id) { list(body) }
            }

            "interrupt", "steer" -> {
                if (turn == null || turn.cancelled() || (body.opt("reviewOnly") == true && !turn.review) ||
                    (body.has("clientTurnId") && body.opt("clientTurnId") != turn.id)
                ) {
                    fail(409, "no_active_turn")
                }
                if (action == "interrupt") {
                    turn.cancelled = true
                    if (turn.background) chat.active = null
                    lock.notifyAll()
                    out.put("interrupted", true)
                } else {
                    if (body.has("inputItems")) full(chat)
                    turn.steers.add(JSONObject(body.toString()))
                    out.put("steered", true)
                }
            }

            "interactions" -> {
                full(chat)
                val requests =
                    turn
                        ?.pending
                        ?.values
                        .orEmpty()
                        .filter { !body.has("id") || it.id == body.opt("id") }
                out.put("interactions", JSONArray(requests.map { it.toJson() }))
            }

            "interactions/respond" -> {
                full(chat)
                val key = body.getString("id")
                val request = turn?.pending?.get(key) ?: fail(409, "interaction_expired")
                if (turn.cancelled() ||
                    request.expiresAt <= System.currentTimeMillis()
                ) {
                    fail(409, "interaction_expired")
                }
                if (!mockAccepts(request, body)) fail(400, "invalid_interaction_response")
                turn.responses[key] = JSONObject(body.toString())
                turn.pending.remove(key)
                lock.notifyAll()
                out.put("resolved", true)
            }

            "live" -> {
                if (sdp == null) fail(501, "live_unavailable")
                if (chat.live != null || turn != null) fail(409, "thread_busy")
                val functions = body.optJSONArray("liveFunctions")
                if (functions != null) {
                    fun normalized(list: JSONArray?) =
                        list?.let {
                            JSONArray(it.elements().sortedBy { row -> (row as JSONObject).getString("name") })
                        }
                    if (!mockEqual(
                            normalized(chat.functions),
                            normalized(functions),
                        )
                    ) {
                        fail(409, "live_catalog_mismatch")
                    }
                }
                chat.live = MockLive(body.getString("sessionId"), functions)
                chat.stopped = null
                out.put("sdp", sdp)
            }

            else -> {
                fail(404, "not_found")
            }
        }
    }

    override fun requestNdjsonStream(
        path: String,
        body: JSONObject,
        timeoutMs: Int,
        onDelta: TextDeltaListener?,
        cancelSignal: TransportCancellation?,
        onEvent: TurnEventListener?,
    ): String = runTurn(path, body, timeoutMs, true, onDelta, cancelSignal, onEvent).getString("reply")

    override fun requestJsonStream(
        path: String,
        body: JSONObject,
        timeoutMs: Int,
        limitBytes: Int,
        onDelta: TextDeltaListener?,
        cancelSignal: TransportCancellation?,
        onEvent: TurnEventListener?,
    ) = runTurn(path, body, timeoutMs, true, onDelta, cancelSignal, onEvent)

    private fun runTurn(
        path: String,
        body: JSONObject,
        timeoutMs: Int,
        stream: Boolean,
        onDelta: TextDeltaListener?,
        signal: TransportCancellation?,
        listener: TurnEventListener?,
    ): JSONObject {
        val threadId = path.removePrefix("/v1/threads/").substringBefore('/')
        val turn = Turn(body.getString("clientTurnId"), path.endsWith("/review"), signal)
        val requests =
            synchronized(lock) {
                connected()
                val chat = chat(threadId)
                grant(chat.access)
                if (turn.review || body.has("inputItems") || body.has("collaborationMode")) full(chat)
                if (chat.active != null || chat.live != null) fail(409, "thread_busy")
                if (body.has("outputSchema") &&
                    handler == null
                ) {
                    throw NearcordException("Supply a turn handler", "mock_fixture_required")
                }
                turn.check()
                chat.active = turn
                chat.queued.map { it.copy(turnId = turn.id, expiresAt = System.currentTimeMillis() + 300_000) }.also {
                    chat.queued.clear()
                    it.forEach { request -> turn.pending[request.id] = request }
                }
            }
        val registration = signal?.onCancel { synchronized(lock) { lock.notifyAll() } }
        try {
            listener?.onEvent(TurnEvent.TurnStarted(turn.id))
            requests.forEach {
                listener?.onEvent(
                    TurnEvent.InteractionRequested(it.copy(data = JSONObject(it.data.toString()))),
                )
            }
            val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs.toLong())
            synchronized(lock) {
                while (turn.pending.isNotEmpty()) {
                    turn.check()
                    val ms =
                        minOf(
                            TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime()),
                            turn.pending.values.minOf { it.expiresAt } - System.currentTimeMillis(),
                        )
                    if (ms <= 0) fail(409, "interaction_expired")
                    lock.wait(ms)
                }
                turn.check()
            }
            requests.forEach { listener?.onEvent(TurnEvent.InteractionResolved(it.id, "answered")) }
            if (turn.review && backgroundReviews) {
                synchronized(lock) {
                    turn.check()
                    connected()
                    val chat = chat(threadId)
                    grant(chat.access)
                    // The native job now belongs to Bridge, independently of this request's signal.
                    chat.active = Turn(turn.id, true, null).apply { background = true }
                }
                return JSONObject().put("started", true).put("reviewThreadId", threadId).put("turnId", turn.id)
            }
            val files = body.optJSONArray("attachments")?.let(SdkOptions::attachments).orEmpty()
            val options = JSONObject()
            for (key in body.keys()) {
                if (key !in
                    setOf("clientTurnId", "text", "attachments")
                ) {
                    options.put(key, body.opt(key))
                }
            }
            val request =
                MockTurnRequest(
                    threadId,
                    synchronized(lock) { chat(threadId).access },
                    body.optString("text", ""),
                    files,
                    stream,
                    JSONObject(options.toString()),
                    turn.review,
                    turn.responses.toMap(),
                    { turn.cancelled() },
                ) {
                    synchronized(lock) { turn.steers.map { JSONObject(it.toString()) } }
                }
            val result = handler?.handle(request) ?: MockTurnOutcome(reply)
            turn.check()
            val text = TextReply.requireSize(result.reply)
            if (body.has("outputSchema")) {
                try {
                    AttachmentJson(text).validate()
                } catch (
                    _: IllegalArgumentException,
                ) {
                    throw NearcordException("Expected a JSON reply", "invalid_structured_output")
                }
            }
            val assistant = UUID.randomUUID().toString()
            for (event in result.events) {
                turn.check()
                listener?.onEvent(event)
            }
            if (stream && !turn.review && text.isNotEmpty()) {
                onDelta?.onDelta(text)
                listener?.onEvent(TurnEvent.MessageDelta(assistant, text))
            }
            synchronized(lock) {
                turn.check()
                connected()
                val chat = chat(threadId)
                grant(chat.access)
                if (result.updatedFiles.isNotEmpty() || result.deletedPaths.isNotEmpty()) {
                    workspace(threadId) { update(result.updatedFiles, result.deletedPaths) }
                }
                if (!turn.review) {
                    val photos =
                        files.filter { it.mediaType.startsWith("image/") }.map { image ->
                            val suffix =
                                if (image.mediaType ==
                                    "image/jpeg"
                                ) {
                                    "jpg"
                                } else {
                                    image.mediaType.substringAfter('/')
                                }
                            val key = UUID.randomUUID().toString() + "." + suffix
                            chat.images[key] = image
                            key
                        }
                    val items =
                        body
                            .optJSONArray(
                                "inputItems",
                            )?.elements()
                            ?.map { CodexInputItem.fromJson(it as JSONObject) }
                            .orEmpty()
                    chat.messages.add(
                        ChatMessage(
                            UUID.randomUUID().toString(),
                            "user",
                            request.text,
                            photos.size,
                            photos,
                            files.count { it.mediaType.startsWith("audio/") },
                            items,
                        ),
                    )
                    chat.messages.add(ChatMessage(assistant, "assistant", text))
                    chat.updated = System.currentTimeMillis() / 1000
                }
                return JSONObject().put("reply", text).apply {
                    if (turn.review) {
                        put(
                            "type",
                            "done",
                        ).put("started", true).put("reviewThreadId", threadId).put("turnId", turn.id)
                    }
                }
            }
        } finally {
            registration?.close()
            synchronized(lock) { chats[threadId]?.takeIf { it.active === turn }?.active = null }
        }
    }
}
