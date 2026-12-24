package com.nearcord.sdk

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.nio.channels.FileChannel
import java.nio.file.LinkOption
import java.nio.file.StandardOpenOption
import java.security.SecureRandom
import java.util.Base64
import java.util.Locale

/** Identity of this SDK installation when explicitly paired with a computer. */
class ProjectIdentity internal constructor(
    val appId: String,
    val projectName: String,
    private val ownerKey: String,
) {
    init {
        require(appId.length <= 128 && appId.matches(Regex("[a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*)+")))
        require(
            projectName.isNotBlank() && projectName == projectName.trim() &&
                projectName.codePointCount(0, projectName.length) <= 64 && projectName.none(::invalidLabelChar),
        )
        require(ownerKey.matches(Regex("[A-Za-z0-9_-]{43}")))
    }

    internal fun addTo(body: JSONObject) {
        body.put("appId", appId).put("projectName", projectName).put("ownerKey", ownerKey)
    }

    companion object {
        private fun invalidLabelChar(c: Char) = c.isISOControl() || c == '\u2028' || c == '\u2029'

        @JvmStatic @JvmOverloads
        fun forApp(
            context: Context,
            projectName: String? = null,
            appId: String = context.packageName,
        ): ProjectIdentity {
            val label =
                projectName ?: run {
                    val raw = context.applicationInfo.loadLabel(context.packageManager).toString()
                    val plain =
                        raw
                            .map { if (invalidLabelChar(it)) ' ' else it }
                            .joinToString("")
                            .trim()
                            .ifBlank { appId }
                    plain
                        .substring(
                            0,
                            plain.offsetByCodePoints(0, minOf(64, plain.codePointCount(0, plain.length))),
                        ).trimEnd()
                }
            return ProjectIdentity(appId.lowercase(Locale.ROOT), label, installationKey(context.noBackupFilesDir))
        }

        // Even when an embedding app enables Android Backup, restoring its app settings on
        // another device must not also restore this installation's authority over its chats.
        @JvmStatic
        @JvmName("loadInstallationKey")
        @Synchronized
        internal fun installationKey(directory: File): String {
            val record = DurableRecord(File(directory, "nearcord-owner-v1.key"))
            val lock = File(directory, "nearcord-owner-v1.lock").toPath()
            val flags = setOf(StandardOpenOption.CREATE, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS)
            try {
                return FileChannel.open(lock, flags, DurableRecord.ownerOnly).use { guard ->
                    guard.lock().use {
                        val key =
                            record.read {
                                require(it.size == 32)
                                it.clone()
                            } ?: ByteArray(32).also {
                                SecureRandom().nextBytes(it)
                                record.write(it)
                            }
                        try {
                            Base64.getUrlEncoder().withoutPadding().encodeToString(key)
                        } finally {
                            key.fill(0)
                        }
                    }
                }
            } catch (_: Exception) {
                throw NearcordException("Failed to read or save the app project identity key.")
            }
        }
    }
}
