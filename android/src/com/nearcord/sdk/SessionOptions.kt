package com.nearcord.sdk

import org.json.JSONArray
import org.json.JSONObject
import java.math.BigDecimal
import java.math.BigInteger
import java.util.Base64
import java.util.Collections

/**
 * Hierarchical access level granted to a paired installation or assigned to a thread:
 * - [CHAT]: text, voice, attachments, structured JSON — strict read-only sandbox (no local tools).
 * - [WORKSPACE]: isolated per-chat workspace folder for reading/writing artifacts (no shell/MCP/network).
 * - [FULL_AGENT]: full native Codex environment configured by the computer owner (tools, MCP, skills, approvals).
 */
enum class AccessLevel(
    val wireName: String,
) {
    CHAT("chat"),
    WORKSPACE("workspace"),
    FULL_AGENT("full_agent"),
    ;

    fun permits(required: AccessLevel): Boolean = ordinal >= required.ordinal

    companion object {
        fun fromWire(value: Any?): AccessLevel? = values().find { it.wireName == value }
    }
}

internal fun checkTitle(value: String) {
    require(value.isNotBlank() && value.length <= 240 && value.codePointCount(0, value.length) <= 120)
    checkText(value, 480, multiline = false)
}

internal fun checkText(
    value: String,
    maxBytes: Int,
    multiline: Boolean = true,
) {
    require(value.length <= maxBytes && value.toByteArray(Charsets.UTF_8).size <= maxBytes) {
        "Text exceeds $maxBytes UTF-8 bytes"
    }
    var i = 0
    while (i < value.length) {
        val c = value[i++]
        if (Character.isHighSurrogate(c)) {
            require(i < value.length && Character.isLowSurrogate(value[i++]))
        } else {
            require(!Character.isLowSurrogate(c))
            require(!Character.isISOControl(c) || (multiline && c in "\t\r\n"))
        }
    }
}

data class ThreadOptions
    @JvmOverloads
    constructor(
        val selection: TextModelSelection? = null,
        val instructions: String? = null,
        val title: String? = null,
        val mode: String? = null,
        val access: AccessLevel? = null,
        val cwd: String? = null,
        val personality: String? = null,
        val serviceTier: String? = null,
        /** ID from capabilities().harnesses. Omit to use the computer's default runtime. */
        val harnessId: String? = null,
        /** Native functions declared when this persistent Codex thread is created. */
        val liveFunctions: LiveFunctions? = null,
    ) {
        init {
            harnessId?.let(::checkHarnessId)
            instructions?.let { checkText(it, 16384) }
            title?.let(::checkTitle)
            require(mode == null || mode == "voice")
            cwd?.let {
                checkText(it, 1024, multiline = false)
                require(it.isNotBlank())
            }
            personality?.let {
                checkText(it, 64, multiline = false)
                require(it.isNotBlank())
            }
            serviceTier?.let {
                checkText(it, 64, multiline = false)
                require(it.isNotBlank())
            }
        }

        fun toJson() =
            JSONObject().also {
                selection?.applyTo(it)
                if (instructions != null) it.put("instructions", instructions)
                if (title != null) it.put("title", title)
                if (mode != null) it.put("mode", mode)
                liveFunctions?.let { functions -> it.put("liveFunctions", functions.catalog()) }
                if (harnessId != null) it.put("harnessId", harnessId)
                if (access != null) it.put("access", access.wireName)
                if (cwd != null) it.put("cwd", cwd)
                if (personality != null) it.put("personality", personality)
                if (serviceTier != null) it.put("serviceTier", serviceTier)
            }
    }

enum class CodexInputKind(
    val wireName: String,
) {
    SKILL("skill"),
    MENTION("mention"),
}

data class CodexInputItem(
    val type: CodexInputKind,
    val name: String,
    val path: String,
) {
    init {
        require(name.isNotBlank() && path.isNotBlank())
        checkText(name, 256, multiline = false)
        checkText(path, 4096, multiline = false)
    }

    fun toJson(): JSONObject = JSONObject().put("type", type.wireName).put("name", name).put("path", path)

    companion object {
        internal fun fromJson(row: JSONObject): CodexInputItem {
            val type = requireNotNull(CodexInputKind.values().find { it.wireName == row.opt("type") })
            require(row.length() == 3)
            return CodexInputItem(
                type,
                requireNotNull(row.opt("name") as? String),
                requireNotNull(row.opt("path") as? String),
            )
        }
    }
}

class SendOptions
    @JvmOverloads
    constructor(
        val selection: TextModelSelection? = null,
        val stream: Boolean = true,
        attachments: List<Attachment> = emptyList(),
        outputSchema: JSONObject? = null,
        val onEvent: TurnEventListener? = null,
        collaborationMode: JSONObject? = null,
        val personality: String? = null,
        val summary: String? = null,
        val serviceTier: String? = null,
        inputItems: List<CodexInputItem> = emptyList(),
    ) {
        init {
            require(attachments.size <= 4 && inputItems.size <= 32)
        }

        val inputItems: List<CodexInputItem> = Collections.unmodifiableList(ArrayList(inputItems))
        val attachments: List<Attachment> = Collections.unmodifiableList(ArrayList(attachments))

        init {
            require(this.attachments.all { it.size <= Attachment.limit(it.mediaType) })
            require(this.attachments.sumOf { it.size } <= TOTAL_ATTACHMENT_BYTES)
            personality?.let {
                checkText(it, 64, multiline = false)
                require(it.isNotBlank())
            }
            summary?.let {
                checkText(it, 64, multiline = false)
                require(it.isNotBlank())
            }
            serviceTier?.let {
                checkText(it, 64, multiline = false)
                require(it.isNotBlank())
            }
        }

        private val schema = outputSchema?.let(::snapshotSchema)
        val outputSchema: JSONObject? get() = schema?.let(::JSONObject)
        private val collab = collaborationMode?.let { snapshotSchema(it, 8192) }
        val collaborationMode: JSONObject? get() = collab?.let(::JSONObject)

        internal fun message(
            text: String?,
            wantEvents: Boolean = false,
        ): JSONObject {
            if (text != null) {
                require(text.length <= 16384 && text.toByteArray().size <= 16384)
                require(text.none { it.code == 127 || (it.code < 32 && it !in "\t\r\n") })
            }
            require(!text.isNullOrBlank() || attachments.isNotEmpty() || inputItems.isNotEmpty())
            return JSONObject().put("text", text ?: "").also { body ->
                selection?.applyTo(body)
                if (attachments.isNotEmpty()) body.put("attachments", JSONArray(attachments.map { it.toJson() }))
                if (inputItems.isNotEmpty()) body.put("inputItems", JSONArray(inputItems.map { it.toJson() }))
                outputSchema?.let { body.put("outputSchema", it) }
                collaborationMode?.let { body.put("collaborationMode", it) }
                if (personality != null) body.put("personality", personality)
                if (summary != null) body.put("summary", summary)
                if (serviceTier != null) body.put("serviceTier", serviceTier)
                if (wantEvents) body.put("events", true)
            }
        }
    }

/** Limit depth and work before serializing a caller-owned (potentially cyclic) JSON tree. */
internal fun snapshotSchema(
    value: JSONObject,
    maxBytes: Int = 16384,
    allowEmpty: Boolean = false,
): String {
    require(allowEmpty || value.length() > 0)
    var remaining = maxBytes

    fun count(n: Int) {
        require(n <= remaining)
        remaining -= n
    }

    fun visit(
        node: Any?,
        depth: Int,
    ) {
        count(1)
        when {
            node == null || node === JSONObject.NULL || node is Boolean -> {
                Unit
            }

            node is String -> {
                count(node.length)
            }

            node is Byte || node is Short || node is Int || node is Long -> {
                Unit
            }

            node is Double -> {
                require(node.isFinite())
            }

            node is Float -> {
                require(node.isFinite())
            }

            node is BigInteger -> {
                require(node.bitLength() <= 1024 && node.toDouble().isFinite())
            }

            node is BigDecimal -> {
                require(node.precision() <= 16384 && node.toDouble().isFinite())
            }

            node is JSONObject -> {
                require(depth <= 12)
                for (key in node.keys()) {
                    count(key.length)
                    visit(node.opt(key), depth + 1)
                }
            }

            node is JSONArray -> {
                require(depth <= 12)
                for (i in 0 until node.length()) visit(node.opt(i), depth + 1)
            }

            else -> {
                throw IllegalArgumentException("Invalid JSON value")
            }
        }
    }
    visit(value, 1)
    val json = requireNotNull(value.toString())
    require(json.toByteArray(Charsets.UTF_8).size <= maxBytes)
    return json
}

data class LiveContextItem(
    val role: String,
    val text: String,
) {
    init {
        require(role in setOf("user", "assistant", "developer") && text.isNotBlank())
        checkText(text, 32768)
    }
}

class LiveStartOptions
    @JvmOverloads
    constructor(
        val prompt: String? = null,
        val instructions: String? = null,
        val includeStartupContext: Boolean = true,
        initialItems: List<LiveContextItem> = emptyList(),
        val model: String? = null,
        val endInstructions: String? = null,
        val clientManagedHandoffs: Boolean? = null,
        val delegationAckFiller: Boolean? = null,
        /** Opt in to handling the native functions declared on this thread, only during this call. */
        val liveFunctions: LiveFunctions? = null,
        /** Manage all handoffs for this call. Requires liveSpeech and a LiveFunctions catalog. */
        val functionSpeech: LiveFunctionSpeech? = null,
    ) {
        init {
            require(functionSpeech == null || (liveFunctions != null && clientManagedHandoffs != false)) {
                "Function speech requires LiveFunctions and client-managed handoffs"
            }
            require(initialItems.size <= 32)
        }

        val initialItems: List<LiveContextItem> = Collections.unmodifiableList(ArrayList(initialItems))

        init {
            listOfNotNull(prompt, instructions, endInstructions).forEach { checkText(it, 16384) }
            require(model == null || (model.length <= 256 && model.matches(Regex("[A-Za-z0-9][A-Za-z0-9._:/-]*"))))
            require(this.initialItems.sumOf { it.text.toByteArray().size } <= 32768)
        }

        internal fun applyTo(body: JSONObject) {
            body
                .put(
                    "prompt",
                    prompt,
                ).put("instructions", instructions)
                .put("endInstructions", endInstructions)
                .put("model", model)
            if (!includeStartupContext) body.put("includeStartupContext", false)
            liveFunctions?.let { body.put("liveFunctions", it.catalog()) }
            if (functionSpeech != null) {
                body.put("clientManagedHandoffs", true)
                body.put("delegationAckFiller", delegationAckFiller ?: false)
            } else {
                clientManagedHandoffs?.let { body.put("clientManagedHandoffs", it) }
                delegationAckFiller?.let { body.put("delegationAckFiller", it) }
            }
            if (initialItems.isNotEmpty()) {
                body.put(
                    "initialItems",
                    JSONArray(
                        initialItems.map {
                            JSONObject().put("role", it.role).put("text", it.text)
                        },
                    ),
                )
            }
        }
    }

data class NearcordVoice(
    val voice: String,
    val name: String,
)

data class VoiceCatalog(
    val voices: List<NearcordVoice>,
    val currentVoice: String?,
) {
    fun toJson() =
        JSONObject()
            .put(
                "voices",
                JSONArray(
                    voices.map {
                        JSONObject().put("voice", it.voice).put("name", it.name)
                    },
                ),
            ).put("currentVoice", currentVoice ?: JSONObject.NULL)
}

object SdkOptions {
    private fun JSONObject.string(key: String): String? = if (has(key)) requireNotNull(opt(key) as? String) else null

    private fun JSONObject.boolean(key: String): Boolean? = if (has(key)) requireNotNull(opt(key) as? Boolean) else null

    private fun JSONObject.array(key: String): JSONArray? = if (has(key)) requireNotNull(optJSONArray(key)) else null

    private fun JSONObject.selection(): TextModelSelection? {
        val model = string("model")
        val effort = string("effort")
        require(model != null || effort == null)
        return model?.let { TextModelSelection(it, effort) }
    }

    fun access(value: Any?): AccessLevel = requireNotNull(AccessLevel.fromWire(value))

    fun thread(request: JSONObject) =
        ThreadOptions(
            selection = request.selection(),
            instructions = request.string("instructions"),
            title = request.string("title"),
            mode = request.string("mode"),
            access = request.string("access")?.let(::access),
            cwd = request.string("cwd"),
            personality = request.string("personality"),
            serviceTier = request.string("serviceTier"),
            harnessId = request.string("harnessId"),
        )

    fun attachment(
        row: JSONObject,
        remaining: Int = TOTAL_ATTACHMENT_BYTES,
    ): Attachment {
        require(row.keys().asSequence().all { it in setOf("mediaType", "data", "filename", "detail") })
        val mediaType = requireNotNull(row.string("mediaType"))
        val data = requireNotNull(row.string("data"))
        val limit = minOf(remaining, Attachment.limit(mediaType))
        require(data.length in 2..(4 * ((limit + 2) / 3)))
        val url = '-' in data || '_' in data
        val bytes = (if (url) Base64.getUrlDecoder() else Base64.getDecoder()).decode(data)
        require(bytes.size <= limit)
        val encoded = (if (url) Base64.getUrlEncoder() else Base64.getEncoder()).encodeToString(bytes)
        require(data == encoded || data == encoded.trimEnd('='))
        return Attachment(mediaType, bytes, row.string("filename"), row.string("detail"))
    }

    internal fun downloadedImage(
        imageId: String,
        row: JSONObject,
    ): Attachment {
        require(row.keys().asSequence().toSet() == setOf("mediaType", "data"))
        val mediaType = requireNotNull(row.string("mediaType"))
        val expected =
            when (imageId.substringAfterLast('.')) {
                "jpg" -> "image/jpeg"
                "png" -> "image/png"
                "webp" -> "image/webp"
                else -> throw IllegalArgumentException("Invalid image extension")
            }
        require(mediaType == expected)
        val data = requireNotNull(row.string("data"))
        require(data.length in 22..((DOWNLOAD_IMAGE_LIMIT * 4 + 2) / 3))
        val bytes = Base64.getUrlDecoder().decode(data)
        require(data == Base64.getUrlEncoder().withoutPadding().encodeToString(bytes))
        return Attachment.downloadedImage(mediaType, bytes)
    }

    fun attachments(rows: JSONArray): List<Attachment> {
        require(rows.length() in 1..4)
        val result = ArrayList<Attachment>()
        var remaining = TOTAL_ATTACHMENT_BYTES
        for (i in 0 until rows.length()) {
            val row = requireNotNull(rows.optJSONObject(i))
            val file = attachment(row, remaining)
            result.add(file)
            remaining -= file.size
        }
        return result
    }

    fun inputItems(rows: JSONArray): List<CodexInputItem> {
        require(rows.length() in 1..32)
        return (0 until rows.length()).map { i -> CodexInputItem.fromJson(requireNotNull(rows.optJSONObject(i))) }
    }

    @JvmOverloads fun send(
        request: JSONObject,
        onEvent: TurnEventListener? = null,
    ): SendOptions {
        val allowed =
            setOf(
                "op",
                "threadId",
                "text",
                "model",
                "effort",
                "stream",
                "attachments",
                "outputSchema",
                "events",
                "collaborationMode",
                "personality",
                "summary",
                "serviceTier",
                "inputItems",
            )
        require(request.keys().asSequence().all { it in allowed })
        val files = request.array("attachments")?.let(::attachments) ?: emptyList()
        val schema = if (request.has("outputSchema")) requireNotNull(request.optJSONObject("outputSchema")) else null
        val collab =
            if (request.has(
                    "collaborationMode",
                )
            ) {
                requireNotNull(request.optJSONObject("collaborationMode"))
            } else {
                null
            }
        return SendOptions(
            selection = request.selection(),
            stream = request.boolean("stream") ?: true,
            attachments = files,
            outputSchema = schema,
            onEvent = if (request.boolean("events") == true) requireNotNull(onEvent) else null,
            collaborationMode = collab,
            personality = request.string("personality"),
            summary = request.string("summary"),
            serviceTier = request.string("serviceTier"),
            inputItems = request.array("inputItems")?.let(::inputItems) ?: emptyList(),
        )
    }

    fun live(request: JSONObject): LiveStartOptions {
        val items =
            request.array("initialItems")?.let { rows ->
                require(rows.length() <= 32)
                (0 until rows.length()).map { i ->
                    val row = requireNotNull(rows.optJSONObject(i))
                    require(row.length() == 2)
                    LiveContextItem(requireNotNull(row.string("role")), requireNotNull(row.string("text")))
                }
            } ?: emptyList()
        return LiveStartOptions(
            request.string("prompt"),
            request.string("instructions"),
            request.boolean("includeStartupContext") ?: true,
            items,
            request.string("model"),
            request.string("endInstructions"),
            request.boolean("clientManagedHandoffs"),
            request.boolean("delegationAckFiller"),
        )
    }

    fun voiceCatalog(reply: JSONObject): VoiceCatalog {
        val rows = requireNotNull(reply.optJSONArray("voices"))
        require(rows.length() <= 512 && reply.has("currentVoice"))
        val voices =
            (0 until rows.length()).map { i ->
                val row = requireNotNull(rows.optJSONObject(i))
                NearcordVoice(
                    requireNotNull(row.string("voice")).also(::checkVoice),
                    requireNotNull(row.string("name")).also {
                        require(it.isNotBlank())
                        checkText(it, 512, false)
                    },
                )
            }
        require(voices.map { it.voice }.distinct().size == voices.size)
        val current = if (reply.isNull("currentVoice")) null else reply.string("currentVoice")?.also(::checkVoice)
        return VoiceCatalog(voices, current)
    }

    fun checkVoice(id: String) {
        require(id.length <= 128 && id.matches(Regex("[A-Za-z0-9][A-Za-z0-9_.-]*")))
    }
}
