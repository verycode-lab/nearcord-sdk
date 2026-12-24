package com.nearcord.sdk

import org.json.JSONArray
import org.json.JSONObject

internal fun JSONArray.elements() = (0 until length()).map { opt(it) }

private fun JSONObject.fields() = keys().asSequence().toSet()

internal fun mockEqual(
    a: Any?,
    b: Any?,
): Boolean =
    when {
        a is JSONObject && b is JSONObject -> {
            a.fields() == b.fields() && a.fields().all { mockEqual(a.opt(it), b.opt(it)) }
        }

        a is JSONArray && b is JSONArray -> {
            a.length() == b.length() &&
                (0 until a.length()).all { mockEqual(a.opt(it), b.opt(it)) }
        }

        a is Number && b is Number -> {
            a.toDouble() == b.toDouble()
        }

        else -> {
            a == b
        }
    }

private const val EXEC = "acceptWithExecpolicyAmendment"
private const val NETWORK = "applyNetworkPolicyAmendment"

/** Mirrors the defaults used only when Codex omits the decision list. In particular [] is authoritative. */
internal fun mockOffer(
    kind: InteractionKind,
    raw: JSONObject,
): JSONObject {
    val data = JSONObject(raw.toString())
    if (kind !in setOf(InteractionKind.COMMAND, InteractionKind.FILE_CHANGE)) return data
    if (data.has("availableDecisions")) {
        require(data.optJSONArray("availableDecisions") != null)
        return data
    }
    val choices = JSONArray().put("accept")
    when {
        kind == InteractionKind.FILE_CHANGE -> {
            choices.put("acceptForSession").put("decline")
        }

        data.opt("actionKind") == "humanCommand" || data.opt("kind") == "humanCommand" -> {
            Unit
        }

        !data.isNull("networkApprovalContext") -> {
            choices.put("acceptForSession")
            data
                .optJSONArray("proposedNetworkPolicyAmendments")
                ?.elements()
                ?.firstOrNull { it is JSONObject && it.opt("action") == "allow" }
                ?.let { choices.put(JSONObject().put(NETWORK, JSONObject().put("network_policy_amendment", it))) }
        }

        data.isNull("additionalPermissions") -> {
            data.optJSONArray("proposedExecpolicyAmendment")?.let {
                choices.put(JSONObject().put(EXEC, JSONObject().put("execpolicy_amendment", it)))
            }
        }
    }
    return data.put("availableDecisions", choices.put("cancel"))
}

private fun offered(
    data: JSONObject,
    choice: Any?,
    command: Boolean,
): Boolean {
    val allowed = data.optJSONArray("availableDecisions")?.elements() ?: return false
    if (choice is String) return choice in allowed
    if (!command || choice !is JSONObject || choice.length() != 1) return false
    if (allowed.any { mockEqual(it, choice) }) return true
    val tag = choice.keys().next()
    if (tag !in allowed) return false
    val inner = choice.optJSONObject(tag)?.takeIf { it.length() == 1 } ?: return false
    return when (tag) {
        EXEC -> {
            inner
                .optJSONArray(
                    "execpolicy_amendment",
                )?.let { mockEqual(it, data.optJSONArray("proposedExecpolicyAmendment")) } ==
                true
        }

        NETWORK -> {
            inner.optJSONObject("network_policy_amendment")?.let { amendment ->
                data.optJSONArray("proposedNetworkPolicyAmendments")?.elements()?.any { mockEqual(it, amendment) }
            } == true
        }

        else -> {
            false
        }
    }
}

private fun permissionSubset(
    grants: JSONObject,
    requested: JSONObject,
): Boolean {
    for (field in grants.fields()) {
        if (!requested.has(field)) return false
        if (field !in setOf("network", "fileSystem")) {
            if (!mockEqual(grants.opt(field), requested.opt(field))) return false
            continue
        }
        if (grants.isNull(field)) continue
        val got = grants.optJSONObject(field) ?: return false
        val source = requested.optJSONObject(field) ?: return false
        for (key in got.fields()) {
            if (!source.has(key)) return false
            when {
                field == "network" && key == "enabled" -> {
                    if (got.opt(key) == true &&
                        source.opt(key) != true
                    ) {
                        return false
                    }
                }

                field == "fileSystem" && key in setOf("read", "write", "entries") -> {
                    if (got.isNull(key)) continue
                    val values = got.optJSONArray(key)?.elements() ?: return false
                    val allowed = source.optJSONArray(key)?.elements() ?: return false
                    if (key != "entries") {
                        if (values.any { it !in allowed }) return false
                        continue
                    }
                    val kept = mutableSetOf<Int>()
                    var cursor = 0
                    for (entry in values) {
                        if (entry !is JSONObject) return false
                        while (cursor < allowed.size && !mockEqual(allowed[cursor], entry)) cursor++
                        if (cursor >= allowed.size) return false
                        kept.add(cursor++)
                    }
                    if (values.any { (it as JSONObject).opt("access") != "deny" } &&
                        allowed.indices.any { (allowed[it] as? JSONObject)?.opt("access") == "deny" && it !in kept }
                    ) {
                        return false
                    }
                    if (values.isNotEmpty() && source.has("globScanMaxDepth") &&
                        !mockEqual(got.opt("globScanMaxDepth"), source.opt("globScanMaxDepth"))
                    ) {
                        return false
                    }
                }

                !mockEqual(got.opt(key), source.opt(key)) -> {
                    return false
                }
            }
        }
    }
    return true
}

internal fun mockAccepts(
    request: CodexInteraction,
    answer: JSONObject,
): Boolean {
    val data = request.data
    val choice = answer.opt("decision")
    val negative = choice == "cancel" || choice == "decline"
    return when (request.kind) {
        InteractionKind.COMMAND, InteractionKind.FILE_CHANGE -> {
            offered(
                data,
                choice,
                request.kind == InteractionKind.COMMAND,
            )
        }

        InteractionKind.PERMISSIONS -> {
            if (!answer.isNull("strictAutoReview") && answer.opt("strictAutoReview") !is Boolean) return false
            if (negative) return true
            val requested = data.optJSONObject("permissions") ?: return false
            if (!answer.has("permissions")) return choice == "accept"
            permissionSubset(answer.optJSONObject("permissions") ?: return false, requested)
        }

        InteractionKind.USER_INPUT -> {
            if (negative) return true
            val answers = answer.optJSONObject("answers") ?: return false
            val ids =
                data.optJSONArray("questions")?.elements()?.mapNotNull { (it as? JSONObject)?.opt("id") }
                    ?: return false
            answers.toString().toByteArray().size <= 32 * 1024 &&
                answers.fields().all { key ->
                    val value = answers.opt(key)
                    val list = if (value is JSONObject) value.optJSONArray("answers") else value as? JSONArray
                    key in ids && (value is String || list?.elements()?.all { it is String } == true)
                }
        }

        InteractionKind.MCP_ELICITATION -> {
            val action = answer.opt("action") ?: choice
            if (action == "decline" || action == "cancel") return true
            if (data.opt("mode") == "url") return action == "accept"
            if (action != "accept" && !(choice == "answer" && !answer.has("action"))) return false
            val content = answer.opt("content") ?: answer.opt("answers") ?: JSONObject()
            content is JSONObject && content.toString().toByteArray().size <= 32 * 1024
        }
    }
}
