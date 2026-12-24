package com.nearcord.sdk

import org.json.JSONArray
import org.json.JSONObject

data class ChatSummary(
    val id: String,
    val title: String,
    val updatedAt: Long,
)

data class ChatMessage
    @JvmOverloads
    constructor(
        val id: String,
        val role: String,
        val text: String,
        val imageCount: Int = 0,
        val imageIds: List<String> = emptyList(),
        val audioCount: Int = 0,
        val inputItems: List<CodexInputItem> = emptyList(),
    )

data class ChatListPage(
    val chats: List<ChatSummary>,
    val nextCursor: String?,
) {
    fun toJson(): JSONObject =
        pageJson(
            "chats",
            chats.map {
                JSONObject().put("id", it.id).put("title", it.title).put("updatedAt", it.updatedAt)
            },
            nextCursor,
        )
}

data class ChatHistoryPage
    @JvmOverloads
    constructor(
        val messages: List<ChatMessage>,
        val nextCursor: String?,
        val access: AccessLevel = AccessLevel.CHAT,
    ) {
        fun toJson(): JSONObject =
            pageJson(
                "messages",
                messages.map {
                    JSONObject().put("id", it.id).put("role", it.role).put("text", it.text).apply {
                        if (it.audioCount > 0) put("audioCount", it.audioCount)
                        if (it.imageCount > 0) put("imageCount", it.imageCount)
                        if (it.imageIds.isNotEmpty()) put("imageIds", JSONArray(it.imageIds))
                        if (it.inputItems.isNotEmpty()) {
                            put(
                                "inputItems",
                                JSONArray(it.inputItems.map(CodexInputItem::toJson)),
                            )
                        }
                    }
                },
                nextCursor,
            ).put("access", access.wireName)
    }

private fun pageJson(
    key: String,
    rows: List<JSONObject>,
    cursor: String?,
) = JSONObject().put(key, JSONArray(rows)).put("nextCursor", cursor ?: JSONObject.NULL)

private fun invalid(): Nothing = throw NearcordException("Invalid thread history format from the computer.")

private val imageIdPattern =
    Regex("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.(?:jpg|png|webp)")

internal fun checkedImageId(id: String): String = id.takeIf(imageIdPattern::matches) ?: invalid()

internal fun checkedThread(id: String): String {
    if (!id.matches(Regex("[A-Za-z0-9_-]{1,128}"))) throw NearcordException("Invalid thread ID.")
    return id
}

internal fun checkedCursor(cursor: String): String {
    if (cursor.isEmpty() || cursor.toByteArray().size > 4096) invalid()
    return cursor
}

private fun JSONObject.cursor() =
    if (isNull("nextCursor")) {
        null
    } else {
        checkedCursor(opt("nextCursor") as? String ?: invalid())
    }

private fun JSONObject.string(key: String) = opt(key) as? String ?: invalid()

private fun JSONObject.rows(key: String): List<JSONObject> {
    val items = optJSONArray(key) ?: invalid()
    if (items.length() > 4096) invalid()
    return (0 until items.length()).map { items.optJSONObject(it) ?: invalid() }
}

internal fun parseChatList(data: JSONObject): ChatListPage {
    val chats =
        data.rows("chats").map {
            val updated = it.opt("updatedAt")
            if (updated !is Int && updated !is Long) invalid()
            val seconds = (updated as Number).toLong()
            if (seconds < 0) invalid()
            ChatSummary(checkedThread(it.string("id")), it.string("title"), seconds)
        }
    return ChatListPage(chats, data.cursor())
}

private fun JSONObject.count(key: String): Int {
    val raw = if (has(key)) opt(key) else return 0
    if (raw !is Int && raw !is Long) invalid()
    return (raw as Number).toLong().takeIf { it in 0L..Int.MAX_VALUE.toLong() }?.toInt() ?: invalid()
}

internal fun parseHistory(data: JSONObject): ChatHistoryPage {
    val messages =
        data.rows("messages").map {
            val id = it.string("id")
            val role = it.string("role")
            if (id.isEmpty() || role !in setOf("user", "assistant")) invalid()
            val count = it.count("imageCount")
            val audioCount = it.count("audioCount")
            if (audioCount > 0 && role != "user") invalid()
            val imageIds =
                if (it.has("imageIds")) {
                    val refs = it.optJSONArray("imageIds") ?: invalid()
                    if (refs.length() !in 1..minOf(count, 4)) invalid()
                    (0 until refs.length()).map { i -> checkedImageId(refs.opt(i) as? String ?: invalid()) }
                } else {
                    emptyList()
                }
            val inputs = if (it.has("inputItems")) it.rows("inputItems").map(CodexInputItem::fromJson) else emptyList()
            ChatMessage(id, role, it.string("text"), count, imageIds, audioCount, inputs)
        }
    val access = if (data.has("access")) AccessLevel.fromWire(data.opt("access")) ?: invalid() else AccessLevel.CHAT
    return ChatHistoryPage(messages, data.cursor(), access)
}
