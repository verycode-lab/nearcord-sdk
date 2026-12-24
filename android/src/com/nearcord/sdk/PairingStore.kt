package com.nearcord.sdk

import java.net.Inet6Address
import java.net.InetAddress
import java.net.URI
import java.security.MessageDigest
import java.util.Base64

/** Public identity received from an authenticated handshake. Route hints grant no access by themselves. */
data class BridgeBinding
    @JvmOverloads
    constructor(
        val bridgeId: String,
        val bridgePublicKey: String,
        val relayUrl: String? = null,
        val lastLanEndpoint: String? = null,
        /** Verified Ed25519 + ML-DSA-65 pin. Absent only before initial verification during code pairing. */
        val identityPin: String? = null,
    ) {
        init {
            require(identityPin == null || isV2Key(identityPin))
            require(bridgePublicKey.length == 43)
            val raw = Base64.getUrlDecoder().decode(bridgePublicKey)
            val encoder = Base64.getUrlEncoder().withoutPadding()
            require(raw.size == 32 && encoder.encodeToString(raw) == bridgePublicKey)
            val hash =
                MessageDigest
                    .getInstance(
                        "SHA-256",
                    ).apply { update("nearcord-bridge-v2\u0000".toByteArray(Charsets.UTF_8)) }
            require(bridgeId == encoder.encodeToString(hash.digest(raw)))
            require(relayUrl == null || validRelay(relayUrl))
            require(lastLanEndpoint == null || validLan(lastLanEndpoint))
        }

        internal companion object {
            fun validRelay(value: String): Boolean {
                if (value.length > 1024 || !value.startsWith("wss://") ||
                    value.any { it.code !in 33..126 || it in "@\\?#%" }
                ) {
                    return false
                }
                val uri =
                    try {
                        URI(value)
                    } catch (_: Exception) {
                        return false
                    }
                return uri.host != null && !uri.rawAuthority.endsWith(':') && uri.port in -1..65535 && uri.port != 0 &&
                    uri.rawPath in listOf("", "/", "/v2/client")
            }

            fun validLan(value: String): Boolean {
                if (value.length > 128) return false
                val match = Regex("(\\[[a-fA-F0-9:]+]|[0-9.]+):([1-9][0-9]{0,4})").matchEntire(value) ?: return false
                if (match.groupValues[2].toInt() > 65535) return false
                val host = match.groupValues[1]
                if (host.startsWith('[')) {
                    val literal = host.substring(1, host.length - 1)
                    if (':' !in literal) return false
                    val ip =
                        try {
                            InetAddress.getByName(literal)
                        } catch (_: Exception) {
                            return false
                        }
                    return ip is Inet6Address &&
                        (ip.isLoopbackAddress || ip.isLinkLocalAddress || (ip.address[0].toInt() and 0xfe) == 0xfc)
                }
                val parts = host.split('.')
                if (parts.size != 4 ||
                    parts.any { !it.matches(Regex("0|[1-9][0-9]{0,2}")) || it.toInt() > 255 }
                ) {
                    return false
                }
                return host == "127.0.0.1" || parts[0] == "10" || (parts[0] == "172" && parts[1].toInt() in 16..31) ||
                    (parts[0] == "192" && parts[1] == "168")
            }
        }
    }

internal fun isV2Key(value: String): Boolean {
    if (value.length != 43 || !value.matches(Regex("[A-Za-z0-9_-]{43}"))) return false
    return Base64.getUrlEncoder().withoutPadding().encodeToString(Base64.getUrlDecoder().decode(value)) == value
}

/** Durable credentials for one app installation. Updates/deletions compare the expected grant. */
internal interface PairingStore {
    fun deviceIdentity(): com.nearcord.proto.NearcordProto.Identity

    fun read(): SavedPairing?

    fun replace(
        expected: SavedPairing?,
        pairing: SavedPairing,
    ): Boolean

    fun update(
        expected: SavedPairing,
        pairing: SavedPairing,
    ): Boolean

    fun forget(expected: SavedPairing)
}
