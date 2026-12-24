package com.nearcord.sdk

import org.json.JSONArray
import org.json.JSONObject

private val harnessIdPattern = Regex("[a-z][a-z0-9_-]{0,63}")

internal fun checkHarnessId(id: String) {
    require(harnessIdPattern.matches(id)) { "Invalid harnessId" }
}

data class HarnessCapabilities(
    val streaming: Boolean,
    val acceptedMediaTypes: List<String>,
    val structuredOutput: Boolean,
    val voiceLive: Boolean,
    val liveSpeech: Boolean,
    val liveFunctions: Boolean,
    val liveTransport: String,
    val interactiveAgent: Boolean,
    val turnEvents: Boolean,
    val maxAccess: AccessLevel?,
) {
    fun toJson() =
        JSONObject()
            .put("streaming", streaming)
            .put("acceptedMediaTypes", JSONArray(acceptedMediaTypes))
            .put("structuredOutput", structuredOutput)
            .put("voiceLive", voiceLive)
            .put("liveSpeech", liveSpeech)
            .put("liveFunctions", liveFunctions)
            .put("liveTransport", liveTransport)
            .put("interactiveAgent", interactiveAgent)
            .put("turnEvents", turnEvents)
            .put("maxAccess", maxAccess?.wireName ?: JSONObject.NULL)
}

data class HarnessDescriptor(
    val id: String,
    val name: String,
    val status: String,
    val enabled: Boolean,
    val capabilities: HarnessCapabilities,
) {
    fun toJson() =
        JSONObject()
            .put("id", id)
            .put("name", name)
            .put("status", status)
            .put("enabled", enabled)
            .put("capabilities", capabilities.toJson())
}

data class BridgeCapabilities(
    val protocolVersion: Int,
    val bridgeVersion: String,
    val defaultHarness: String,
    val harnesses: List<HarnessDescriptor>,
) {
    fun toJson() =
        JSONObject()
            .put("protocolVersion", protocolVersion)
            .put("bridgeVersion", bridgeVersion)
            .put("defaultHarness", defaultHarness)
            .put("harnesses", JSONArray(harnesses.map { it.toJson() }))

    internal companion object {
        fun parse(reply: JSONObject): BridgeCapabilities =
            try {
                fun JSONObject.string(key: String) =
                    requireNotNull(opt(key) as? String).also {
                        require(it.isNotBlank())
                        checkText(it, 128, multiline = false)
                    }

                fun JSONObject.flag(key: String) = requireNotNull(opt(key) as? Boolean)
                val rows = requireNotNull(reply.optJSONArray("harnesses"))
                require(rows.length() in 1..64 && reply.opt("protocolVersion") == 2)
                val harnesses =
                    (0 until rows.length()).map { i ->
                        val row = requireNotNull(rows.optJSONObject(i))
                        val caps = requireNotNull(row.optJSONObject("capabilities"))
                        val types = requireNotNull(caps.optJSONArray("acceptedMediaTypes"))
                        require(types.length() <= 64)
                        val media =
                            (0 until types.length()).map { j ->
                                requireNotNull(
                                    types.opt(j) as? String,
                                ).also { require(Attachment.byteLimit(it) != null) }
                            }
                        require(media.distinct().size == media.size)
                        val maxAccess = if (caps.isNull("maxAccess")) null else SdkOptions.access(caps.opt("maxAccess"))
                        HarnessDescriptor(
                            row.string("id").also(::checkHarnessId),
                            row.string("name"),
                            row.string("status"),
                            row.flag("enabled"),
                            HarnessCapabilities(
                                caps.flag("streaming"),
                                media,
                                caps.flag("structuredOutput"),
                                caps.flag("voiceLive"),
                                caps.flag("liveSpeech"),
                                caps.flag("liveFunctions"),
                                caps.string("liveTransport"),
                                caps.flag("interactiveAgent"),
                                caps.flag("turnEvents"),
                                maxAccess,
                            ),
                        )
                    }
                val default = reply.string("defaultHarness")
                require(harnesses.map { it.id }.distinct().size == harnesses.size && harnesses.any { it.id == default })
                BridgeCapabilities(2, reply.string("bridgeVersion"), default, harnesses)
            } catch (_: IllegalArgumentException) {
                throw NearcordException("The computer returned an invalid capabilities list.")
            }
    }
}
