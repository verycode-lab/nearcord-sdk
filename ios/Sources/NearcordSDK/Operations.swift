import Foundation

extension NearcordSession {
    public func capabilities() async throws -> BridgeCapabilities {
        let caps = try await sdkDecode(BridgeCapabilities.self, rpc("/v1/capabilities", [:], RPCOptions(limit: 65536)))
        guard caps.protocolVersion == 2, caps.harnesses.contains(where: { $0.id == caps.defaultHarness }) else {
            throw sdkMalformed("harnesses")
        }
        return caps
    }

    public func modelCatalog(harnessId: String? = nil) async throws -> ModelCatalog {
        try await sdkDecode(ModelCatalog.self, rpc("/v1/models", harnessBody(harnessId), RPCOptions(limit: 512 << 10)))
    }

    public func listProjects(harnessId: String? = nil) async throws -> [CodexProject] {
        let rows = try await rpc("/v1/projects", harnessBody(harnessId)).requiredObjects("projects")
        return try rows.map { row in
            let roots = try (row["roots"]?.array ?? []).map { value in
                guard let path = value.string ?? value.object?["path"]?.string else { throw sdkMalformed("roots") }
                return path
            }
            return try CodexProject(id: row.requiredString("id"), name: row.requiredString("name"), roots: roots)
        }
    }

    public func collaborationModes(harnessId: String? = nil) async throws -> [JSONValue] {
        guard let rows = try await rpc("/v1/collaboration-modes", harnessBody(harnessId))["modes"]?.array else {
            throw sdkMalformed("modes")
        }
        return rows
    }

    public func skills(harnessId: String? = nil) async throws -> [JSONValue] {
        guard let rows = try await rpc("/v1/skills", harnessBody(harnessId))["skills"]?.array else {
            throw sdkMalformed("skills")
        }
        return rows
    }

    public func newThread(_ options: ThreadOptions = ThreadOptions()) async throws -> String {
        try beginSelectingThread()
        defer { changingThread = false }
        let id = try await createThread(options)
        currentThreadId = id
        return id
    }

    /// Create a chat without changing `currentThreadId`, including while a voice call is active.
    public func newBackgroundThread(_ options: ThreadOptions = ThreadOptions()) async throws -> String {
        try await createThread(options)
    }

    private func beginSelectingThread() throws {
        try requireIdleVoice()
        guard !changingThread else { throw NearcordError("thread_busy") }
        changingThread = true
    }

    func createThread(_ options: ThreadOptions) async throws -> String {
        let id = try await rpc("/v1/threads", options.body(), RPCOptions(limit: 1024)).requiredString("threadId")
        _ = try sdkThreadPath(id)
        return id
    }

    public func listChats(cursor: String? = nil, harnessId: String? = nil) async throws -> ChatListPage {
        try await sdkDecode(
            ChatListPage.self,
            rpc(
                "/v1/threads/list", pageBody(cursor: cursor, harnessId: harnessId),
                RPCOptions(limit: 512 << 10)))
    }

    public func openChat(_ threadId: String) async throws -> ChatHistoryPage {
        try beginSelectingThread()
        defer { changingThread = false }
        let page = try await history(threadId: threadId)
        currentThreadId = threadId
        return page
    }

    public func history(threadId: String, cursor: String? = nil) async throws -> ChatHistoryPage {
        var row = try await rpc(
            try sdkThreadPath(threadId) + "/history", pageBody(cursor: cursor), RPCOptions(limit: 8 << 20))
        if row["access"] == nil { row["access"] = "chat" }
        return try sdkDecode(ChatHistoryPage.self, row)
    }

    public func renameChat(threadId: String, title: String) async throws {
        try checkTitle(title)
        try await confirmed(try sdkThreadPath(threadId) + "/rename", ["title": .string(title)], "renamed")
    }

    public func archiveChat(threadId: String) async throws {
        if let liveId, threadId == liveThread { _ = try await stopLive(sessionId: liveId) }
        try await confirmed(try sdkThreadPath(threadId) + "/archive", [:], "archived")
        if currentThreadId == threadId { currentThreadId = nil }
    }

    public func openOnComputer(threadId: String) async throws {
        try await confirmed(try sdkThreadPath(threadId) + "/open-on-computer", [:], "opened")
    }

    public func compactThread(threadId: String) async throws {
        try await confirmed(try sdkThreadPath(threadId) + "/compact", [:], "compacted")
    }

    public func pendingInteractions(threadId: String, id: String? = nil) async throws -> [CodexInteraction] {
        let path = try sdkThreadPath(threadId) + "/interactions"
        func rows(_ page: JSONObject) throws -> [CodexInteraction] {
            let requests = try page.requiredObjects("interactions").map(CodexInteraction.init)
            guard requests.count <= 16, Set(requests.map(\.id)).count == requests.count else {
                throw sdkMalformed("interactions")
            }
            return requests
        }
        func detail(_ id: String) async throws -> [CodexInteraction] {
            var query: JSONObject = ["id": .string(try interactionID(id))]
            var bytes = Data()
            var offset = 0
            for _ in 0..<512 {
                let page = try await rpc(path, query)
                guard page["chunk"] != nil else {
                    let result = try rows(page)
                    guard result.allSatisfy({ $0.id == id }), offset == 0 || result.isEmpty else {
                        throw sdkMalformed("interactions")
                    }
                    return result
                }
                let chunk = try page.requiredString("chunk")
                let count = chunk.utf16.count
                guard (1...128 * 1024).contains(count) else { throw sdkMalformed("chunk") }
                bytes.append(contentsOf: chunk.utf8)
                offset += count
                if page["nextOffset"] == .null {
                    guard let body = try? JSONDecoder().decode(JSONObject.self, from: bytes) else {
                        throw sdkMalformed("chunk")
                    }
                    let result = try CodexInteraction(body)
                    guard result.id == id else { throw sdkMalformed("interaction id") }
                    return [result]
                }
                guard page["nextOffset"]?.int == offset else { throw sdkMalformed("nextOffset") }
                query["offset"] = .integer(Int64(offset))
            }
            throw sdkMalformed("interactions")
        }
        if let id { return try await detail(id) }
        let page = try await rpc(path, [:])
        guard page["ids"] != nil else { return try rows(page) }
        guard let values = page["ids"]?.array, values.count <= 16 else { throw sdkMalformed("ids") }
        let keys = try values.map { try interactionID($0.string ?? "") }
        guard Set(keys).count == keys.count else { throw sdkMalformed("ids") }
        var result: [CodexInteraction] = []
        for key in keys { result += try await detail(key) }
        return result
    }

    public func respondInteraction(threadId: String, id: String, response: InteractionResponse) async throws {
        var body = try response.makeBody()
        body["id"] = .string(try interactionID(id))
        try await confirmed(try sdkThreadPath(threadId) + "/interactions/respond", body, "resolved")
    }

    public func readImage(threadId: String, imageId: String) async throws -> Attachment {
        let parts = imageId.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 2, ["jpg", "png", "webp"].contains(parts[1]), (try? interactionID(String(parts[0]))) != nil
        else {
            throw sdkInvalid("imageId")
        }
        let row = try await rpc(
            try sdkThreadPath(threadId) + "/image", ["id": .string(imageId)], RPCOptions(limit: 12 << 20))
        let expected = parts[1] == "jpg" ? "image/jpeg" : "image/" + String(parts[1])
        guard row.count == 2, row["mediaType"]?.string == expected else { throw sdkMalformed("image") }
        return try Attachment(
            mediaType: expected, bytes: fileBytes(row.requiredString("data"), max: 8 << 20),
            downloaded: true)
    }

    public func listWorkspaceFiles(
        threadId: String, prefix: String? = nil, limit: Int? = nil,
        includeHidden: Bool = false
    ) async throws -> WorkspaceFileList {
        var body: JSONObject = [:]
        if let prefix { body["prefix"] = .string(try workspacePath(prefix, root: true)) }
        if let limit {
            guard (1...2000).contains(limit) else { throw sdkInvalid("limit") }
            body["limit"] = .integer(Int64(limit))
        }
        if includeHidden { body["includeHidden"] = true }
        let row = try await rpc(try sdkThreadPath(threadId) + "/workspace/list", body, RPCOptions(limit: 2 << 20))
        let files = try row.requiredObjects("files").map(WorkspaceFileEntry.init)
        guard let truncated = row["truncated"]?.bool, files.count <= limit ?? 500 else { throw sdkMalformed("files") }
        if let prefix, !prefix.isEmpty, !files.allSatisfy({ $0.path.utf8.starts(with: (prefix + "/").utf8) }) {
            throw sdkMalformed("workspace prefix")
        }
        return WorkspaceFileList(files: files, truncated: truncated)
    }

    public func readWorkspaceFile(threadId: String, path: String) async throws -> WorkspaceFile {
        guard let file = try await downloadWorkspaceFile(threadId, path, nil) else {
            throw sdkMalformed("workspace file")
        }
        return file
    }

    public func readWorkspaceFileIfChanged(threadId: String, path: String, ifNoneMatchSha256: String) async throws
        -> WorkspaceFile?
    {
        guard validDigest(ifNoneMatchSha256) else { throw sdkInvalid("ifNoneMatchSha256") }
        return try await downloadWorkspaceFile(threadId, path, ifNoneMatchSha256)
    }

    private func downloadWorkspaceFile(_ threadId: String, _ path: String, _ digest: String?) async throws
        -> WorkspaceFile?
    {
        var body: JSONObject = ["path": .string(try workspacePath(path))]
        body["ifNoneMatch"] = digest.map(JSONValue.string)
        let reply = try await rpc(try sdkThreadPath(threadId) + "/workspace/read", body, RPCOptions(limit: 12 << 20))
        return try WorkspaceFile.parse(reply, path: path, digest: digest)
    }
}
