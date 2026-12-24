package com.nearcord.sdk

import org.json.JSONObject
import java.security.MessageDigest
import java.util.Base64

data class WorkspaceFileEntry(
    val path: String,
    val size: Long,
    val mtimeMs: Long,
    val mediaType: String,
)

data class WorkspaceFileList(
    val files: List<WorkspaceFileEntry>,
    val truncated: Boolean,
)

/** A downloaded workspace artifact. Both the input and returned byte arrays are copied. */
class WorkspaceFile(
    val path: String,
    val size: Long,
    val mtimeMs: Long,
    val sha256: String,
    val mediaType: String,
    bytes: ByteArray,
) {
    private val content = bytes.copyOf()
    val bytes: ByteArray get() = content.copyOf()

    override fun equals(other: Any?) =
        this === other || (
            other is WorkspaceFile &&
                path == other.path && size == other.size && mtimeMs == other.mtimeMs &&
                sha256 == other.sha256 && mediaType == other.mediaType && content.contentEquals(other.content)
        )

    override fun hashCode(): Int {
        var result = path.hashCode()
        result = 31 * result + size.hashCode()
        result = 31 * result + mtimeMs.hashCode()
        result = 31 * result + sha256.hashCode()
        result = 31 * result + mediaType.hashCode()
        return 31 * result + content.contentHashCode()
    }
}

private val invalidPathChars = Regex("""[\\:\p{Cc}\p{Cs}]""")
private val sha256Pattern = Regex("[0-9a-f]{64}")
private const val FILE_BYTE_LIMIT = 8 * 1024 * 1024
private const val BASE64_URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

internal fun checkedWorkspacePath(
    value: String,
    allowRoot: Boolean = false,
): String {
    if (allowRoot && value.isEmpty()) return value
    if (value.length > 512 || value.toByteArray(Charsets.UTF_8).size > 512 ||
        invalidPathChars.containsMatchIn(value) || value.split('/').any { it.isEmpty() || it == "." || it == ".." }
    ) {
        throw NearcordException("A relative path within the thread workspace is required.")
    }
    return value
}

internal fun checkedWorkspaceDigest(value: String): String =
    value.takeIf(sha256Pattern::matches)
        ?: throw NearcordException("A SHA-256 digest of 64 lowercase hex characters is required.")

internal fun checkedWorkspaceLimit(limit: Int): Int =
    limit.takeIf { it in 1..2000 }
        ?: throw NearcordException("Workspace file list limit must be between 1 and 2000.")

private fun invalidReply(): Nothing = throw NearcordException("The computer returned invalid workspace file metadata.")

private fun JSONObject.string(key: String) = opt(key) as? String ?: invalidReply()

private fun JSONObject.integer(key: String): Long =
    when (val value = opt(key)) {
        is Long -> value
        is Int -> value.toLong()
        else -> invalidReply()
    }

private fun JSONObject.entry(): WorkspaceFileEntry =
    WorkspaceFileEntry(
        checkedWorkspacePath(string("path")),
        integer("size").takeIf { it >= 0 } ?: invalidReply(),
        integer("mtimeMs"),
        string("mediaType").takeIf { it.isNotBlank() } ?: invalidReply(),
    )

internal fun parseWorkspaceList(
    reply: JSONObject,
    prefix: String?,
    limit: Int,
): WorkspaceFileList {
    val rows = reply.optJSONArray("files") ?: invalidReply()
    if (rows.length() > limit) invalidReply()
    val files =
        (0 until rows.length()).map { index ->
            val entry = rows.optJSONObject(index)?.entry() ?: invalidReply()
            if (!prefix.isNullOrEmpty() && !entry.path.startsWith("$prefix/")) invalidReply()
            entry
        }
    return WorkspaceFileList(files, reply.opt("truncated") as? Boolean ?: invalidReply())
}

internal fun parseWorkspaceFile(
    reply: JSONObject,
    path: String,
    ifNoneMatch: String?,
): WorkspaceFile? {
    val entry = reply.entry()
    val sha256 = checkedWorkspaceDigest(reply.string("sha256"))
    if (entry.path != path || entry.size > FILE_BYTE_LIMIT) invalidReply()
    if (reply.has("notModified")) {
        if (reply.opt("notModified") != true || sha256 != ifNoneMatch || reply.has("data")) invalidReply()
        return null
    }
    val data = reply.string("data")
    if (data.length.toLong() != (entry.size * 4 + 2) / 3 || data.endsWith('=')) invalidReply()
    // The JDK decoder accepts non-zero unused bits in the last sextet. Enforce canonical unpadded base64url.
    val tailMask =
        when (data.length % 4) {
            2 -> 15
            3 -> 3
            else -> 0
        }
    if (tailMask != 0 && (BASE64_URL_ALPHABET.indexOf(data.last()) and tailMask) != 0) invalidReply()
    val bytes =
        try {
            Base64.getUrlDecoder().decode(data)
        } catch (_: IllegalArgumentException) {
            invalidReply()
        }
    if (bytes.size.toLong() != entry.size) invalidReply()
    val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
    if (digest.indices.any {
            (digest[it].toInt() and 255) != sha256.substring(it * 2, it * 2 + 2).toInt(16)
        }
    ) {
        invalidReply()
    }
    return WorkspaceFile(path, entry.size, entry.mtimeMs, sha256, entry.mediaType, bytes)
}
