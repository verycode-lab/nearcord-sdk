package com.nearcord.sdk

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicBoolean

enum class PairingStatus { CONNECTED, OFFLINE, REVOKED }

/** Receives incremental text on the calling worker before send returns the authoritative reply. */
fun interface TextDeltaListener {
    fun onDelta(text: String)
}

/** A pairing with one selected chat. Serialize selection and voice lifecycle on a worker.
 * Independent chat turns can run concurrently. */
interface NearcordSession {
    val connectionState: ConnectionState

    fun observeConnection(listener: ConnectionStateListener): AutoCloseable

    /** The chat selected by [newThread] or [openChat]. Reading history or sending text keeps this selection. */
    val currentThreadId: String?

    /** Live call which is starting, active, or awaiting confirmation that it stopped. */
    val activeLiveSessionId: String?
    val canOpenOnComputer: Boolean

    /** Android TV only. True when the paired computer supports NCST2 game streaming over LAN TCP. */
    val canStreamGames: Boolean

    /** Access level verified by the paired computer. Null until restored credentials have been checked. */
    val grantedAccess: AccessLevel?

    /**
     * Request a new access level for this paired installation.
     * Downgrades apply immediately; upgrades wait for explicit confirmation on the computer.
     */
    @Throws(NearcordException::class)
    fun requestAccess(access: AccessLevel): AccessLevel = requestAccess(access, null)

    /** For an upgrade, display this channel's six-digit SAS for comparison with Desktop. */
    @Throws(NearcordException::class)
    fun requestAccess(
        access: AccessLevel,
        onSas: ((String) -> Unit)?,
    ): AccessLevel

    @Throws(NearcordException::class)
    fun listChats(
        cursor: String? = null,
        harnessId: String? = null,
    ): ChatListPage

    /** Read this chat's history without selecting it. */
    @Throws(NearcordException::class)
    fun history(
        threadId: String,
        cursor: String? = null,
    ): ChatHistoryPage

    /** Read a Bridge-managed photo referenced by a message in this chat. */
    @Throws(NearcordException::class)
    fun readImage(
        threadId: String,
        imageId: String,
    ): Attachment

    /** List regular files under a workspace-relative directory without changing the selected chat. */
    @Throws(NearcordException::class)
    fun listWorkspaceFiles(
        threadId: String,
        prefix: String? = null,
        limit: Int? = null,
        includeHidden: Boolean = false,
    ): WorkspaceFileList

    // Kotlin does not generate @JvmOverloads for interface methods.
    @Throws(NearcordException::class)
    fun listWorkspaceFiles(threadId: String) = listWorkspaceFiles(threadId, null, null, false)

    @Throws(NearcordException::class)
    fun listWorkspaceFiles(
        threadId: String,
        prefix: String?,
    ) = listWorkspaceFiles(threadId, prefix, null, false)

    @Throws(NearcordException::class)
    fun listWorkspaceFiles(
        threadId: String,
        prefix: String?,
        limit: Int?,
    ) = listWorkspaceFiles(threadId, prefix, limit, false)

    /** Read a regular file of up to 8 MiB from this WORKSPACE or FULL_AGENT thread. */
    @Throws(NearcordException::class)
    fun readWorkspaceFile(
        threadId: String,
        path: String,
    ): WorkspaceFile

    /** Return null if the current content matches the supplied lowercase SHA-256 digest. */
    @Throws(NearcordException::class)
    fun readWorkspaceFileIfChanged(
        threadId: String,
        path: String,
        ifNoneMatchSha256: String,
    ): WorkspaceFile?

    /** Select only after the computer confirms access to the first page. */
    @Throws(NearcordException::class)
    fun openChat(threadId: String): ChatHistoryPage

    @Throws(NearcordException::class)
    fun openOnComputer(threadId: String)

    /** Start a Mac-GPU authenticated AES-GCM 1080p60 game stream for a preset or WORKSPACE thread. */
    @Throws(NearcordException::class)
    fun startGameStream(request: GameStreamRequest): GameStreamSession

    /** Stop an active Mac-GPU game stream cleanly on the paired computer. */
    @Throws(NearcordException::class)
    fun stopGameStream(sessionId: String)

    @Throws(NearcordException::class)
    fun capabilities(): BridgeCapabilities

    /** Session-wide listener for real-time structured Codex events. A per-turn `SendOptions.onEvent` overrides it. */
    var eventListener: TurnEventListener?

    /** Reconnect recovery endpoint listing currently pending interactive Codex requests on a thread. */
    @Throws(NearcordException::class)
    fun pendingInteractions(threadId: String): List<CodexInteraction>

    /** Fetch a single pending interactive Codex request by ID (avoids 2 MiB queue limits when multiple large prompts are queued). */
    @Throws(NearcordException::class)
    fun pendingInteractions(
        threadId: String,
        id: String?,
    ): List<CodexInteraction>

    /** Answer or decide a pending interactive Codex request. Safe to call concurrently with `send()`. */
    @Throws(NearcordException::class)
    fun respondInteraction(
        threadId: String,
        id: String,
        response: InteractionResponse,
    )

    /** Steer an in-flight turn with additional text or attachments without interrupting it. */
    @Throws(NearcordException::class)
    fun steerTurn(
        threadId: String,
        text: String?,
        attachments: List<Attachment> = emptyList(),
    ) = steerTurn(threadId, text, attachments, emptyList())

    fun steerTurn(
        threadId: String,
        text: String?,
        attachments: List<Attachment> = emptyList(),
        inputItems: List<CodexInputItem>,
    )

    /** List Codex projects/roots on the computer (requires `FULL_AGENT`). */
    @Throws(NearcordException::class)
    fun listProjects(harnessId: String? = null): List<CodexProject>

    /** List Codex collaboration modes available on the computer. */
    @Throws(NearcordException::class)
    fun collaborationModes(harnessId: String? = null): JSONArray

    /** List Codex skills available on the computer (requires `FULL_AGENT`). */
    @Throws(NearcordException::class)
    fun skills(harnessId: String? = null): JSONArray

    /** Trigger context compaction on an existing thread. */
    @Throws(NearcordException::class)
    fun compactThread(threadId: String)

    /** Start a native Codex code review on a `FULL_AGENT` thread (streams live events and supports `cancelCurrentTurn`). */
    @Throws(NearcordException::class)
    fun startReview(
        threadId: String,
        instructions: String? = null,
        target: JSONObject? = null,
    ): JSONObject

    /** Start a native Codex code review with per-turn event listener and cancellation handle. */
    @Throws(NearcordException::class)
    fun startReview(
        threadId: String,
        instructions: String?,
        target: JSONObject?,
        onEvent: TurnEventListener?,
        cancellation: TextTurnCancellation,
    ): JSONObject

    @Throws(NearcordException::class)
    fun modelCatalog(harnessId: String? = null): ModelCatalog

    @Throws(NearcordException::class)
    fun newThread(options: ThreadOptions = ThreadOptions()): String

    /** Create a chat without changing the selection, including during a voice call. */
    @Throws(NearcordException::class)
    fun newBackgroundThread(options: ThreadOptions = ThreadOptions()): String

    /** Submit immediately. Event and delta listeners run on this turn's own worker. */
    @Throws(NearcordException::class)
    fun startTurn(
        threadId: String,
        text: String?,
        options: SendOptions = SendOptions(),
        onDelta: TextDeltaListener? = null,
    ): TurnHandle

    @Throws(NearcordException::class)
    fun renameChat(
        threadId: String,
        title: String,
    )

    @Throws(NearcordException::class)
    fun archiveChat(threadId: String)

    /** Send to this exact chat without changing the selected chat. [newThread] creates a chat explicitly. */
    @Throws(NearcordException::class)
    fun send(
        threadId: String,
        text: String?,
        options: SendOptions = SendOptions(),
        onDelta: TextDeltaListener? = null,
        cancellation: TextTurnCancellation = TextTurnCancellation(),
    ): String

    @Throws(NearcordException::class)
    fun startLive(
        sessionId: String,
        offerSdp: String,
        options: LiveStartOptions = LiveStartOptions(),
    ): String

    @Throws(NearcordException::class)
    fun appendLiveText(
        sessionId: String,
        text: String,
        role: String = "developer",
    )

    /** Request a spoken update. A successful return only confirms submission. */
    @Throws(NearcordException::class)
    fun speakLive(
        sessionId: String,
        text: String,
    )

    @Throws(NearcordException::class)
    fun voiceCatalog(harnessId: String? = null): VoiceCatalog

    @Throws(NearcordException::class)
    fun selectVoice(
        voice: String,
        harnessId: String? = null,
    )

    @Throws(NearcordException::class)
    fun stopLive(sessionId: String): List<LiveTranscriptLine>?

    /** Stop the active native review in this chat, including after restoring the session. */
    @Throws(NearcordException::class)
    fun cancelReview(threadId: String)

    /** Control operations may run concurrently with a blocked text request. */
    fun cancelCurrentTurn()

    fun cancelCurrentTurn(cancellation: TextTurnCancellation)

    /** Snapshot the current turn or selected chat's pending review. Run the returned action on a worker. */
    fun captureCurrentTurnCancellation(): Runnable?

    /** Recheck this installation's saved grant over its pinned connection. No Codex call. */
    fun verifyPairing(): PairingStatus

    /** End this instance's live work while keeping its pairing available after restart. */
    fun detach()

    /** Forget the saved grant locally and attempt to revoke it on the computer. */
    fun disconnect()

    companion object {
        /** Use an already-paired channel. verifyPairing() reads the computer's current grant. */
        @JvmStatic fun fromTransport(transport: NearcordTransport): NearcordSession =
            PairedSession(TransportSessionClient(transport, false, null))

        /** Pair this installation and recover its owned chats, including after a Bridge restart. */
        @JvmStatic @JvmOverloads
        @Throws(NearcordException::class)
        fun pair(
            invitation: String,
            context: Context,
            projectName: String? = null,
            appId: String = context.packageName,
            access: AccessLevel = AccessLevel.CHAT,
            onSas: (String) -> Unit = {},
        ): NearcordSession = pair(invitation, context, projectName, appId, access, null, onSas)

        /** Pair via QR or digits with an app-configured Relay origin and credential. */
        @JvmStatic
        @Throws(NearcordException::class)
        fun pair(
            invitation: String,
            context: Context,
            projectName: String? = null,
            appId: String = context.packageName,
            access: AccessLevel = AccessLevel.CHAT,
            relayCredentials: RelayAppCredentials?,
            onSas: (String) -> Unit = {},
        ): NearcordSession {
            val parsed = if (invitation.startsWith("nearcord://pair?")) PairingInvitation.parse(invitation) else null
            return pairInstallation(
                parsed,
                if (parsed == null) invitation else null,
                context,
                projectName,
                appId,
                access,
                relayCredentials,
                onSas,
                relayCredentials?.trustedRelayUrl ?: RelayDiscovery.DEFAULT_RELAY,
            )
        }

        /** Discover and pair a computer without a camera. The SAS callback runs on the pairing worker. */
        @JvmStatic @JvmOverloads
        @Throws(NearcordException::class)
        fun pairCode(
            code: String,
            context: Context,
            projectName: String? = null,
            appId: String = context.packageName,
            access: AccessLevel = AccessLevel.CHAT,
            onSas: (String) -> Unit = {},
            relayUrl: String = RelayDiscovery.DEFAULT_RELAY,
        ): NearcordSession = pairCode(code, context, projectName, appId, access, null, onSas, relayUrl)

        @JvmStatic
        @Throws(NearcordException::class)
        fun pairCode(
            code: String,
            context: Context,
            projectName: String? = null,
            appId: String = context.packageName,
            access: AccessLevel = AccessLevel.CHAT,
            relayCredentials: RelayAppCredentials?,
            onSas: (String) -> Unit = {},
            relayUrl: String = relayCredentials?.trustedRelayUrl ?: RelayDiscovery.DEFAULT_RELAY,
        ): NearcordSession =
            pairInstallation(null, code, context, projectName, appId, access, relayCredentials, onSas, relayUrl)

        private fun pairInstallation(
            invite: PairingInvitation?,
            code: String?,
            context: Context,
            projectName: String?,
            appId: String,
            access: AccessLevel,
            relayCredentials: RelayAppCredentials?,
            onSas: (String) -> Unit,
            relayUrl: String,
        ): NearcordSession {
            if (code != null) RelayPairing.digits(code)
            val identity = ProjectIdentity.forApp(context, projectName, appId)
            return RelayPairing(
                context.applicationContext,
                identity.appId,
                PairingVault.forApp(context, identity.appId),
                relayCredentials,
            ).pair(invite, code, identity, access, onSas, relayUrl)
        }

        /** Read local credentials only. A temporarily unreachable computer remains paired. */
        @JvmStatic @JvmOverloads
        @Throws(NearcordException::class)
        fun restore(
            context: Context,
            appId: String = context.packageName,
        ): NearcordSession? = restore(context, appId, null)

        @JvmStatic
        @Throws(NearcordException::class)
        fun restore(
            context: Context,
            appId: String = context.packageName,
            relayCredentials: RelayAppCredentials?,
        ): NearcordSession? {
            val vault = PairingVault.forApp(context, appId)
            val saved = vault.read() ?: return null
            return RelayPairing(context.applicationContext, appId, vault, relayCredentials).restore(saved)
        }

        /** Explicitly forget the current grant, including when its encrypted record is unreadable. */
        @JvmStatic @JvmOverloads
        @Throws(NearcordException::class)
        fun forget(
            context: Context,
            appId: String = context.packageName,
        ) = forget(context, appId, null)

        @JvmStatic
        @Throws(NearcordException::class)
        fun forget(
            context: Context,
            appId: String = context.packageName,
            relayCredentials: RelayAppCredentials?,
        ) {
            val vault = PairingVault.forApp(context, appId)
            val saved = vault.takeForExplicitUnpair() ?: return
            RelayPairing(context.applicationContext, appId, vault, relayCredentials).restore(saved).disconnect()
        }
    }
}

/** Restricted to a display explicitly enabled in the local Bridge dashboard. */
interface SignageDisplay {
    /** Grant-specific cache scope. Never reuse a previous TV's offline frame after pairing again. */
    val signageScreenId: String?

    @Throws(NearcordException::class)
    fun signageRequest(body: JSONObject): JSONObject
}

internal class PairedSession(
    private val client: TransportSessionClient,
    override val signageScreenId: String? = null,
) : NearcordSession,
    SignageDisplay {
    override fun signageRequest(body: JSONObject): JSONObject = client.signageRequest(body)

    private val changingAccess = AtomicBoolean()
    private val live = ReaderLive(client)

    private fun requireIdleVoice() {
        if (live.active) throw NearcordException("End the active voice call first.")
    }

    override val connectionState get() = client.connectionState

    override fun observeConnection(listener: ConnectionStateListener) = client.observeConnection(listener)

    override val currentThreadId get() = client.currentThreadId
    override val activeLiveSessionId get() =
        when (connectionState) {
            ConnectionState.DISCONNECTED, ConnectionState.PAIRING_REVOKED -> null
            else -> live.sessionId
        }
    override val canOpenOnComputer get() = client.canOpenOnComputer
    override val canStreamGames get() = client.canStreamGames
    override val grantedAccess get() = client.grantedAccess

    override fun requestAccess(
        access: AccessLevel,
        onSas: ((String) -> Unit)?,
    ): AccessLevel {
        if (!changingAccess.compareAndSet(false, true)) {
            throw NearcordException("An access level change is already in progress.", "access_changed")
        }
        return try {
            client.requestAccess(access, onSas)
        } finally {
            changingAccess.set(false)
        }
    }

    override fun listChats(
        cursor: String?,
        harnessId: String?,
    ) = client.listChats(cursor, harnessId)

    override fun history(
        threadId: String,
        cursor: String?,
    ) = client.history(threadId, cursor)

    override fun readImage(
        threadId: String,
        imageId: String,
    ) = client.readImage(threadId, imageId)

    override fun listWorkspaceFiles(
        threadId: String,
        prefix: String?,
        limit: Int?,
        includeHidden: Boolean,
    ) = client.listWorkspaceFiles(threadId, prefix, limit, includeHidden)

    override fun readWorkspaceFile(
        threadId: String,
        path: String,
    ) = client.readWorkspaceFile(threadId, path)

    override fun readWorkspaceFileIfChanged(
        threadId: String,
        path: String,
        ifNoneMatchSha256: String,
    ) = client.readWorkspaceFileIfChanged(threadId, path, ifNoneMatchSha256)

    override fun openChat(threadId: String): ChatHistoryPage {
        requireIdleVoice()
        return client.openChat(threadId)
    }

    override fun openOnComputer(threadId: String) = client.openOnComputer(threadId)

    override fun startGameStream(request: GameStreamRequest) = client.startGameStream(request)

    override fun stopGameStream(sessionId: String) = client.stopGameStream(sessionId)

    override fun capabilities() = client.capabilities()

    override var eventListener: TurnEventListener?
        get() = client.eventListener
        set(value) {
            client.eventListener = value
        }

    override fun pendingInteractions(threadId: String) = client.pendingInteractions(threadId, null)

    override fun pendingInteractions(
        threadId: String,
        id: String?,
    ) = client.pendingInteractions(threadId, id)

    override fun respondInteraction(
        threadId: String,
        id: String,
        response: InteractionResponse,
    ) = client.respondInteraction(threadId, id, response)

    override fun steerTurn(
        threadId: String,
        text: String?,
        attachments: List<Attachment>,
        inputItems: List<CodexInputItem>,
    ) = client.steerTurn(threadId, text, attachments, inputItems)

    override fun listProjects(harnessId: String?) = client.listProjects(harnessId)

    override fun collaborationModes(harnessId: String?) = client.collaborationModes(harnessId)

    override fun skills(harnessId: String?) = client.skills(harnessId)

    override fun compactThread(threadId: String) = client.compactThread(threadId)

    override fun startReview(
        threadId: String,
        instructions: String?,
        target: JSONObject?,
    ): JSONObject {
        requireIdleVoice()
        return client.startReview(threadId, instructions, target, null, TextTurnCancellation())
    }

    override fun startReview(
        threadId: String,
        instructions: String?,
        target: JSONObject?,
        onEvent: TurnEventListener?,
        cancellation: TextTurnCancellation,
    ): JSONObject {
        requireIdleVoice()
        return client.startReview(threadId, instructions, target, onEvent, cancellation)
    }

    override fun modelCatalog(harnessId: String?) = client.modelCatalog(harnessId)

    override fun newThread(options: ThreadOptions): String {
        requireIdleVoice()
        return client.newThread(options)
    }

    override fun newBackgroundThread(options: ThreadOptions) = client.newBackgroundThread(options)

    private fun requireTextThread(threadId: String) {
        if (live.active && threadId == currentThreadId) {
            throw NearcordException("Voice thread is already busy.", "thread_busy")
        }
    }

    override fun startTurn(
        threadId: String,
        text: String?,
        options: SendOptions,
        onDelta: TextDeltaListener?,
    ): TurnHandle {
        requireTextThread(threadId)
        return client.startTurn(threadId, text, options, onDelta)
    }

    override fun renameChat(
        threadId: String,
        title: String,
    ) = client.renameChat(threadId, title)

    override fun archiveChat(threadId: String) {
        if (threadId == currentThreadId && live.active) live.close()
        client.archiveChat(threadId)
    }

    override fun send(
        threadId: String,
        text: String?,
        options: SendOptions,
        onDelta: TextDeltaListener?,
        cancellation: TextTurnCancellation,
    ): String {
        requireTextThread(threadId)
        return client.send(threadId, text, options, onDelta, cancellation)
    }

    override fun cancelCurrentTurn(cancellation: TextTurnCancellation) = client.cancelCurrentTurn(cancellation)

    override fun cancelReview(threadId: String) = client.cancelReview(threadId)

    override fun cancelCurrentTurn() = client.cancelCurrentTurn()

    override fun captureCurrentTurnCancellation() = client.captureCurrentTurnCancellation()

    override fun verifyPairing() = client.verifyPairing()

    override fun detach() {
        client.cancelLocalTurn()
        try {
            live.retire()
        } finally {
            client.detach()
        }
    }

    override fun disconnect() {
        // The authenticated unpair route also closes this device's voice call.
        live.revoke()
        client.disconnect()
    }

    override fun startLive(
        sessionId: String,
        offerSdp: String,
        options: LiveStartOptions,
    ) = live.start(offerSdp, sessionId, options)

    override fun appendLiveText(
        sessionId: String,
        text: String,
        role: String,
    ) = live.append(sessionId, text, role)

    override fun speakLive(
        sessionId: String,
        text: String,
    ) = live.speak(sessionId, text)

    override fun voiceCatalog(harnessId: String?) = client.voiceCatalog(harnessId)

    override fun selectVoice(
        voice: String,
        harnessId: String?,
    ) = client.selectVoice(voice, harnessId)

    override fun stopLive(sessionId: String) = live.stop(sessionId)
}
