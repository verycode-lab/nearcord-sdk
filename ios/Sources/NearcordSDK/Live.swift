import Foundation

private func liveAudioSDP(_ s: String) -> Bool {
    s.utf8.count <= 65536 && (s.hasPrefix("v=0\r\n") || s.hasPrefix("v=0\n"))
        && s.range(of: "\nm=audio ", options: .literal) != nil && s.range(of: "\nm=video ", options: .literal) == nil
}

extension NearcordSession {
    public func voiceCatalog(harnessId: String? = nil) async throws -> VoiceCatalog {
        try await sdkDecode(VoiceCatalog.self, rpc("/v1/voices", harnessBody(harnessId), RPCOptions(limit: 1 << 20)))
    }

    public func selectVoice(_ voice: String, harnessId: String? = nil) async throws {
        guard voice.range(of: #"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}\z"#, options: .regularExpression) != nil else {
            throw sdkInvalid("voice")
        }
        var body = try harnessBody(harnessId)
        body["voice"] = .string(voice)
        guard try await rpc("/v1/voices/select", body)["currentVoice"]?.string == voice else {
            throw sdkMalformed("currentVoice")
        }
    }

    public func startLive(sessionId: String, offerSdp: String, options: LiveStartOptions = LiveStartOptions())
        async throws -> String
    {
        guard !changingThread else { throw NearcordError("thread_busy") }
        guard liveId == nil else { throw NearcordError("live_busy") }
        guard UUID(uuidString: sessionId)?.uuidString.lowercased() == sessionId, liveAudioSDP(offerSdp) else {
            throw sdkInvalid("Live offer")
        }

        let channel: LiveFunctionChannel?
        if let catalog = options.liveFunctions {
            let created = LiveFunctionChannel(
                catalog: catalog, session: self, sessionId: sessionId, speech: options.functionSpeech)
            try catalog.bind(created)
            channel = created
        } else {
            channel = nil
        }

        let baseBody: JSONObject
        do {
            var b = try options.body()
            b["sessionId"] = .string(sessionId)
            b["sdp"] = .string(offerSdp)
            baseBody = b
        } catch {
            channel?.close()
            throw error
        }

        let receipt = DispatchReceipt()
        let generation = UUID()
        liveGeneration = generation
        liveId = sessionId
        liveConnected = false
        liveFunctionsChannel = channel
        lastLive = nil

        do {
            let thread: String
            if let currentThreadId {
                thread = currentThreadId
            } else {
                thread = try await createThread(
                    ThreadOptions(
                        mode: "voice",
                        access: options.liveFunctions == nil ? nil : .chat,
                        liveFunctions: options.liveFunctions
                    ))
            }
            guard liveGeneration == generation, liveId == sessionId else { throw NearcordError("live_closed") }
            currentThreadId = thread
            liveThread = thread
            let reply = try await rpc(
                try sdkThreadPath(thread) + "/live", baseBody,
                RPCOptions(limit: 6 * 65536 + 128, onDispatched: { receipt.mark() }))
            let answer = try reply.requiredString("sdp")
            guard reply.count == 1 else { throw sdkMalformed("Live answer") }
            guard liveGeneration == generation, liveId == sessionId else { throw NearcordError("live_closed") }
            guard liveAudioSDP(answer) else { throw sdkMalformed("Live answer") }
            liveConnected = true
            channel?.start(threadId: thread)
            return answer
        } catch {
            channel?.close()
            if liveFunctionsChannel === channel { liveFunctionsChannel = nil }
            if liveGeneration == generation, liveId == sessionId {
                liveConnected = false
                if receipt.dispatched, (error as? NearcordError)?.httpStatus == nil {
                    // Cleanup has an independent cancellation context if the initiating task was cancelled.
                    let cleanup = Task {
                        if self.liveGeneration == generation { _ = try? await self.stopLive(sessionId: sessionId) }
                    }
                    await cleanup.value
                } else {
                    liveId = nil
                    liveThread = nil
                }
            }
            throw error
        }
    }

    public func appendLiveText(sessionId: String, text: String, role: String = "developer") async throws {
        guard liveConnected, liveId == sessionId, let thread = liveThread else { throw NearcordError("live_closed") }
        guard ["developer", "user"].contains(role), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            sdkText(text, max: 8192, multiline: true)
        else { throw sdkInvalid("Live text or role") }
        try await confirmed(
            try sdkThreadPath(thread) + "/live/text",
            ["sessionId": .string(sessionId), "text": .string(text), "role": .string(role)], "appended")
    }

    /// Request a spoken phrase during an active Live call. Requires `capabilities.liveSpeech`.
    public func speakLive(sessionId: String, text: String) async throws {
        guard liveConnected, liveId == sessionId, let thread = liveThread else {
            throw NearcordError("live_inactive", "No active voice session.")
        }
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            sdkText(text, max: 8192, multiline: true)
        else { throw sdkInvalid("Live speech text") }
        try await confirmed(
            try sdkThreadPath(thread) + "/live/speech",
            ["sessionId": .string(sessionId), "text": .string(text)], "requested")
    }

    func liveFunctionRPC(threadId: String, sessionId: String, action: String, body: JSONObject) async throws
        -> JSONObject
    {
        guard liveConnected, liveId == sessionId, liveThread == threadId, currentThreadId == threadId else {
            throw NearcordError("live_inactive", "Voice session is no longer active.")
        }
        return try await rpc(
            try sdkThreadPath(threadId) + "/live/" + action, body, RPCOptions(limit: 48 * 1024, timeout: 20))
    }

    @discardableResult public func stopLive(sessionId: String) async throws -> [LiveTranscriptLine]? {
        let generation = liveGeneration
        if liveId == sessionId && liveThread == nil {
            liveFunctionsChannel?.close()
            liveFunctionsChannel = nil
            liveConnected = false
            liveGeneration = UUID()
            liveId = nil
            return nil
        }
        guard liveId == sessionId, let thread = liveThread else {
            return liveId == nil && lastLive?.id == sessionId && currentThreadId == lastLive?.thread
                ? lastLive?.lines : nil
        }
        liveConnected = false
        liveFunctionsChannel?.close()
        liveFunctionsChannel = nil
        let reply = try await rpc(
            try sdkThreadPath(thread) + "/live/stop", ["sessionId": .string(sessionId)],
            RPCOptions(limit: (1 << 20) + 128))
        guard reply["stopped"]?.bool == true else { throw sdkMalformed("stopped") }
        var lines: [LiveTranscriptLine]?
        if reply["transcriptsComplete"]?.bool == true, let rows = try? reply.requiredObjects("transcripts"),
            rows.count <= 4096
        {
            let decoded = try? rows.map { try sdkDecode(LiveTranscriptLine.self, $0) }
            if let decoded,
                decoded.allSatisfy({ !$0.id.isEmpty && !$0.text.isEmpty && ["user", "assistant"].contains($0.role) }),
                Set(decoded.map(\.id)).count == decoded.count
            {
                lines = decoded
            }
        }
        if liveId == sessionId && liveGeneration == generation {
            liveGeneration = UUID()
            liveId = nil
            liveThread = nil
            lastLive = (sessionId, thread, lines)
        }
        return lines
    }
}
