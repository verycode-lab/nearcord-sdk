package com.nearcord.sdk

import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CancellationException
import java.util.concurrent.ExecutionException
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/** Implements the mobile application protocol on a pre-authenticated, replaceable channel. */
internal class TransportSessionClient
    @JvmOverloads
    constructor(
        private val transport: NearcordTransport,
        canOpenOnComputer: Boolean,
        access: AccessLevel?,
        forget: () -> Unit = {},
        canStreamGames: Boolean = false,
        private val deviceKind: DeviceKind? = null,
    ) {
        @Volatile var canOpenOnComputer = canOpenOnComputer
            private set

        @Volatile var canStreamGames = canStreamGames && deviceKind == DeviceKind.TV
            private set

        @Volatile var grantedAccess: AccessLevel? = access
            private set

        @Volatile var currentThreadId: String? = null
            private set

        @Volatile var eventListener: TurnEventListener? = null
        private val changes = ConnectionEvents(transport.connectionState)
        val connectionState get() = changes.state

        fun observeConnection(listener: ConnectionStateListener) = changes.subscribe(listener)

        private val turnLock = Any()
        private var grantRevision = 0L

        @Volatile private var open = true

        @Volatile private var revoked = false
        private val activeTurns = linkedMapOf<String, TextTurn<*>>()
        private val creationLock = Any()

        // With no selection a single operation is unambiguous. Never guess between siblings.
        private fun selectedTurn(): TextTurn<*>? {
            val selected = currentThreadId
            if (selected != null) return activeTurns[selected]
            return if (backgroundReviews.isEmpty()) activeTurns.values.singleOrNull() else null
        }

        private data class BackgroundReview(
            val thread: String,
            val clientTurnId: String,
            val cancellation: TextTurnCancellation,
        )

        private val backgroundReviews = linkedMapOf<String, BackgroundReview>()
        private val pendingInterrupts = mutableSetOf<String>()
        private var forgetPairing: (() -> Unit)? = forget
        private var connectionObserver: AutoCloseable? = null

        init {
            if (transport is AdaptiveRelayTransport) transport.prepareSessionCheck = ::prepareSessionCheck
            val observer =
                transport.observeConnection { state ->
                    if (state == ConnectionState.PAIRING_REVOKED) forgetRevoked() else changes.publish(state, 0)
                }
            synchronized(turnLock) { if (open) connectionObserver = observer else observer.close() }
        }

        fun cancelReview(threadId: String) {
            val thread = checkedThread(threadId)
            val known = synchronized(turnLock) { backgroundReviews.values.filter { it.thread == thread } }
            try {
                val reply = command("/v1/threads/$thread/interrupt", JSONObject().put("reviewOnly", true), 1024, 5000)
                if (reply.opt("interrupted") !=
                    true
                ) {
                    throw NearcordException("The computer did not confirm cancelling the review.", "invalid_response")
                }
            } catch (e: NearcordException) {
                if (e.code == "no_active_turn") {
                    synchronized(turnLock) {
                        known.forEach { backgroundReviews.remove(it.clientTurnId) }
                    }
                }
                throw e
            }
            synchronized(turnLock) { known.forEach { backgroundReviews.remove(it.clientTurnId) } }
        }

        fun cancelCurrentTurn() {
            cancelTurn(open)
        }

        fun cancelCurrentTurn(expected: TextTurnCancellation) {
            expected.requestCancellation()
            cancelTurn(open, expected)
        }

        fun captureCurrentTurnCancellation(): Runnable? =
            synchronized(turnLock) {
                if (!open) return null
                val turn = selectedTurn()
                if (turn != null) {
                    val id = turn.clientTurnId
                    val token = turn.cancellation
                    return Runnable { cancelTurn(open, token, id) }
                }
                val reviews = currentReviews()
                if (reviews.isEmpty()) null else Runnable { if (open) interruptReviews(reviews) }
            }

        private fun currentReviews(): List<BackgroundReview> {
            val reviews = backgroundReviews.values.toList()
            val selected = reviews.filter { it.thread == currentThreadId }
            if (selected.isNotEmpty()) return selected
            val first = reviews.firstOrNull() ?: return emptyList()
            return if (reviews.all { it.thread == first.thread }) reviews else emptyList()
        }

        private fun cancelTurn(
            interrupt: Boolean,
            expected: TextTurnCancellation? = null,
            id: String? = null,
        ) {
            val turn: TextTurn<*>?
            val thread: String?
            val reviews: List<BackgroundReview>
            synchronized(turnLock) {
                turn =
                    if (expected == null) {
                        selectedTurn()
                    } else {
                        activeTurns.values.singleOrNull {
                            expected === it.cancellation && (id == null || it.clientTurnId == id)
                        }
                    }
                if (turn != null) {
                    if (turn.cancelling) return
                    turn.cancelling = true
                    turn.interruptPending = true
                    turn.task.cancel(true)
                    thread = turn.thread
                    reviews = emptyList()
                } else {
                    thread = null
                    if (!interrupt) return
                    reviews =
                        if (expected == null) {
                            currentReviews()
                        } else {
                            backgroundReviews.values.filter {
                                expected === it.cancellation && (id == null || id == it.clientTurnId)
                            }
                        }
                }
            }
            if (turn == null) {
                interruptReviews(reviews)
                return
            }
            try {
                turn.signal.cancel()
                if (thread != null && interrupt && turn.signal.requestQueued != false) {
                    val delivered = bestEffortInterrupt(thread, turn.clientTurnId)
                    if (!delivered && turn.isReview) {
                        synchronized(turnLock) { rememberReview(thread, turn) }
                    } else if (delivered) {
                        synchronized(turnLock) { backgroundReviews.remove(turn.clientTurnId) }
                    }
                }
            } finally {
                synchronized(turnLock) {
                    turn.interruptPending = false
                    if (turn.finished) activeTurns.values.remove(turn)
                }
            }
        }

        private fun interruptReviews(reviews: List<BackgroundReview>) {
            for (review in reviews) {
                val id = review.clientTurnId
                val needed = synchronized(turnLock) { id in backgroundReviews && pendingInterrupts.add(id) }
                if (!needed) continue
                try {
                    if (!bestEffortInterrupt(review.thread, id)) return
                    synchronized(turnLock) { backgroundReviews.remove(id) }
                } finally {
                    synchronized(turnLock) { pendingInterrupts.remove(id) }
                }
            }
        }

        /** Called under turnLock so a concurrent Stop cannot lose its scoped retry. */
        private fun rememberReview(
            thread: String,
            turn: TextTurn<*>,
        ) {
            if (open) {
                backgroundReviews[turn.clientTurnId] =
                    BackgroundReview(thread, turn.clientTurnId, turn.cancellation)
            }
        }

        private fun retire(): (() -> Unit)? =
            synchronized(turnLock) {
                if (!open) return null
                open = false
                currentThreadId = null
                canOpenOnComputer = false
                canStreamGames = false
                grantedAccess = null
                connectionObserver?.close()
                connectionObserver = null
                forgetPairing.also { forgetPairing = null }
            }

        private fun cancelAll(interrupt: Boolean) {
            val snapshot = synchronized(turnLock) { activeTurns.values.toList() }
            snapshot.forEach { cancelTurn(interrupt, it.cancellation, it.clientTurnId) }
        }

        internal fun cancelLocalTurn() = cancelAll(false)

        fun detach() {
            retire() ?: return
            try {
                cancelLocalTurn()
            } finally {
                finishConnection(ConnectionState.DISCONNECTED)
            }
        }

        fun disconnect() {
            val forget = retire() ?: return
            try {
                forget()
            } finally {
                try {
                    cancelAll(true)
                } finally {
                    try {
                        bestEffort("/v1/disconnect")
                    } finally {
                        finishConnection(ConnectionState.DISCONNECTED)
                    }
                }
            }
        }

        private fun ensureOpen() {
            if (revoked) throw PairingRevokedException()
            if (!open) throw NearcordException("Connection closed.")
        }

        private inline fun <T> authenticated(action: () -> T): T {
            ensureOpen()
            try {
                return action()
            } catch (e: PairingRevokedException) {
                forgetRevoked()
                throw e
            }
        }

        private fun forgetRevoked() {
            val forget =
                synchronized(turnLock) {
                    if (!open) return
                    revoked = true
                    retire()
                } ?: return
            try {
                forget()
            } catch (_: NearcordException) {
                // A temporarily locked vault is rechecked on next restore.
            } finally {
                finishConnection(ConnectionState.PAIRING_REVOKED)
            }
        }

        private fun finishConnection(state: ConnectionState) {
            try {
                transport.close()
            } finally {
                changes.publish(state, Long.MAX_VALUE)
            }
        }

        /** A probe started before an access change cannot overwrite that newer decision. */
        private fun prepareSessionCheck(): (JSONObject) -> Unit {
            val revision = synchronized(turnLock) { grantRevision }
            return { response ->
                val caps = response.optJSONObject("capabilities")
                val openOnDesktop = caps?.opt("openOnComputer") as? Boolean
                if (response.opt("paired") != true ||
                    openOnDesktop == null
                ) {
                    throw NearcordException("Invalid pairing confirmation.")
                }
                val streamGames = deviceKind == DeviceKind.TV && caps.opt("gameStream") == true
                val access = grantedAccessBy(response)
                synchronized(turnLock) {
                    ensureOpen()
                    canOpenOnComputer = openOnDesktop
                    canStreamGames = streamGames
                    if (revision == grantRevision) grantedAccess = access
                }
            }
        }

        fun verifyPairing(): PairingStatus {
            for (attempt in 0..1) {
                try {
                    authenticated {
                        val apply = prepareSessionCheck()
                        apply(transport.requestJson("/v1/session", JSONObject(), 3000, 4096))
                    }
                    return PairingStatus.CONNECTED
                } catch (_: PairingRevokedException) {
                    return PairingStatus.REVOKED
                } catch (_: BridgeOfflineException) {
                    return PairingStatus.OFFLINE
                } catch (_: RelaySessionExpiredException) {
                    if (attempt == 1) return PairingStatus.OFFLINE
                } catch (e: NearcordException) {
                    if (e.code != null) throw e
                    return PairingStatus.OFFLINE
                }
            }
            return PairingStatus.OFFLINE
        }

        private fun selectThread(id: String) =
            synchronized(turnLock) {
                ensureOpen()
                currentThreadId = id
            }

        private fun bestEffort(path: String) {
            try {
                transport.requestJson(path, JSONObject(), 2500, 1024)
            } catch (
                _: PairingRevokedException,
            ) {
                forgetRevoked()
            } catch (_: Exception) {
                // Local cancellation and revocation also work offline.
            }
        }

        /** True when the failure came from transport/channel disruption rather than a terminal HTTP response from Bridge. */
        internal fun isTransportInterruption(e: NearcordException): Boolean {
            if (e.httpStatus != null) return false
            if (e is BridgeOfflineException) return true
            if (e is PairingRevokedException ||
                e is InvalidInvitationException ||
                e is AccessDeniedException ||
                e is AccessChangedException ||
                e is TurnCancelledException ||
                e is CodexAuthRequiredException ||
                e is CodexRateLimitedException ||
                e is UnsupportedMediaTypeException ||
                e is ModelUnsupportedException ||
                e is InteractionExpiredException ||
                e is InvalidInteractionResponseException ||
                e is RelayQuotaExceededException ||
                e is RelayAppUnauthorizedException
            ) {
                return false
            }
            return e.code == null || e.code in
                setOf(
                    "session_expired",
                    "handshake_failed",
                    "invalid_relay_certificate",
                    "relay_protocol_error",
                    "relay_closed",
                    "rate_limited",
                    "bridge_busy",
                    "busy",
                )
        }

        /** Keep a scoped Stop available after temporary transport or service failures. */
        private fun bestEffortInterrupt(
            thread: String,
            clientTurnId: String,
        ): Boolean =
            try {
                transport
                    .requestJson(
                        "/v1/threads/$thread/interrupt",
                        JSONObject().put("clientTurnId", clientTurnId),
                        2500,
                        1024,
                    ).opt("interrupted") == true
            } catch (_: PairingRevokedException) {
                forgetRevoked()
                true
            } catch (e: NearcordException) {
                e.httpStatus != 429 && e.httpStatus !in 500..599 && !isTransportInterruption(e)
            } catch (_: Exception) {
                false
            }

        @Throws(Exception::class)
        fun capabilities() = BridgeCapabilities.parse(command("/v1/capabilities", JSONObject(), 65536))

        private fun harnessRequest(harnessId: String?) =
            JSONObject().apply {
                if (harnessId != null) put("harnessId", harnessId.also(::checkHarnessId))
            }

        fun modelCatalog(harnessId: String?): ModelCatalog =
            ModelCatalog.parse(command("/v1/models", harnessRequest(harnessId), 512 * 1024, 15_000))

        /** Change access level for this paired installation. Upgrades wait for confirmation on the computer. */
        fun requestAccess(
            access: AccessLevel,
            onSas: ((String) -> Unit)?,
        ): AccessLevel {
            val upgrade = access != AccessLevel.CHAT && grantedAccess?.permits(access) != true
            val timeout = if (upgrade) 70_000 else 10_000
            val reply = authenticated { transport.requestAccess(access, timeout, if (upgrade) onSas else null) }
            val confirmed =
                AccessLevel.fromWire(reply.opt("access"))
                    ?: throw NearcordException("The computer did not confirm the new access level.")
            if (confirmed != access) throw NearcordException("The computer returned a different access level.")
            synchronized(turnLock) {
                ensureOpen()
                grantRevision++
                grantedAccess = confirmed
            }
            return confirmed
        }

        /** Recovery endpoint for pending interactive requests on a thread (optionally filtered to one `id`). */
        fun pendingInteractions(
            threadId: String,
            id: String? = null,
            cancel: TransportCancellation? = null,
        ): List<CodexInteraction> =
            authenticated {
                val path = "/v1/threads/${checkedThread(threadId)}/interactions"

                fun invalid(): Nothing = throw NearcordException("The computer returned an invalid list of Codex interactions.")

                fun checkId(value: String) {
                    try {
                        CodexInteraction.checkId(value)
                    } catch (_: IllegalArgumentException) {
                        invalid()
                    }
                }

                fun fetch(body: JSONObject) = transport.requestJson(path, body, 4000, 2 * 1024 * 1024, cancel)

                fun detail(id: String): List<CodexInteraction> {
                    checkId(id)
                    val query = JSONObject().put("id", id)
                    val json = StringBuilder()
                    repeat(512) {
                        val page = fetch(query)
                        if (!page.has("chunk")) {
                            val rows = CodexInteraction.list(page)
                            if (rows.any { it.id != id } || (json.isNotEmpty() && rows.isNotEmpty())) invalid()
                            return rows
                        }
                        val chunk = page.opt("chunk") as? String ?: invalid()
                        if (chunk.isEmpty() || chunk.length > 128 * 1024) invalid()
                        json.append(chunk)
                        if (page.opt("nextOffset") === JSONObject.NULL) {
                            val row =
                                try {
                                    JSONObject(json.toString())
                                } catch (_: org.json.JSONException) {
                                    invalid()
                                }
                            return listOf(CodexInteraction.parse(row).also { if (it.id != id) invalid() })
                        }
                        if (page.opt("nextOffset") != json.length) invalid()
                        query.put("offset", json.length)
                    }
                    invalid()
                }
                if (id != null) return@authenticated detail(id)
                val page = fetch(JSONObject())
                if (!page.has("ids")) return@authenticated CodexInteraction.list(page)
                val ids = page.optJSONArray("ids") ?: invalid()
                if (ids.length() > 16) invalid()
                val keys = (0 until ids.length()).map { (ids.opt(it) as? String ?: invalid()).also(::checkId) }
                if (keys.distinct().size != keys.size) invalid()
                keys.flatMap { detail(it) }
            }

        /** Respond to an active interactive Codex request (command, file_change, permissions, user_input, mcp_elicitation). */
        fun respondInteraction(
            threadId: String,
            id: String,
            response: InteractionResponse,
        ) {
            CodexInteraction.checkId(id)
            val body = response.toJson().put("id", id)
            val reply = command("/v1/threads/${checkedThread(threadId)}/interactions/respond", body, 1024, 8000)
            if (reply.opt("resolved") != true) throw NearcordException("The computer did not confirm the Codex interaction response.")
        }

        /** Inject steering instructions or attachments into an in-flight turn without cancelling it. */
        fun steerTurn(
            threadId: String,
            text: String?,
            attachments: List<Attachment> = emptyList(),
            inputItems: List<CodexInputItem> = emptyList(),
            expected: TextTurnCancellation? = null,
        ) {
            val body =
                try {
                    SendOptions(attachments = attachments, inputItems = inputItems).message(text, wantEvents = false)
                } catch (
                    _: IllegalArgumentException,
                ) {
                    throw NearcordException("Enter steering text up to 16 KiB or attach a file.")
                }
            synchronized(turnLock) {
                val turn = activeTurns[threadId]
                if (expected != null && (
                        turn == null || turn.cancellation !== expected || expected.isRequested ||
                            turn.cancelling || turn.finished || turn.task.isDone
                    )
                ) {
                    throw NearcordException("No active turn.", "no_active_turn")
                }
                turn?.let { body.put("clientTurnId", it.clientTurnId) }
            }
            val reply = command("/v1/threads/${checkedThread(threadId)}/steer", body, 1024, 30_000)
            if (reply.opt("steered") != true) throw NearcordException("The computer did not accept the steer request.")
        }

        fun listProjects(harnessId: String?): List<CodexProject> =
            CodexProject.list(command("/v1/projects", harnessRequest(harnessId), 256 * 1024, 15_000))

        fun collaborationModes(harnessId: String?): JSONArray =
            command("/v1/collaboration-modes", harnessRequest(harnessId), 256 * 1024, 15_000).optJSONArray("modes")
                ?: JSONArray()

        fun skills(harnessId: String?): JSONArray =
            command("/v1/skills", harnessRequest(harnessId), 512 * 1024, 15_000).optJSONArray("skills") ?: JSONArray()

        fun compactThread(threadId: String) {
            val reply = command("/v1/threads/${checkedThread(threadId)}/compact", JSONObject(), 1024, 30_000)
            if (reply.opt("compacted") != true) throw NearcordException("The computer did not confirm context compaction.")
        }

        fun startReview(
            threadId: String,
            instructions: String? = null,
            target: JSONObject? = null,
            onEvent: TurnEventListener? = null,
            cancellation: TextTurnCancellation = TextTurnCancellation(),
        ): JSONObject {
            val id = checkedThread(threadId)
            if (instructions != null && target != null) {
                throw NearcordException("Pass either instructions or target to startReview.")
            }
            instructions?.let {
                try {
                    checkText(it, 16384)
                } catch (_: IllegalArgumentException) {
                    throw NearcordException("Invalid review instructions.")
                }
            }
            val listener = onEvent ?: eventListener
            val turn = TextTurn<JSONObject>(cancellation, isReview = true)
            val body =
                JSONObject().put("clientTurnId", turn.clientTurnId).apply {
                    if (instructions != null) put("instructions", instructions)
                    if (target != null) put("target", JSONObject(target.toString()))
                    if (listener != null) put("events", true)
                }
            turn.checkAdmission()
            turn.prepare {
                turn.checkAdmission()
                synchronized(turnLock) {
                    turn.checkAdmission()
                    turn.thread = id
                }
                val reply =
                    try {
                        authenticated {
                            transport.requestJsonStream(
                                "/v1/threads/$id/review",
                                body,
                                300_000,
                                TextReply.MAX_LINE_BYTES,
                                null,
                                turn.signal,
                                if (listener == null) null else TurnEventListener(turn::publishEvent),
                            )
                        }
                    } catch (e: NearcordException) {
                        // If connectivity drops or a LAN channel closes mid-review, Bridge keeps the native
                        // review running in `busy`; retain the thread ID + token so Stop / `cancelCurrentTurn()`
                        // can still interrupt it after reconnect.
                        if (turn.signal.requestQueued != false && isTransportInterruption(e)) {
                            synchronized(turnLock) { if (!turn.cancelling) rememberReview(id, turn) }
                        }
                        throw e
                    }
                turn.check()
                if (reply.opt("started") != true) throw NearcordException("The computer did not confirm starting the review.")
                synchronized(turnLock) {
                    turn.check()
                    // If a non-streaming transport/mock returned immediately (`type != "done"`), the native review
                    // continues asynchronously on Bridge; track its thread so a subsequent `cancelCurrentTurn()`
                    // still sends `/interrupt`.
                    backgroundReviews.values.removeAll { it.thread == id }
                    if (reply.opt("type") != "done") rememberReview(id, turn)
                }
                reply
            }
            submitTurn(id, turn)
            return awaitTurn(id, turn, null, listener)
        }

        fun newThread(options: ThreadOptions): String = createThread(options).also(::selectThread)

        fun newBackgroundThread(options: ThreadOptions): String = createThread(options)

        private fun createThread(options: ThreadOptions): String =
            synchronized(creationLock) {
                authenticated {
                    val reply = transport.requestJson("/v1/threads", options.toJson(), 30_000, 1024)
                    if (reply.length() != (if (reply.has("access")) 2 else 1)) {
                        throw NearcordException("Invalid response format from the computer.")
                    }
                    if (reply.has("access") && AccessLevel.fromWire(reply.opt("access")) == null) {
                        throw NearcordException("Invalid response format from the computer.")
                    }
                    checkedThread(
                        reply.opt("threadId") as? String
                            ?: throw NearcordException("Invalid response format from the computer."),
                    )
                }
            }

        internal fun send(
            threadId: String,
            text: String?,
            options: SendOptions,
            onDelta: TextDeltaListener?,
            cancellation: TextTurnCancellation,
        ): String {
            val id = checkedThread(threadId)
            val listener = options.onEvent ?: eventListener
            val turn = messageTurn(id, text, options, onDelta, listener, cancellation)
            submitTurn(id, turn)
            return awaitTurn(id, turn, onDelta, listener)
        }

        internal fun startTurn(
            threadId: String,
            text: String?,
            options: SendOptions,
            onDelta: TextDeltaListener?,
            cancellation: TextTurnCancellation = TextTurnCancellation(),
        ): TurnHandle {
            val id = checkedThread(threadId)
            val listener = options.onEvent ?: eventListener
            val turn = messageTurn(id, text, options, onDelta, listener, cancellation)
            submitTurn(id, turn)
            return TurnHandle(this, id, turn).also { handle ->
                handle.consume { awaitTurn(id, turn, onDelta, listener) }
            }
        }

        private fun messageTurn(
            id: String,
            text: String?,
            options: SendOptions,
            onDelta: TextDeltaListener?,
            listener: TurnEventListener?,
            cancellation: TextTurnCancellation,
        ): TextTurn<String> {
            val turn = TextTurn<String>(cancellation)
            turn.checkAdmission()
            val stream = options.stream
            val wantEvents = stream && listener != null
            val body =
                try {
                    options.message(text, wantEvents).put("clientTurnId", turn.clientTurnId)
                } catch (
                    _: IllegalArgumentException,
                ) {
                    throw NearcordException("Enter a message up to 16 KiB or attach a file.")
                }
            turn.prepare {
                synchronized(turnLock) {
                    turn.checkAdmission()
                    turn.thread = id
                }
                val path = "/v1/threads/$id/messages"
                val reply =
                    authenticated {
                        if (stream) {
                            transport.requestNdjsonStream(
                                path,
                                body,
                                300_000,
                                if (onDelta == null) null else TextDeltaListener(turn::publish),
                                turn.signal,
                                if (listener == null) null else TurnEventListener(turn::publishEvent),
                            )
                        } else {
                            TextReply.requireSize(
                                singleString(
                                    transport.requestJson(path, body, 300_000, TextReply.MAX_LINE_BYTES, turn.signal),
                                    "reply",
                                ),
                            )
                        }
                    }
                turn.check()
                synchronized(turnLock) {
                    backgroundReviews.values.removeAll { it.thread == id }
                }
                TextReply.requireSize(reply)
            }
            return turn
        }

        private fun submitTurn(
            id: String,
            turn: TextTurn<*>,
        ) = synchronized(turnLock) {
            ensureOpen()
            turn.checkAdmission()
            if (id in activeTurns) throw NearcordException("Another request is already running in this thread.", "thread_busy")
            require(
                activeTurns.values.none {
                    it.cancellation === turn.cancellation
                },
            ) { "Each turn must use a distinct cancellation handle." }
            activeTurns[id] = turn
            try {
                textIo.execute(turn.task)
            } catch (_: RejectedExecutionException) {
                activeTurns.remove(id)
                throw NearcordException("Too many concurrent requests.", "too_many_requests")
            }
        }

        private fun <T> awaitTurn(
            id: String,
            turn: TextTurn<T>,
            onDelta: TextDeltaListener?,
            listener: TurnEventListener?,
        ): T {
            try {
                return turn.await(onDelta, listener)
            } catch (_: CancellationException) {
                throw TurnCancelledException()
            } catch (_: InterruptedException) {
                cancelTurn(open, turn.cancellation)
                Thread.currentThread().interrupt()
                throw TurnCancelledException()
            } catch (e: ExecutionException) {
                turn.check()
                throw (e.cause as? NearcordException ?: NearcordException("Failed to receive a response from the computer."))
            } finally {
                if (!turn.task.isDone) cancelTurn(open, turn.cancellation)
                synchronized(turnLock) {
                    turn.finished = true
                    if (!turn.interruptPending && activeTurns[id] === turn) activeTurns.remove(id)
                }
            }
        }

        private fun page(
            path: String,
            cursor: String?,
            limit: Int,
            harnessId: String? = null,
        ): JSONObject {
            val body = harnessRequest(harnessId).also { if (cursor != null) it.put("cursor", checkedCursor(cursor)) }
            return command(path, body, limit)
        }

        @Throws(NearcordException::class)
        @JvmOverloads
        fun listChats(
            cursor: String? = null,
            harnessId: String? = null,
        ) = parseChatList(page("/v1/threads/list", cursor, 512 * 1024, harnessId))

        @Throws(NearcordException::class)
        @JvmOverloads
        fun history(
            threadId: String,
            cursor: String? = null,
        ) = parseHistory(page("/v1/threads/" + checkedThread(threadId) + "/history", cursor, 8 * 1024 * 1024))

        @Throws(NearcordException::class)
        fun readImage(
            threadId: String,
            imageId: String,
        ): Attachment {
            val path = "/v1/threads/" + checkedThread(threadId) + "/image"
            val body = command(path, JSONObject().put("id", checkedImageId(imageId)), 12 * 1024 * 1024)
            return try {
                SdkOptions.downloadedImage(imageId, body)
            } catch (
                _: IllegalArgumentException,
            ) {
                throw NearcordException("The computer returned an invalid image.")
            }
        }

        @Throws(NearcordException::class)
        @JvmOverloads
        fun listWorkspaceFiles(
            threadId: String,
            prefix: String? = null,
            limit: Int? = null,
            includeHidden: Boolean = false,
        ): WorkspaceFileList {
            val route = "/v1/threads/${checkedThread(threadId)}/workspace/list"
            val body = JSONObject()
            if (prefix != null) body.put("prefix", checkedWorkspacePath(prefix, allowRoot = true))
            if (limit != null) body.put("limit", checkedWorkspaceLimit(limit))
            if (includeHidden) body.put("includeHidden", true)
            return parseWorkspaceList(command(route, body, 2 * 1024 * 1024), prefix, limit ?: 500)
        }

        @Throws(NearcordException::class)
        fun readWorkspaceFile(
            threadId: String,
            path: String,
        ): WorkspaceFile =
            downloadWorkspaceFile(threadId, path, null)
                ?: throw NearcordException("The computer did not return file content.")

        @Throws(NearcordException::class)
        fun readWorkspaceFileIfChanged(
            threadId: String,
            path: String,
            ifNoneMatchSha256: String,
        ): WorkspaceFile? = downloadWorkspaceFile(threadId, path, checkedWorkspaceDigest(ifNoneMatchSha256))

        private fun downloadWorkspaceFile(
            threadId: String,
            path: String,
            ifNoneMatch: String?,
        ): WorkspaceFile? {
            val route = "/v1/threads/${checkedThread(threadId)}/workspace/read"
            val body = JSONObject().put("path", checkedWorkspacePath(path))
            if (ifNoneMatch != null) body.put("ifNoneMatch", ifNoneMatch)
            return parseWorkspaceFile(command(route, body, 12 * 1024 * 1024), path, ifNoneMatch)
        }

        @Throws(NearcordException::class)
        fun openChat(threadId: String): ChatHistoryPage = history(threadId).also { selectThread(threadId) }

        @Throws(NearcordException::class)
        fun openOnComputer(threadId: String) {
            if (!canOpenOnComputer) throw NearcordException("Opening threads on the computer is unavailable.")
            val reply = page("/v1/threads/" + checkedThread(threadId) + "/open-on-computer", null, 1024)
            if (reply.opt("opened") != true) throw NearcordException("The computer did not confirm opening the thread.")
        }

        @Throws(NearcordException::class)
        fun startGameStream(request: GameStreamRequest): GameStreamSession {
            if (deviceKind != DeviceKind.TV) {
                throw NearcordException("Game streaming is available on Android TV only.", "game_stream_unavailable")
            }
            val reply = command("/v1/game-stream/start", request.toJson(), 256 * 1024, 30_000)
            return parseGameStreamSession(reply)
        }

        @Throws(NearcordException::class)
        fun stopGameStream(sessionId: String) {
            val clean = sessionId.trim()
            if (clean.isEmpty()) return
            try {
                command("/v1/game-stream/stop", JSONObject().put("sessionId", clean), 1024, 5_000)
            } catch (_: BridgeOfflineException) {
                // Best-effort cleanup if computer went offline.
            }
        }

        fun signageRequest(body: JSONObject): JSONObject {
            require(body.optString("action") in setOf("screen", "proof", "stageError"))
            return command("/v1/signage", body, 8 * 1024 * 1024)
        }

        private fun command(
            path: String,
            body: JSONObject,
            limit: Int = 1024,
            timeoutMs: Int = 30_000,
        ) = authenticated { transport.requestJson(path, body, timeoutMs, limit) }

        internal fun renameChat(
            threadId: String,
            title: String,
        ) {
            checkTitle(title)
            val reply = command("/v1/threads/${checkedThread(threadId)}/rename", JSONObject().put("title", title))
            if (reply.opt("renamed") != true) throw NearcordException("The computer did not confirm renaming the thread.")
        }

        internal fun archiveChat(threadId: String) {
            val reply = command("/v1/threads/${checkedThread(threadId)}/archive", JSONObject())
            if (reply.opt("archived") != true) throw NearcordException("The computer did not confirm archiving the thread.")
            synchronized(turnLock) { if (currentThreadId == threadId) currentThreadId = null }
        }

        internal fun voiceCatalog(harnessId: String?): VoiceCatalog {
            val reply = command("/v1/voices", harnessRequest(harnessId), 1024 * 1024)
            return try {
                SdkOptions.voiceCatalog(reply)
            } catch (
                _: IllegalArgumentException,
            ) {
                throw NearcordException("The computer returned an invalid voice catalog.")
            }
        }

        internal fun selectVoice(
            voice: String,
            harnessId: String?,
        ) {
            SdkOptions.checkVoice(voice)
            val reply = command("/v1/voices/select", harnessRequest(harnessId).put("voice", voice))
            if (reply.opt("currentVoice") != voice) throw NearcordException("The computer did not confirm selecting the voice.")
        }

        internal fun appendLiveText(
            sessionId: String,
            text: String,
            role: String,
        ) {
            val id = currentThreadId ?: throw NearcordException("Open a thread first.")
            val reply =
                command(
                    "/v1/threads/$id/live/text",
                    JSONObject().put("sessionId", sessionId).put("text", text).put("role", role),
                )
            if (reply.opt("appended") != true) throw NearcordException("The computer did not accept the Live voice instruction.")
        }

        internal fun speakLive(
            sessionId: String,
            text: String,
        ) {
            val id = currentThreadId ?: throw NearcordException("Open a thread first.")
            val reply =
                command("/v1/threads/$id/live/speech", JSONObject().put("sessionId", sessionId).put("text", text))
            if (reply.opt("requested") != true) throw NearcordException("The computer did not confirm the Live speech request.")
        }

        internal fun liveFunctionRequest(
            thread: String,
            action: String,
            payload: JSONObject,
            signal: TransportCancellation,
        ): JSONObject =
            authenticated {
                signal.check()
                if (currentThreadId != thread) throw TurnCancelledException()
                transport.requestJson("/v1/threads/$thread/live/$action", payload, 20_000, 48 * 1024, signal)
            }

        fun liveRequest(
            stop: Boolean,
            payload: JSONObject,
            signal: TransportCancellation? = null,
            functions: LiveFunctions? = null,
        ): JSONObject {
            if (currentThreadId == null && !stop) {
                newThread(
                    ThreadOptions(
                        mode = "voice",
                        access = if (functions == null) null else AccessLevel.CHAT,
                        liveFunctions = functions,
                    ),
                )
            }
            val id = currentThreadId ?: throw NearcordException("Open a thread first.")
            val path = "/v1/threads/$id" + if (stop) "/live/stop" else "/live"
            val limit = if (stop) 1024 * 1024 + 128 else 6 * 65536 + 128
            return authenticated { transport.requestJson(path, payload, 30_000, limit, signal) }
        }

        companion object {
            private val textIo =
                ThreadPoolExecutor(
                    0,
                    4,
                    30,
                    TimeUnit.SECONDS,
                    SynchronousQueue(),
                    { task -> Thread(task, "Nearcord text request").apply { isDaemon = true } },
                )
        }
    }

internal fun grantedAccessBy(reply: JSONObject): AccessLevel =
    AccessLevel.fromWire(reply.optJSONObject("capabilities")?.opt("access"))
        ?: throw NearcordException("The computer returned an invalid access level.")

private fun singleString(
    data: JSONObject,
    field: String,
): String {
    if (data.length() != 1) throw NearcordException("Invalid response format from the computer.")
    return data.opt(field) as? String ?: throw NearcordException("Invalid response format from the computer.")
}
