import android.content.Context
import com.nearcord.sdk.*

private const val APP_ID = "com.nearcord.example"
private const val RELAY_URL = "wss://relay.nearcord.com/v2/client"

// Call these functions on a worker. Post SAS, history and reply updates to the UI thread.
fun restoreOrPair(
    context: Context,
    invitation: String?,
    onSas: (String) -> Unit,
    clearSavedThreadId: () -> Unit,
    relayBearer: String? = null
): NearcordSession? {
    val credentials = relayBearer?.let { RelayAppCredentials(RELAY_URL, it) }
    val saved = NearcordSession.restore(context, APP_ID, credentials)
    if (saved != null) {
        val status = try { saved.verifyPairing() } catch (e: NearcordException) {
            saved.detach()
            throw e
        }
        if (status == PairingStatus.CONNECTED) return saved
        saved.detach()
        if (status == PairingStatus.OFFLINE) throw BridgeOfflineException()
        // REVOKED: the SDK has discarded this grant.
    }

    clearSavedThreadId()
    if (invitation == null) return null // Show the pairing screen.
    return if (invitation.startsWith("nearcord://pair?")) {
        NearcordSession.pair(invitation, context, appId = APP_ID, relayCredentials = credentials, onSas = onSas)
    } else {
        NearcordSession.pairCode(invitation, context, appId = APP_ID, relayCredentials = credentials,
            onSas = onSas, relayUrl = RELAY_URL)
    }
}

fun selectChat(session: NearcordSession, savedThreadId: String?, saveThreadId: (String) -> Unit): String {
    if (savedThreadId != null) {
        session.openChat(savedThreadId) // The result contains the first page of history.
        return savedThreadId
    }
    return session.newThread().also(saveThreadId)
}

// Bind renderReply to a single assistant message. Each invocation replaces its contents.
fun sendChatMessage(
    session: NearcordSession,
    threadId: String,
    text: String,
    renderReply: (String) -> Unit
): String {
    val draft = StringBuilder()
    val reply = session.send(
        threadId = threadId,
        text = text,
        onDelta = { chunk -> renderReply(draft.append(chunk).toString()) }
    )
    renderReply(reply)
    return reply
}
