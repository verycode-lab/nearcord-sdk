package com.nearcord.proto

import java.nio.ByteBuffer

/**
 * Direct JNI wrapper over the shared Rust `nearcord-proto` library (`libnearcord_proto.so` / `.dylib`).
 * Provides Hybrid PQ E2E (`X25519 + ML-KEM-768 + Ed25519 + ML-DSA-65 + ChaCha20-Poly1305`), Relay v2 binary
 * envelopes, and Section 8 multiplexed RPC framing with zero external JAR/JNA dependencies.
 */
object NearcordProto {
    init {
        System.loadLibrary("nearcord_proto")
    }

    const val FLAG_HANDSHAKE: Int = 0x00
    const val FLAG_DATA: Int = 0x01
    const val FLAG_EPHEMERAL: Int = 0x02
    const val FLAG_ACK: Int = 0x04

    const val MSG_REQ_HEAD: Int = 0x10
    const val MSG_REQ_BODY: Int = 0x11
    const val MSG_REQ_CANCEL: Int = 0x12
    const val MSG_RESP_HEAD: Int = 0x20
    const val MSG_RESP_BODY: Int = 0x21
    const val MSG_STREAM_START: Int = 0x22
    const val MSG_STREAM_DELTA: Int = 0x23
    const val MSG_STREAM_END: Int = 0x24
    const val MSG_ROUTE_HINT: Int = 0x30
    const val MSG_PAIRING_REVOKED: Int = 0x31

    const val FLAG_WANT_STREAM: Int = 0x0001
    const val FLAG_END_OF_BODY: Int = 0x0002

    /** Two independent 32-byte signing seeds. Only the routing public key is public. */
    const val IDENTITY_SECRET_BYTES: Int = 64

    data class Identity(
        val secretKey: ByteArray,
        val publicKey: ByteArray,
    ) {
        init {
            require(secretKey.size == IDENTITY_SECRET_BYTES && publicKey.size == 32)
        }

        override fun equals(other: Any?): Boolean =
            this === other || (
                other is Identity &&
                    java.security.MessageDigest.isEqual(secretKey, other.secretKey) &&
                    publicKey.contentEquals(other.publicKey)
            )

        override fun hashCode(): Int = 31 * secretKey.contentHashCode() + publicKey.contentHashCode()

        override fun toString(): String = "Identity(publicKey=${publicKey.size}B, secretKey=<redacted>)"
    }

    data class ClientInitResult(
        val handle: Long,
        val clientHello: ByteArray,
    )

    data class ServerAcceptResult(
        val handle: Long,
        val peerDevicePublicKey: ByteArray,
        val serverHello: ByteArray,
    )

    data class DecodedClientFrame(
        val flags: Int,
        val seq: Long,
        val payload: ByteArray,
    )

    data class DecodedMuxFrame(
        val msgType: Int,
        val requestId: Int,
        val meta: Int,
        val body: ByteArray,
    )

    fun newIdentity(): Identity {
        val raw = generateSigningIdentity()
        return try {
            check(raw.size == IDENTITY_SECRET_BYTES + 32)
            Identity(raw.copyOfRange(0, IDENTITY_SECRET_BYTES), raw.copyOfRange(IDENTITY_SECRET_BYTES, raw.size))
        } finally {
            raw.fill(0)
        }
    }

    fun startClientHandshake(deviceSecret: ByteArray): ClientInitResult {
        val raw = clientHandshakeInit(deviceSecret)
        val handle = ByteBuffer.wrap(raw, 0, 8).long
        return ClientInitResult(handle, raw.copyOfRange(8, raw.size))
    }

    fun acceptServerHandshake(
        clientHello: ByteArray,
        bridgeSecret: ByteArray,
    ): ServerAcceptResult {
        val raw = serverHandshakeAccept(clientHello, bridgeSecret)
        val handle = ByteBuffer.wrap(raw, 0, 8).long
        val peerPub = raw.copyOfRange(8, 40)
        val serverHello = raw.copyOfRange(40, raw.size)
        return ServerAcceptResult(handle, peerPub, serverHello)
    }

    fun parseClientFrame(raw: ByteArray): DecodedClientFrame {
        val decoded = decodeClientFrame(raw)
        val flags = decoded[0].toInt() and 0xFF
        val seq = ByteBuffer.wrap(decoded, 1, 8).long
        return DecodedClientFrame(flags, seq, decoded.copyOfRange(9, decoded.size))
    }

    fun parseMuxFrame(raw: ByteArray): DecodedMuxFrame {
        val decoded = decodeMuxFrame(raw)
        val msgType = decoded[0].toInt() and 0xFF
        val requestId = ByteBuffer.wrap(decoded, 1, 4).int
        val meta = ByteBuffer.wrap(decoded, 5, 2).short.toInt() and 0xFFFF
        return DecodedMuxFrame(msgType, requestId, meta, decoded.copyOfRange(7, decoded.size))
    }

    @JvmStatic external fun authenticateGame(
        root: ByteArray,
        sessionId: String,
        clientNonce: ByteArray,
        serverNonce: ByteArray,
        proof: ByteArray,
    ): ByteArray

    @JvmStatic external fun sealGameControl(
        handle: Long,
        body: ByteArray,
    ): ByteArray

    @JvmStatic external fun openGamePacket(
        handle: Long,
        type: Int,
        buffer: ByteArray,
        size: Int,
    ): Int

    @JvmStatic external fun closeGame(handle: Long)

    @JvmStatic private external fun generateSigningIdentity(): ByteArray

    @JvmStatic external fun publicKeyFromSecret(secretKey: ByteArray): ByteArray

    @JvmStatic external fun bridgeIdFromPublicKey(publicKey: ByteArray): String

    @JvmStatic external fun deviceMauHash(
        appId: String,
        deviceKey: ByteArray,
    ): String

    @JvmStatic external fun signBridgeAuth(
        bridgeId: String,
        timestampSec: Long,
        secretKey: ByteArray,
    ): String

    @JvmStatic external fun clientHandshakeInit(deviceSecret: ByteArray): ByteArray

    @JvmStatic external fun clientHandshakeFinish(
        handle: Long,
        serverHello: ByteArray,
        expectedBridgePub: ByteArray,
    ): ByteArray

    @JvmStatic external fun serverHandshakeAccept(
        clientHello: ByteArray,
        bridgeSecret: ByteArray,
    ): ByteArray

    @JvmStatic external fun serverHandshakeFinalize(
        handle: Long,
        clientFinish: ByteArray,
    ): ByteArray

    @JvmStatic external fun sealPayload(
        handle: Long,
        flags: Int,
        seq: Long,
        plaintext: ByteArray,
    ): ByteArray

    @JvmStatic external fun openPayload(
        handle: Long,
        flags: Int,
        seq: Long,
        payload: ByteArray,
    ): ByteArray?

    @JvmStatic external fun sessionSas(handle: Long): String

    /** SHA-256 pin of the verified Ed25519 and ML-DSA-65 public keys. */
    @JvmStatic external fun peerIdentityPin(handle: Long): ByteArray

    @JvmStatic external fun sessionTranscript(handle: Long): ByteArray

    @JvmStatic external fun pairCodeHash(code: String): String

    @JvmStatic external fun closeSession(handle: Long)

    @JvmStatic external fun encodeClientFrame(
        flags: Int,
        seq: Long,
        payload: ByteArray,
    ): ByteArray

    @JvmStatic external fun decodeClientFrame(raw: ByteArray): ByteArray

    @JvmStatic external fun encodeMuxFrame(
        msgType: Int,
        requestId: Int,
        meta: Int,
        body: ByteArray,
    ): ByteArray

    @JvmStatic external fun decodeMuxFrame(raw: ByteArray): ByteArray
}
