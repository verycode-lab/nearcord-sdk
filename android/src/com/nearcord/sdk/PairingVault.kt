package com.nearcord.sdk

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import com.nearcord.proto.NearcordProto
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.StandardOpenOption
import java.security.KeyStore
import java.util.Locale
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal class SavedPairing(
    val binding: BridgeBinding,
    val bearer: String,
    val pin: String?,
) {
    init {
        require(binding.identityPin != null && isV2Key(bearer) && (pin == null || pin.matches(Regex("[0-9a-f]{64}"))))
    }
}

/** The OS file lock covers the compare-and-delete as well as atomic replacements across activities/processes. */
internal class PairingVault
    @JvmOverloads
    constructor(
        private val directory: File,
        appId: String,
        private val key: (create: Boolean) -> SecretKey?,
        private val deleteKey: () -> Unit = {},
    ) : PairingStore {
        init {
            require(appId.length <= 128 && appId.matches(Regex("[a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*)+")))
        }

        private val name = keyAlias(appId)
        private val file = DurableRecord(File(directory, "$name.bin"))
        private val aad = name.toByteArray(Charsets.UTF_8)

        private val deviceName = "nearcord-device-hybrid-v1.$appId"
        private val deviceFile = DurableRecord(File(directory, "$deviceName.bin"))
        private val deviceAad = deviceName.toByteArray(Charsets.UTF_8)

        private fun readDeviceSecret() =
            readSealed(
                deviceFile,
                deviceAad,
            ) { input -> ByteArray(NearcordProto.IDENTITY_SECRET_BYTES).also(input::readFully) }

        /** Two independent signing seeds per app installation, independent of the selected computer. */
        override fun deviceIdentity(): NearcordProto.Identity =
            locked {
                val secret = readDeviceSecret()
                if (secret != null) {
                    try {
                        NearcordProto.Identity(secret, NearcordProto.publicKeyFromSecret(secret))
                    } catch (
                        e: Exception,
                    ) {
                        secret.fill(0)
                        throw e
                    }
                } else {
                    // A missing installation key with a live grant is storage loss, never first run.
                    check(!file.present())
                    NearcordProto.newIdentity().also { id ->
                        try {
                            writeSealed(deviceFile, deviceAad) { it.write(id.secretKey) }
                        } catch (
                            e: Exception,
                        ) {
                            id.secretKey.fill(0)
                            throw e
                        }
                    }
                }
            }

        override fun read(): SavedPairing? = locked { readGrant() }

        private fun readGrant(): SavedPairing? =
            readSealed(file, aad) { input ->
                require(input.readUTF() == HYBRID_RECORD)
                val binding =
                    BridgeBinding(
                        input.readUTF(),
                        input.readUTF(),
                        input.readUTF().ifEmpty { null },
                        input.readUTF().ifEmpty { null },
                    )
                val bearer = input.readUTF()
                val tlsPin = input.readUTF().ifEmpty { null }
                val identityPin = input.readUTF().also { require(isV2Key(it)) }
                SavedPairing(binding.copy(identityPin = identityPin), bearer, tlsPin)
            }

        // Route refreshes may race a pairing. Only a different grant or an explicit
        // forget invalidates this operation. Never overwrite a newer approval.
        override fun replace(
            expected: SavedPairing?,
            pairing: SavedPairing,
        ): Boolean =
            locked {
                val current = readGrant()
                if (current?.bearer == pairing.bearer &&
                    current.binding.identityPin == pairing.binding.identityPin
                ) {
                    return@locked true
                }
                if (current?.bearer != expected?.bearer ||
                    current?.binding?.identityPin != expected?.binding?.identityPin
                ) {
                    return@locked false
                }
                writeGrant(pairing)
                true
            }

        override fun update(
            expected: SavedPairing,
            pairing: SavedPairing,
        ): Boolean =
            locked {
                val current = readGrant() ?: return@locked false
                if (current.bearer != expected.bearer || current.binding != expected.binding ||
                    current.pin != expected.pin
                ) {
                    return@locked false
                }
                if (pairing.bearer != current.bearer || pairing.binding.bridgeId != current.binding.bridgeId ||
                    pairing.binding.identityPin != current.binding.identityPin
                ) {
                    return@locked false
                }
                writeGrant(pairing)
                true
            }

        private fun writeGrant(pairing: SavedPairing) =
            writeSealed(file, aad) { out ->
                out.writeUTF(HYBRID_RECORD)
                out.writeUTF(pairing.binding.bridgeId)
                out.writeUTF(pairing.binding.bridgePublicKey)
                out.writeUTF(pairing.binding.relayUrl.orEmpty())
                out.writeUTF(pairing.binding.lastLanEndpoint.orEmpty())
                out.writeUTF(pairing.bearer)
                out.writeUTF(pairing.pin.orEmpty())
                out.writeUTF(requireNotNull(pairing.binding.identityPin))
            }

        override fun forget(expected: SavedPairing) =
            locked {
                val current = readGrant()
                if (current?.bearer == expected.bearer && current.binding.bridgeId == expected.binding.bridgeId) {
                    file.forget()
                }
            }

        /** Explicit Forget atomically removes even an unreadable grant and keeps a healthy device identity. */
        fun takeForExplicitUnpair(): SavedPairing? =
            locked {
                val saved =
                    try {
                        readGrant()
                    } catch (_: Exception) {
                        null
                    }
                file.forget()
                // Explicit reset may retire a proven corrupt identity. A locked Keystore or a
                // transient filesystem failure is not proof of corruption.
                try {
                    readDeviceSecret()?.fill(0) ?: return@locked null
                } catch (e: Exception) {
                    if (e is DurableRecord.Damaged || e is AEADBadTagException) {
                        deviceFile.forget()
                        deleteKey()
                    }
                    return@locked null
                }
                saved
            }

        private fun writeSealed(
            target: DurableRecord,
            domain: ByteArray,
            write: (DataOutputStream) -> Unit,
        ) {
            val canCreate = !deviceFile.present() && !file.present()
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, requireNotNull(key(canCreate)))
            require(cipher.iv.size == IV_BYTES)
            cipher.updateAAD(domain)
            val buffer =
                object : ByteArrayOutputStream() {
                    fun seal() = cipher.doFinal(buf, 0, count)

                    fun clear() = buf.fill(0)
                }
            val sealed =
                try {
                    DataOutputStream(buffer).use(write)
                    buffer.seal()
                } finally {
                    buffer.clear()
                }
            target.write(cipher.iv + sealed)
        }

        private fun <T> readSealed(
            target: DurableRecord,
            domain: ByteArray,
            read: (DataInputStream) -> T,
        ): T? =
            target.read { blob ->
                if (blob.size < IV_BYTES + 16) throw DurableRecord.Damaged()
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.DECRYPT_MODE, requireNotNull(key(false)), GCMParameterSpec(128, blob, 0, IV_BYTES))
                cipher.updateAAD(domain)
                val plain = cipher.doFinal(blob, IV_BYTES, blob.size - IV_BYTES)
                try {
                    DataInputStream(ByteArrayInputStream(plain)).use { input ->
                        read(input).also { require(input.read() == -1) }
                    }
                } finally {
                    plain.fill(0)
                }
            }

        private fun <T> locked(action: () -> T): T =
            synchronized(processLock) {
                try {
                    val path = File(directory, "$name.lock").toPath()
                    val flags = setOf(StandardOpenOption.CREATE, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS)
                    FileChannel.open(path, flags, DurableRecord.ownerOnly).use { guard ->
                        guard.lock().use {
                            action()
                        }
                    }
                } catch (_: Exception) {
                    throw NearcordException("Failed to read or save encrypted pairing state.")
                }
            }

        companion object {
            // This is the Keystore alias and AEAD domain used to seal the installation's PQ grant.
            private fun keyAlias(appId: String) = "nearcord-pairing-v2.$appId"

            private const val HYBRID_RECORD = "nearcord-hybrid-v2"
            private const val IV_BYTES = 12
            private val processLock = Any()

            fun forApp(
                context: Context,
                id: String,
            ): PairingVault {
                val appId = id.lowercase(Locale.ROOT)
                val alias = keyAlias(appId)
                return PairingVault(context.noBackupFilesDir, appId, { create ->
                    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
                    val existing = store.getKey(alias, null) as? SecretKey
                    if (existing != null || !create) {
                        existing
                    } else {
                        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
                        generator.init(
                            KeyGenParameterSpec
                                .Builder(
                                    alias,
                                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                                ).setKeySize(256)
                                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                                .build(),
                        )
                        generator.generateKey()
                    }
                }, {
                    KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry(alias)
                })
            }
        }
    }
