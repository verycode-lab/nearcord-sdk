package com.nearcord.sdk

import org.json.JSONArray
import org.json.JSONObject

enum class InteractionKind(
    val wireName: String,
) {
    COMMAND("command"),
    FILE_CHANGE("file_change"),
    PERMISSIONS("permissions"),
    USER_INPUT("user_input"),
    MCP_ELICITATION("mcp_elicitation"),
    ;

    companion object {
        fun fromWire(value: Any?): InteractionKind? = values().find { it.wireName == value }
    }
}

/**
 * Structured interactive request emitted by Codex during an active `FULL_AGENT` turn.
 * [data] contains the request details supplied by Bridge. If detailsTruncated is true, fetch the
 * pending request by ID before displaying its choices. For COMMAND and FILE_CHANGE the complete
 * availableDecisions array is authoritative, including an empty array.
 */
data class CodexInteraction(
    val id: String,
    val turnId: String,
    val itemId: String?,
    val kind: InteractionKind,
    val expiresAt: Long,
    val data: JSONObject,
) {
    fun toJson(): JSONObject =
        JSONObject()
            .put("id", id)
            .put("turnId", turnId)
            .apply { if (itemId != null) put("itemId", itemId) }
            .put("kind", kind.wireName)
            .put("expiresAt", expiresAt)
            .put("data", JSONObject(data.toString()))

    companion object {
        private val idPattern = Regex("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")

        fun checkId(id: String) = require(idPattern.matches(id))

        fun parse(row: JSONObject): CodexInteraction =
            try {
                val id = requireNotNull(row.opt("id") as? String).also(::checkId)
                val turnId =
                    requireNotNull(
                        row.opt("turnId") as? String,
                    ).also { require(it.isNotEmpty() && it.length <= 256) }
                val itemId =
                    if (row.has("itemId") && !row.isNull("itemId")) {
                        requireNotNull(
                            row.opt("itemId") as? String,
                        ).also { require(it.isNotEmpty() && it.length <= 256) }
                    } else {
                        null
                    }
                val kind = requireNotNull(InteractionKind.fromWire(row.opt("kind")))
                val expiry = row.opt("expiresAt")
                require(expiry is Long || expiry is Int)
                val expiresAt = (expiry as Number).toLong()
                require(expiresAt > 0)
                val data = requireNotNull(row.optJSONObject("data"))
                CodexInteraction(id, turnId, itemId, kind, expiresAt, JSONObject(data.toString()))
            } catch (_: IllegalArgumentException) {
                throw NearcordException("The computer returned an invalid Codex interaction request.")
            }

        fun list(source: JSONObject): List<CodexInteraction> =
            try {
                val rows = requireNotNull(source.optJSONArray("interactions"))
                require(rows.length() <= 16)
                val seen = HashSet<String>()
                (0 until rows.length()).map { i ->
                    parse(requireNotNull(rows.optJSONObject(i))).also { require(seen.add(it.id)) }
                }
            } catch (e: NearcordException) {
                throw e
            } catch (_: IllegalArgumentException) {
                throw NearcordException("The computer returned an invalid list of Codex interactions.")
            }
    }
}

/** Structured decision sent back to Codex via `session.respondInteraction(threadId, id, response)`. */
sealed class InteractionResponse {
    internal abstract fun toJson(): JSONObject

    /** Pass the string or JSON policy amendment the user chose from this request’s availableDecisions. */
    data class CommandDecision(
        val decision: Any,
    ) : InteractionResponse() {
        init {
            require(decision is String || decision is JSONObject)
        }

        override fun toJson(): JSONObject = JSONObject().put("decision", decision)
    }

    /** Pass the string the user chose from this file-change request’s availableDecisions. */
    data class FileChangeDecision(
        val decision: String,
    ) : InteractionResponse() {
        init {
            require(
                decision in
                    setOf(
                        "accept",
                        "acceptForSession",
                        "decline",
                        "cancel",
                        "approved",
                        "approved_for_session",
                        "denied",
                        "abort",
                    ),
            )
        }

        override fun toJson(): JSONObject = JSONObject().put("decision", decision)
    }

    /** Decision for `PERMISSIONS`: grant all or a subset of requested permissions for `"turn"` or `"session"`. */
    data class PermissionsDecision
        @JvmOverloads
        constructor(
            val decision: String = "accept",
            val scope: String = "turn",
            val permissions: JSONObject? = null,
            val strictAutoReview: Boolean? = null,
        ) : InteractionResponse() {
            init {
                require(decision in setOf("accept", "decline", "cancel"))
                require(scope in setOf("turn", "session"))
            }

            override fun toJson(): JSONObject =
                JSONObject().put("decision", decision).put("scope", scope).apply {
                    if (permissions != null) put("permissions", JSONObject(permissions.toString()))
                    if (strictAutoReview != null) put("strictAutoReview", strictAutoReview)
                }
        }

    /** Answers for `USER_INPUT` questions (map of questionId -> String or List<String>), including `isSecret` answers. */
    data class UserInputAnswers(
        val answers: Map<String, Any>,
    ) : InteractionResponse() {
        override fun toJson(): JSONObject {
            val map = JSONObject()
            for ((k, v) in answers) {
                when (v) {
                    is String -> {
                        map.put(k, v)
                    }

                    is List<*> -> {
                        val arr = JSONArray()
                        for (item in v) {
                            require(item is String)
                            arr.put(item)
                        }
                        map.put(k, arr)
                    }

                    else -> {
                        throw IllegalArgumentException("Answer value must be String or List<String>")
                    }
                }
            }
            return JSONObject().put("decision", "answer").put("answers", map)
        }
    }

    /** Decision for `MCP_ELICITATION` (`mode: "form"` or `mode: "url"`): action `"accept"`, `"decline"`, or `"cancel"`. */
    data class McpElicitationResponse
        @JvmOverloads
        constructor(
            val action: String,
            val content: JSONObject? = null,
        ) : InteractionResponse() {
            init {
                require(action in setOf("accept", "decline", "cancel"))
            }

            override fun toJson(): JSONObject =
                JSONObject().put("action", action).apply {
                    if (content != null) put("content", JSONObject(content.toString()))
                }
        }

    object Decline : InteractionResponse() {
        override fun toJson(): JSONObject = JSONObject().put("decision", "decline")
    }

    object Cancel : InteractionResponse() {
        override fun toJson(): JSONObject = JSONObject().put("decision", "cancel")
    }

    /** Pass-through structured JSON response for custom/future interaction handling. */
    data class RawJson(
        val payload: JSONObject,
    ) : InteractionResponse() {
        init {
            require(payload.length() > 0)
        }

        override fun toJson(): JSONObject = JSONObject(payload.toString())
    }
}

/** Real-time structured event pushed during a streaming Codex turn. */
sealed class TurnEvent {
    abstract val type: String

    abstract fun toJson(): JSONObject

    data class TurnStarted(
        val turnId: String,
    ) : TurnEvent() {
        override val type = "turn_started"

        override fun toJson() = JSONObject().put("type", type).put("turnId", turnId)
    }

    data class MessageDelta(
        val itemId: String,
        val delta: String,
    ) : TurnEvent() {
        override val type = "message_delta"

        override fun toJson() = JSONObject().put("type", type).put("itemId", itemId).put("delta", delta)
    }

    data class ReasoningDelta(
        val itemId: String,
        val delta: String,
        val summary: Boolean,
        val index: Int,
    ) : TurnEvent() {
        override val type = "reasoning_delta"

        override fun toJson() =
            JSONObject()
                .put("type", type)
                .put("itemId", itemId)
                .put("delta", delta)
                .put("summary", summary)
                .put("index", index)
    }

    data class PlanDelta(
        val itemId: String,
        val delta: String,
    ) : TurnEvent() {
        override val type = "plan_delta"

        override fun toJson() = JSONObject().put("type", type).put("itemId", itemId).put("delta", delta)
    }

    data class PlanUpdated(
        val explanation: String?,
        val plan: JSONArray,
    ) : TurnEvent() {
        override val type = "plan_updated"

        override fun toJson() =
            JSONObject()
                .put("type", type)
                .put("explanation", explanation ?: JSONObject.NULL)
                .put("plan", JSONArray(plan.toString()))
    }

    data class ItemStarted(
        val item: JSONObject,
    ) : TurnEvent() {
        override val type = "item_started"
        val itemType: String get() = item.optString("type")
        val itemId: String get() = item.optString("id")

        override fun toJson() = JSONObject().put("type", type).put("item", JSONObject(item.toString()))
    }

    data class ItemCompleted(
        val item: JSONObject,
    ) : TurnEvent() {
        override val type = "item_completed"
        val itemType: String get() = item.optString("type")
        val itemId: String get() = item.optString("id")
        val imageId: String? get() = (item.opt("imageId") as? String)?.takeIf { it.isNotEmpty() }
        val mediaType: String? get() = (item.opt("mediaType") as? String)?.takeIf { it.isNotEmpty() }
        val revisedPrompt: String? get() = (item.opt("revisedPrompt") as? String)?.takeIf { it.isNotEmpty() }

        override fun toJson() = JSONObject().put("type", type).put("item", JSONObject(item.toString()))
    }

    data class CommandOutputDelta(
        val itemId: String,
        val delta: String,
        val truncated: Boolean = false,
    ) : TurnEvent() {
        override val type = "command_output_delta"

        override fun toJson() =
            JSONObject()
                .put("type", type)
                .put("itemId", itemId)
                .put("delta", delta)
                .apply { if (truncated) put("truncated", true) }
    }

    data class TerminalInteraction(
        val itemId: String,
        val processId: String?,
        val stdin: String?,
    ) : TurnEvent() {
        override val type = "terminal_interaction"

        override fun toJson() =
            JSONObject().put("type", type).put("itemId", itemId).apply {
                if (processId != null) put("processId", processId)
                if (stdin != null) put("stdin", stdin)
            }
    }

    data class FileChangeOutputDelta(
        val itemId: String,
        val delta: String,
        val truncated: Boolean = false,
    ) : TurnEvent() {
        override val type = "file_change_output_delta"

        override fun toJson() =
            JSONObject()
                .put("type", type)
                .put("itemId", itemId)
                .put("delta", delta)
                .apply { if (truncated) put("truncated", true) }
    }

    data class PatchUpdated(
        val itemId: String,
        val changes: JSONArray,
        val truncated: Boolean = false,
    ) : TurnEvent() {
        override val type = "patch_updated"

        override fun toJson() =
            JSONObject()
                .put("type", type)
                .put("itemId", itemId)
                .put("changes", JSONArray(changes.toString()))
                .apply { if (truncated) put("truncated", true) }
    }

    data class DiffUpdated(
        val diff: String,
        val truncated: Boolean = false,
    ) : TurnEvent() {
        override val type = "diff_updated"

        override fun toJson() =
            JSONObject()
                .put("type", type)
                .put("diff", diff)
                .apply { if (truncated) put("truncated", true) }
    }

    data class McpToolProgress(
        val itemId: String,
        val message: String,
    ) : TurnEvent() {
        override val type = "mcp_tool_progress"

        override fun toJson() = JSONObject().put("type", type).put("itemId", itemId).put("message", message)
    }

    data class TokenUsage(
        val tokenUsage: JSONObject,
    ) : TurnEvent() {
        override val type = "token_usage"

        override fun toJson() = JSONObject().put("type", type).put("tokenUsage", JSONObject(tokenUsage.toString()))
    }

    data class ModelRerouted(
        val fromModel: String?,
        val toModel: String?,
        val reason: String?,
    ) : TurnEvent() {
        override val type = "model_rerouted"

        override fun toJson() =
            JSONObject().put("type", type).apply {
                if (fromModel != null) put("fromModel", fromModel)
                if (toModel != null) put("toModel", toModel)
                if (reason != null) put("reason", reason)
            }
    }

    data class AutoApprovalReview(
        val status: String,
        val payload: JSONObject,
    ) : TurnEvent() {
        override val type = "auto_approval_review"

        override fun toJson() =
            JSONObject()
                .put("type", type)
                .put("status", status)
                .put("payload", JSONObject(payload.toString()))
    }

    data class HookEvent(
        val status: String,
        val payload: JSONObject,
    ) : TurnEvent() {
        override val type = "hook"

        override fun toJson() =
            JSONObject()
                .put("type", type)
                .put("status", status)
                .put("payload", JSONObject(payload.toString()))
    }

    data class Warning(
        val kind: String,
        val payload: JSONObject,
    ) : TurnEvent() {
        override val type = "warning"

        override fun toJson() =
            JSONObject()
                .put("type", type)
                .put("kind", kind)
                .put("payload", JSONObject(payload.toString()))
    }

    data class InteractionRequested(
        val interaction: CodexInteraction,
    ) : TurnEvent() {
        override val type = "interaction_requested"

        override fun toJson() = JSONObject().put("type", type).put("interaction", interaction.toJson())
    }

    data class InteractionResolved(
        val id: String,
        val reason: String,
    ) : TurnEvent() {
        override val type = "interaction_resolved"

        override fun toJson() = JSONObject().put("type", type).put("id", id).put("reason", reason)
    }

    data class Raw(
        val method: String,
        val params: JSONObject,
    ) : TurnEvent() {
        override val type = "raw"

        override fun toJson() =
            JSONObject()
                .put("type", type)
                .put("method", method)
                .put("params", JSONObject(params.toString()))
    }

    companion object {
        fun parse(json: JSONObject): TurnEvent {
            val type = json.optString("type")
            return when (type) {
                "turn_started" -> {
                    TurnStarted(json.optString("turnId"))
                }

                "message_delta" -> {
                    MessageDelta(json.optString("itemId"), json.optString("delta"))
                }

                "reasoning_delta" -> {
                    ReasoningDelta(
                        json.optString("itemId"),
                        json.optString("delta"),
                        json.optBoolean("summary", false),
                        json.optInt("index", 0),
                    )
                }

                "plan_delta" -> {
                    PlanDelta(json.optString("itemId"), json.optString("delta"))
                }

                "plan_updated" -> {
                    PlanUpdated(
                        if (json.isNull(
                                "explanation",
                            )
                        ) {
                            null
                        } else {
                            json.optString("explanation").takeIf { it.isNotEmpty() }
                        },
                        json.optJSONArray("plan") ?: JSONArray(),
                    )
                }

                "item_started" -> {
                    ItemStarted(json.optJSONObject("item") ?: JSONObject())
                }

                "item_completed" -> {
                    ItemCompleted(json.optJSONObject("item") ?: JSONObject())
                }

                "command_output_delta" -> {
                    CommandOutputDelta(
                        json.optString("itemId"),
                        json.optString("delta"),
                        json.optBoolean("truncated", false),
                    )
                }

                "terminal_interaction" -> {
                    TerminalInteraction(
                        json.optString("itemId"),
                        json.opt("processId") as? String,
                        json.opt("stdin") as? String,
                    )
                }

                "file_change_output_delta" -> {
                    FileChangeOutputDelta(
                        json.optString("itemId"),
                        json.optString("delta"),
                        json.optBoolean("truncated", false),
                    )
                }

                "patch_updated" -> {
                    PatchUpdated(
                        json.optString("itemId"),
                        json.optJSONArray("changes") ?: JSONArray(),
                        json.optBoolean("truncated", false),
                    )
                }

                "diff_updated" -> {
                    DiffUpdated(json.optString("diff"), json.optBoolean("truncated", false))
                }

                "mcp_tool_progress" -> {
                    McpToolProgress(json.optString("itemId"), json.optString("message"))
                }

                "token_usage" -> {
                    TokenUsage(json.optJSONObject("tokenUsage") ?: JSONObject())
                }

                "model_rerouted" -> {
                    ModelRerouted(
                        json.opt("fromModel") as? String,
                        json.opt("toModel") as? String,
                        json.opt("reason") as? String,
                    )
                }

                "auto_approval_review" -> {
                    AutoApprovalReview(
                        json.optString("status"),
                        json.optJSONObject("payload") ?: JSONObject(),
                    )
                }

                "hook" -> {
                    HookEvent(json.optString("status"), json.optJSONObject("payload") ?: JSONObject())
                }

                "warning" -> {
                    Warning(json.optString("kind"), json.optJSONObject("payload") ?: JSONObject())
                }

                "interaction_requested" -> {
                    InteractionRequested(
                        CodexInteraction.parse(json.optJSONObject("interaction") ?: JSONObject()),
                    )
                }

                "interaction_resolved" -> {
                    InteractionResolved(
                        json.optString("id"),
                        json.optString("reason", "answered"),
                    )
                }

                "raw" -> {
                    Raw(json.optString("method"), json.optJSONObject("params") ?: JSONObject())
                }

                else -> {
                    Raw(type.ifEmpty { "unknown" }, JSONObject(json.toString()))
                }
            }
        }
    }
}

/** Receives real-time structured Codex events on the `send()` caller's thread in arrival order. */
fun interface TurnEventListener {
    fun onEvent(event: TurnEvent)
}

data class CodexProject(
    val id: String,
    val name: String,
    val roots: List<String>,
) {
    fun toJson(): JSONObject = JSONObject().put("id", id).put("name", name).put("roots", JSONArray(roots))

    internal companion object {
        fun list(reply: JSONObject): List<CodexProject> {
            val rows = reply.optJSONArray("projects") ?: return emptyList()
            return (0 until rows.length()).mapNotNull { i ->
                val row = rows.optJSONObject(i) ?: return@mapNotNull null
                val id = row.opt("id") as? String ?: return@mapNotNull null
                val name = row.opt("name") as? String ?: return@mapNotNull null
                val rootsArr = row.optJSONArray("roots")
                val roots =
                    if (rootsArr != null) {
                        (0 until rootsArr.length()).mapNotNull { j ->
                            when (val entry = rootsArr.opt(j)) {
                                is String -> entry.takeIf { it.isNotEmpty() }
                                is JSONObject -> (entry.opt("path") as? String)?.takeIf { it.isNotEmpty() }
                                else -> null
                            }
                        }
                    } else {
                        emptyList()
                    }
                CodexProject(id, name, roots)
            }
        }
    }
}
