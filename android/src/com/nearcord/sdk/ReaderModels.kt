package com.nearcord.sdk

import org.json.JSONArray
import org.json.JSONObject

/** A choice for ordinary text turns, using identifiers from the paired host's catalog. */
data class TextModelSelection
    @JvmOverloads
    constructor(
        val model: String,
        val effort: String? = null,
    ) {
        init {
            fun valid(value: String) =
                value.isNotEmpty() && value.length <= 256 && value == value.trim() &&
                    value.none { it.code < 32 || it.code == 127 }
            require(valid(model))
            require(effort == null || valid(effort))
        }

        internal fun applyTo(body: JSONObject) {
            body.put("model", model)
            if (effort != null) body.put("effort", effort)
        }
    }

data class ModelServiceTier(
    val id: String,
    val name: String,
    val description: String,
)

data class TextModel
    @JvmOverloads
    constructor(
        val id: String,
        val displayName: String,
        val supportedReasoningEfforts: List<String>,
        val defaultReasoningEffort: String?,
        val isDefault: Boolean,
        val inputModalities: List<String>? = null,
        val serviceTiers: List<ModelServiceTier>? = null,
        val defaultServiceTier: String? = null,
    )

data class TextModelDefaults(
    val model: String?,
    val effort: String?,
)

data class ModelCatalog(
    val models: List<TextModel>,
    val defaults: TextModelDefaults,
) {
    companion object {
        internal fun parse(data: JSONObject): ModelCatalog {
            fun optional(
                obj: JSONObject,
                field: String,
            ) = if (obj.isNull(field)) null else obj.getString(field)
            val entries = data.getJSONArray("models")
            val local = data.getJSONObject("defaults")
            val models =
                (0 until entries.length()).map { index ->
                    val row = entries.getJSONObject(index)
                    val efforts = row.getJSONArray("supportedReasoningEfforts")
                    TextModel(
                        row.getString("id"),
                        row.getString("displayName"),
                        (0 until efforts.length()).map(efforts::getString),
                        optional(row, "defaultReasoningEffort"),
                        row.getBoolean("isDefault"),
                        row.optJSONArray("inputModalities")?.let { modes ->
                            (0 until modes.length()).map(modes::getString)
                        },
                        row.optJSONArray("serviceTiers")?.let { tiers ->
                            (0 until tiers.length()).map { i ->
                                val tier = tiers.getJSONObject(i)
                                ModelServiceTier(
                                    tier.getString("id"),
                                    tier.getString("name"),
                                    tier.getString("description"),
                                )
                            }
                        },
                        optional(row, "defaultServiceTier"),
                    )
                }
            return ModelCatalog(models, TextModelDefaults(optional(local, "model"), optional(local, "effort")))
        }
    }

    fun toJson(): JSONObject {
        val entries = JSONArray()
        for (model in models) {
            entries.put(
                JSONObject()
                    .put("id", model.id)
                    .put("displayName", model.displayName)
                    .put("supportedReasoningEfforts", JSONArray(model.supportedReasoningEfforts))
                    .put(
                        "defaultReasoningEffort",
                        model.defaultReasoningEffort ?: JSONObject.NULL,
                    ).put("isDefault", model.isDefault)
                    .also { row ->
                        model.inputModalities?.let { row.put("inputModalities", JSONArray(it)) }
                        model.serviceTiers?.let { tiers ->
                            row.put(
                                "serviceTiers",
                                JSONArray(
                                    tiers.map {
                                        JSONObject()
                                            .put(
                                                "id",
                                                it.id,
                                            ).put("name", it.name)
                                            .put("description", it.description)
                                    },
                                ),
                            )
                        }
                        if (model.serviceTiers != null || model.defaultServiceTier != null) {
                            row.put("defaultServiceTier", model.defaultServiceTier ?: JSONObject.NULL)
                        }
                    },
            )
        }
        return JSONObject().put("models", entries).put(
            "defaults",
            JSONObject()
                .put("model", defaults.model ?: JSONObject.NULL)
                .put("effort", defaults.effort ?: JSONObject.NULL),
        )
    }
}
