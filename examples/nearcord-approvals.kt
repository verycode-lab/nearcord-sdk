import com.nearcord.sdk.CodexInteraction
import com.nearcord.sdk.InteractionExpiredException
import com.nearcord.sdk.InteractionKind
import com.nearcord.sdk.InteractionResponse
import com.nearcord.sdk.NearcordSession

/**
 * Handle COMMAND and FILE_CHANGE on a worker independent of the blocked send().
 * The app's choose callback shows the request and its exact choices on the UI. It returns
 * the index the user selected, or null when the screen closes or the request resolves.
 * An empty list can be displayed as an informational prompt with no action buttons.
 */
fun answerApproval(
    session: NearcordSession,
    threadId: String,
    offered: CodexInteraction,
    choose: (CodexInteraction, List<Any>) -> Int?
) {
    require(offered.kind == InteractionKind.COMMAND || offered.kind == InteractionKind.FILE_CHANGE)
    val request = if (offered.data.optBoolean("detailsTruncated")) {
        session.pendingInteractions(threadId, offered.id).singleOrNull() ?: return
    } else offered
    val offeredDecisions = request.data.getJSONArray("availableDecisions")
    val choices = List(offeredDecisions.length()) { offeredDecisions.get(it) }
    val index = choose(request, choices) ?: return
    val decision = choices.getOrNull(index) ?: return
    val response = when (request.kind) {
        InteractionKind.COMMAND -> InteractionResponse.CommandDecision(decision)
        InteractionKind.FILE_CHANGE -> InteractionResponse.FileChangeDecision(decision as String)
        else -> error("Expected a command or file-change request")
    }
    try {
        session.respondInteraction(threadId, request.id, response)
    } catch (_: InteractionExpiredException) {
        // The user or Bridge already closed this request. A replacement has its own ID.
    }
}
