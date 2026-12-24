package com.nearcord.sdk

import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.io.IOException
import java.net.Socket
import java.util.Base64
import java.util.UUID

/**
 * Request to start a hardware-encoded 1080p60 WebCodecs Annex-B game stream on the paired computer.
 * Exactly one of [preset] (e.g. `"solaris-ridge"`) or [threadId] (for a Codex WORKSPACE game) must be set.
 */
data class GameStreamRequest
    @JvmOverloads
    constructor(
        val preset: String? = null,
        val threadId: String? = null,
        val entryFile: String? = null,
        val width: Int = 1920,
        val height: Int = 1080,
        val fps: Int = 60,
        val bitrateKbps: Int = 12_000,
        val tvRemoteAutoGas: Boolean = true,
    ) {
        internal fun toJson(): JSONObject {
            val hasPreset = !preset.isNullOrBlank()
            val hasThread = !threadId.isNullOrBlank()
            if (hasPreset == hasThread) {
                throw NearcordException("Specify either preset or threadId to start a stream.")
            }
            return JSONObject().apply {
                if (hasPreset) put("preset", preset!!.trim())
                if (hasThread) put("threadId", checkedThread(threadId!!))
                if (!entryFile.isNullOrBlank()) put("entryFile", checkedWorkspacePath(entryFile.trim()))
                put("width", width.coerceIn(640, 1920))
                put("height", height.coerceIn(360, 1080))
                put("fps", fps.coerceIn(24, 60))
                put("bitrateKbps", bitrateKbps.coerceIn(2500, 30_000))
                put("tvRemoteAutoGas", tvRemoteAutoGas)
            }
        }
    }

/**
 * Active direct `TCP_NODELAY` Annex-B H.264 + PCM game stream session returned by
 * [NearcordSession.startGameStream] for native Android `SurfaceView` + `MediaCodec` playback.
 */
class GameStreamSession(
    val sessionId: String,
    val port: Int,
    streamKey: String,
    val hosts: List<String>,
    val width: Int,
    val height: Int,
    val fps: Int,
    val codec: String,
    val audioSampleRate: Int,
    val audioChannels: Int,
) : Closeable {
    private var key: ByteArray? =
        Base64.getUrlDecoder().decode(
            streamKey.also {
                require(isV2Key(it) && validStreamId(sessionId) && port in 1..65535) { "Invalid game session." }
            },
        )

    /** Authenticate a connected socket. The SDK owns the socket from this point. */
    @Throws(IOException::class)
    fun openChannel(socket: Socket): GameStreamChannel {
        val copy = synchronized(this) { key?.copyOf() }
        if (copy == null) {
            socket.close()
            throw IOException("Game session is closed.")
        }
        return GameStreamChannel.open(socket, sessionId, copy)
    }

    @Synchronized
    override fun close() {
        key?.fill(0)
        key = null
    }
}

private fun validStreamId(id: String): Boolean =
    id.length == 36 && runCatching { UUID.fromString(id).toString() == id }.getOrDefault(false)

internal fun parseGameStreamSession(reply: JSONObject): GameStreamSession {
    val sessionId =
        (reply.opt("sessionId") as? String)?.takeIf(::validStreamId)
            ?: throw NearcordException("The computer did not return a game stream ID.")
    val port = reply.optInt("port", 0)
    if (port !in 1..65535) {
        throw NearcordException("The computer returned an invalid video stream port.")
    }
    val streamKey =
        (reply.opt("streamKey") as? String)?.takeIf(::isV2Key)
            ?: throw NearcordException("The computer did not return a video stream key.")
    val hostsArr = reply.opt("hosts") as? JSONArray
    val hosts = mutableListOf<String>()
    if (hostsArr != null) {
        for (i in 0 until hostsArr.length()) {
            val h = (hostsArr.opt(i) as? String)?.trim().orEmpty()
            if (h.isNotEmpty() && !hosts.contains(h)) hosts.add(h)
        }
    }
    val width = reply.optInt("width", 1920)
    val height = reply.optInt("height", 1080)
    val fps = reply.optInt("fps", 60)
    val codec = (reply.opt("codec") as? String)?.takeIf { it.isNotBlank() } ?: "video/avc"
    val audioSampleRate = reply.optInt("audioSampleRate", 24_000)
    val audioChannels = reply.optInt("audioChannels", 1)
    return GameStreamSession(
        sessionId = sessionId,
        port = port,
        streamKey = streamKey,
        hosts = hosts,
        width = width,
        height = height,
        fps = fps,
        codec = codec,
        audioSampleRate = audioSampleRate,
        audioChannels = audioChannels,
    )
}
