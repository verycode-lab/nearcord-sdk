package com.nearcord.sdk

internal object TextReply {
    const val NDJSON = "application/x-ndjson"
    const val MAX_BYTES = 1024 * 1024

    // A JSON string can encode one control character as six ASCII bytes.
    const val MAX_LINE_BYTES = 6 * MAX_BYTES + 128

    fun requireSize(text: String): String {
        if (text.toByteArray().size > MAX_BYTES) throw NearcordException("Response from the computer is too large.")
        return text
    }
}
