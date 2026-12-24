package com.nearcord.sdk

import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.util.Base64

internal const val TOTAL_ATTACHMENT_BYTES = 8 * 1024 * 1024
internal const val DOWNLOAD_IMAGE_LIMIT = 8 * 1024 * 1024
private const val BINARY_LIMIT = 4 * 1024 * 1024
private const val TEXT_LIMIT = 256 * 1024

/** Immutable upload or downloaded image. The original filename is metadata, never a path. */
class Attachment private constructor(
    val mediaType: String,
    bytes: ByteArray,
    val filename: String?,
    val detail: String?,
    downloaded: Boolean,
) {
    @JvmOverloads
    constructor(
        mediaType: String,
        bytes: ByteArray,
        filename: String? = null,
        detail: String? = null,
    ) : this(mediaType, bytes, filename, detail, false)

    private val content: ByteArray
    val bytes get() = content.copyOf()
    internal val size get() = content.size

    init {
        val maxBytes = if (downloaded) DOWNLOAD_IMAGE_LIMIT else limit(mediaType)
        require(bytes.size in 1..maxBytes)
        if (filename != null) {
            require(
                filename.isNotEmpty() && filename == filename.trim() && filename != "." && ".." !in filename &&
                    '/' !in filename && '\\' !in filename && filename.codePointCount(0, filename.length) <= 128,
            )
            require(
                filename.codePoints().noneMatch {
                    Character.getType(it) == Character.FORMAT.toInt() || it == 0x2028 || it == 0x2029
                },
            )
            checkText(filename, 512, multiline = false)
        }
        require(
            detail == null || (mediaType.startsWith("image/") && detail in setOf("auto", "low", "high", "original")),
        )
        content = bytes.copyOf()
        if (mediaType.startsWith("image/")) require(content.size >= 16)

        fun tag(
            s: String,
            offset: Int = 0,
        ) = content.size >= offset + s.length &&
            s.indices.all { content[it + offset].toInt() and 255 == s[it].code }
        when (mediaType) {
            "image/jpeg" -> {
                require(tag("\u00ff\u00d8\u00ff"))
            }

            "image/png" -> {
                require(tag("\u0089PNG\r\n\u001a\n"))
            }

            "image/webp" -> {
                require(tag("RIFF") && tag("WEBP", 8))
            }

            "audio/wav" -> {
                require(tag("RIFF") && tag("WAVE", 8))
            }

            "audio/mpeg" -> {
                require(content.size >= 4 && (tag("ID3") || mpegFrame(content)))
            }

            "audio/mp4", "audio/m4a" -> {
                require(content.size >= 12 && tag("ftyp", 4))
            }

            "audio/ogg" -> {
                require(content.size >= 12 && tag("OggS"))
            }

            "application/pdf" -> {
                require(content.size >= 8 && tag("%PDF-"))
            }

            else -> {
                val text =
                    try {
                        Charsets.UTF_8
                            .newDecoder()
                            .decode(ByteBuffer.wrap(content))
                            .toString()
                    } catch (
                        _: CharacterCodingException,
                    ) {
                        throw IllegalArgumentException("Invalid UTF-8")
                    }
                require(text.none { it.isISOControl() && it !in "\r\n\t" })
                if (mediaType == "application/json") AttachmentJson(text).validate()
            }
        }
    }

    fun toJson() =
        JSONObject()
            .put("mediaType", mediaType)
            .put("filename", filename)
            .put("detail", detail)
            .put("data", Base64.getUrlEncoder().withoutPadding().encodeToString(content))

    companion object {
        internal fun limit(type: String) = requireNotNull(byteLimit(type)) { "Unsupported MIME type" }

        internal fun byteLimit(type: String): Int? =
            when (type) {
                "text/plain", "text/csv", "application/json" -> TEXT_LIMIT

                "image/jpeg", "image/png", "image/webp", "audio/wav", "audio/mpeg", "audio/mp4", "audio/m4a",
                "audio/ogg",
                -> BINARY_LIMIT

                "application/pdf" -> TOTAL_ATTACHMENT_BYTES

                else -> null
            }

        private fun mpegFrame(bytes: ByteArray): Boolean {
            if (bytes.size < 4 || bytes[0].toInt() != -1) return false
            val header = bytes[1].toInt()
            val rates = bytes[2].toInt()
            return header and 0xe0 == 0xe0 && header and 0x18 != 0x08 && header and 6 != 0 &&
                rates and 0xf0 != 0xf0 && rates and 0x0c != 0x0c
        }

        internal fun downloadedImage(
            mediaType: String,
            bytes: ByteArray,
        ): Attachment {
            require(mediaType in setOf("image/jpeg", "image/png", "image/webp"))
            return Attachment(mediaType, bytes, null, null, true)
        }

        @JvmStatic @JvmOverloads
        fun jpeg(
            bytes: ByteArray,
            filename: String? = null,
            detail: String? = null,
        ) = Attachment("image/jpeg", bytes, filename, detail)

        @JvmStatic @JvmOverloads
        fun png(
            bytes: ByteArray,
            filename: String? = null,
            detail: String? = null,
        ) = Attachment("image/png", bytes, filename, detail)

        @JvmStatic @JvmOverloads
        fun webp(
            bytes: ByteArray,
            filename: String? = null,
            detail: String? = null,
        ) = Attachment("image/webp", bytes, filename, detail)

        @JvmStatic @JvmOverloads
        fun audio(
            mediaType: String,
            bytes: ByteArray,
            filename: String? = null,
        ): Attachment {
            require(mediaType.startsWith("audio/"))
            return Attachment(mediaType, bytes, filename)
        }

        @JvmStatic @JvmOverloads
        fun pdf(
            bytes: ByteArray,
            filename: String? = null,
        ) = Attachment("application/pdf", bytes, filename)

        @JvmStatic @JvmOverloads
        fun json(
            bytes: ByteArray,
            filename: String? = null,
        ) = Attachment("application/json", bytes, filename)

        @JvmStatic @JvmOverloads
        fun text(
            bytes: ByteArray,
            filename: String? = null,
        ) = Attachment("text/plain", bytes, filename)

        @JvmStatic @JvmOverloads
        fun csv(
            bytes: ByteArray,
            filename: String? = null,
        ) = Attachment("text/csv", bytes, filename)
    }
}

/** Android's org.json accepts comments, unquoted keys and trailing commas. Validate RFC 8259
 * syntax directly with bounded nesting, without constructing a second telemetry object tree. */
internal class AttachmentJson(
    private val input: String,
) {
    private var pos = 0

    private fun peek() = input.getOrNull(pos)

    private fun space() {
        while (pos < input.length && input[pos] in " \t\r\n") pos++
    }

    private fun take(c: Char): Boolean {
        if (peek() != c) return false
        pos++
        return true
    }

    fun validate() {
        value(0)
        space()
        require(pos == input.length)
    }

    private fun value(depth: Int) {
        space()
        when (peek()) {
            '{', '[' -> {
                require(depth < 12)
                val obj = input[pos++] == '{'
                val end = if (obj) '}' else ']'
                space()
                if (take(end)) return
                do {
                    if (obj) {
                        space()
                        string()
                        space()
                        require(take(':'))
                    }
                    value(depth + 1)
                    space()
                } while (take(','))
                require(take(end))
            }

            '"' -> {
                string()
            }

            't' -> {
                literal("true")
            }

            'f' -> {
                literal("false")
            }

            'n' -> {
                literal("null")
            }

            else -> {
                number()
            }
        }
    }

    private fun literal(token: String) {
        require(input.startsWith(token, pos))
        pos += token.length
    }

    private fun string() {
        require(take('"'))
        while (!take('"')) {
            require(pos < input.length)
            val c = input[pos++]
            require(c >= ' ')
            if (c == '\\') {
                require(pos < input.length)
                when (input[pos++]) {
                    'u' -> {
                        repeat(4) {
                            require(pos < input.length && input[pos++] in "0123456789abcdefABCDEF")
                        }
                    }

                    '"', '\\', '/', 'b', 'f', 'n', 'r', 't' -> {
                        Unit
                    }

                    else -> {
                        throw IllegalArgumentException("Invalid JSON escape")
                    }
                }
            }
        }
    }

    private fun digits() {
        val start = pos
        while (peek() in '0'..'9') pos++
        require(pos > start)
    }

    private fun number() {
        val start = pos
        take('-')
        if (!take('0')) digits()
        if (take('.')) digits()
        if (take('e') || take('E')) {
            if (!take('+')) take('-')
            digits()
        }
        require(input.substring(start, pos).toDoubleOrNull()?.isFinite() == true)
    }
}
