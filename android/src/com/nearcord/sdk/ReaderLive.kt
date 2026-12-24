package com.nearcord.sdk

import org.json.JSONObject

/** A completed speech segment from the closing call's local Codex history. */
data class LiveTranscriptLine(
    val id: String,
    val role: String,
    val text: String,
)

/** Owned by the same serial worker as the paired client and its current thread. */
internal class ReaderLive(
    private val client: TransportSessionClient,
) {
    @Volatile private var current: String? = null
    private var lastStopped: String? = null
    private var lastStoppedThread: String? = null
    private var lastLines: List<LiveTranscriptLine>? = null

    @Volatile private var functions: LiveFunctionChannel? = null

    @Volatile private var connected = false

    @Volatile private var revoked = false
    val sessionId: String? get() = if (revoked) null else current
    val active: Boolean get() = sessionId != null

    fun revoke() {
        revoked = true
        functions?.close()
    }

    @Synchronized fun start(
        sdp: String,
        sessionId: String,
        options: LiveStartOptions,
    ): String {
        if (revoked) throw NearcordException("Connection closed.")
        if (active) throw NearcordException("A voice call is already active.")
        if (!ID.matches(sessionId) || !audioSdp(sdp)) throw NearcordException("Invalid Live voice SDP offer.")
        val channel =
            options.liveFunctions?.let { catalog ->
                LiveFunctionChannel(catalog, client, sessionId, options.functionSpeech) {
                    !revoked && connected &&
                        current == sessionId
                }.also(catalog::bind)
            }
        val body =
            try {
                JSONObject().put("sdp", sdp).put("sessionId", sessionId).also(options::applyTo)
            } catch (e: Exception) {
                channel?.close()
                throw e
            }
        functions = channel
        lastStopped = null
        lastLines = null
        current = sessionId
        val signal = TransportCancellation()
        try {
            val reply = client.liveRequest(false, body, signal, options.liveFunctions)
            val answer = reply.opt("sdp") as? String
            if (reply.length() != 1 || answer == null ||
                !audioSdp(answer)
            ) {
                throw NearcordException("The computer did not return a Live voice SDP answer.")
            }
            if (revoked) throw NearcordException("Connection closed.")
            connected = true
            channel?.start(checkNotNull(client.currentThreadId))
            return answer
        } catch (error: Exception) {
            connected = false
            channel?.close()
            functions = null
            if (client.currentThreadId == null || signal.requestQueued == false ||
                (error is NearcordException && !client.isTransportInterruption(error)) || revoked
            ) {
                current = null
            } else {
                // Bridge may already be carrying audio. Keep the ID if the cleanup reply is also lost.
                try {
                    close()
                } catch (_: Exception) {
                }
            }
            throw error
        }
    }

    @Synchronized fun append(
        sessionId: String,
        text: String,
        role: String,
    ) {
        if (revoked || !connected || current != sessionId) throw NearcordException("This voice call has ended.")
        require(role == "developer" || role == "user")
        require(text.isNotBlank())
        checkText(text, 8192)
        client.appendLiveText(sessionId, text, role)
    }

    @Synchronized fun speak(
        sessionId: String,
        text: String,
    ) {
        if (revoked || !connected ||
            current != sessionId
        ) {
            throw NearcordException("This voice call has ended.", "live_inactive")
        }
        require(text.isNotBlank())
        checkText(text, 8192)
        client.speakLive(sessionId, text)
    }

    @Synchronized fun stop(sessionId: String): List<LiveTranscriptLine>? {
        if (revoked) return null
        if (current != sessionId) {
            if (current != null || lastStopped != sessionId || lastStoppedThread != client.currentThreadId) return null
            return lastLines
        }
        connected = false
        functions?.close()
        functions = null
        val reply = client.liveRequest(true, JSONObject().put("sessionId", sessionId))
        if (reply.opt("stopped") != true) throw NearcordException("The computer did not confirm stopping the voice call.")
        lastLines = parseLines(reply)
        lastStopped = sessionId
        lastStoppedThread = client.currentThreadId
        current = null
        return lastLines
    }

    private fun parseLines(reply: JSONObject): List<LiveTranscriptLine>? {
        if (reply.opt("transcriptsComplete") != true) return null
        val items = reply.optJSONArray("transcripts") ?: return null
        if (items.length() > 4096) return null
        val ids = HashSet<String>()
        val lines = ArrayList<LiveTranscriptLine>(items.length())
        for (index in 0 until items.length()) {
            val item = items.optJSONObject(index) ?: return null
            val id = item.opt("id") as? String ?: return null
            val role = item.opt("role") as? String ?: return null
            val text = item.opt("text") as? String ?: return null
            if (id.isEmpty() || id.length > 256 || !ids.add(id) ||
                (role != "user" && role != "assistant") || text.isBlank()
            ) {
                return null
            }
            lines.add(LiveTranscriptLine(id, role, text))
        }
        return lines
    }

    /** Close only this instance's negotiated call, then prevent further starts. */
    @Synchronized fun retire() {
        try {
            close()
        } catch (_: Exception) {
        } finally {
            revoked = true
        }
    }

    @Synchronized fun close() {
        val id = current ?: return
        stop(id)
    }

    companion object {
        private val ID = Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")

        private fun audioSdp(value: String) =
            value.toByteArray().size <= 65536 &&
                (value.startsWith("v=0\r\n") || value.startsWith("v=0\n")) && value.contains("\nm=audio ") &&
                !value.contains("\nm=video ")
    }
}
