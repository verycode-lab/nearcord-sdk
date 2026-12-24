package com.nearcord.sdk

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.Base64

internal class MockWorkspace(
    initial: Map<String, ByteArray>,
) {
    private class File(
        val path: String,
        val data: ByteArray,
        val modified: Long,
    ) {
        val mediaType =
            when (
                path.substringAfterLast('/').let { name ->
                    if (name.lastIndexOf('.') > 0) name.substringAfterLast('.').lowercase() else ""
                }
            ) {
                "html" -> "text/html"
                "css" -> "text/css"
                "js", "mjs" -> "application/javascript"
                "wav" -> "audio/wav"
                "mp3" -> "audio/mpeg"
                "ogg" -> "audio/ogg"
                "glb" -> "model/gltf-binary"
                "gltf" -> "model/gltf+json"
                "woff2" -> "font/woff2"
                "gif" -> "image/gif"
                "mp4" -> "video/mp4"
                "json" -> "application/json"
                "txt" -> "text/plain"
                "md" -> "text/markdown"
                "csv" -> "text/csv"
                "png" -> "image/png"
                "webp" -> "image/webp"
                "jpg", "jpeg" -> "image/jpeg"
                "svg" -> "image/svg+xml"
                "pdf" -> "application/pdf"
                "wasm" -> "application/wasm"
                else -> "application/octet-stream"
            }
        val digest by lazy {
            MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it) }
        }

        fun info() =
            JSONObject()
                .put("path", path)
                .put("size", data.size)
                .put("mtimeMs", modified)
                .put("mediaType", mediaType)
    }

    private val files = sortedMapOf<String, File>()

    init {
        update(initial, emptyList())
    }

    fun snapshot() = files.mapValues { it.value.data.copyOf() }

    fun update(
        changed: Map<String, ByteArray>,
        removed: List<String>,
    ) {
        val now = System.currentTimeMillis()
        val updates = changed.map { (path, data) -> File(checkedWorkspacePath(path), data.copyOf(), now) }
        removed.map { checkedWorkspacePath(it) }.forEach { files.remove(it) }
        updates.forEach { files[it.path] = it }
    }

    fun list(body: JSONObject): JSONObject {
        val prefix = body.optString("prefix", "")
        val limit = body.optInt("limit", 500)
        val hidden = body.opt("includeHidden") == true
        val directory = if (prefix.isEmpty()) "" else "$prefix/"
        val result = JSONArray()
        var exists = directory.isEmpty()
        var truncated = false
        for (file in files.values) {
            if (!file.path.startsWith(directory)) continue
            exists = true
            val parts = file.path.removePrefix(directory).split('/')
            if (!hidden && parts.any { it.startsWith('.') }) continue
            if (parts.dropLast(1).any { it == ".git" || it == "node_modules" }) continue
            if (parts.size > 16) {
                truncated = true
                continue
            }
            if (result.length() == limit) {
                truncated = true
                break
            }
            result.put(file.info())
        }
        if (!exists) throw httpFailure(404, "not_found", true)
        return JSONObject().put("files", result).put("truncated", truncated)
    }

    fun read(body: JSONObject): JSONObject {
        val file = files[body.getString("path")] ?: throw httpFailure(404, "not_found", true)
        if (file.data.size > 8 * 1024 * 1024) throw httpFailure(413, "file_too_large", true)
        val reply = file.info().put("sha256", file.digest)
        return if (body.opt("ifNoneMatch") == file.digest) {
            reply.put("notModified", true)
        } else {
            reply.put("data", Base64.getUrlEncoder().withoutPadding().encodeToString(file.data))
        }
    }
}
