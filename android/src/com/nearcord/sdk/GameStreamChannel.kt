package com.nearcord.sdk

import java.io.BufferedInputStream
import java.io.Closeable
import java.io.DataInputStream
import java.io.IOException
import java.net.Socket
import java.nio.ByteBuffer
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicLong
import com.nearcord.proto.NearcordProto as Proto

/**
 * Authenticated, ordered stream. Read on one decoder thread. Controls may be
 * sent concurrently. Always close the channel when the surface is detached.
 */
class GameStreamChannel private constructor(
    private val socket: Socket,
    private val input: DataInputStream,
    handle: Long,
) : Closeable {
    private val native = AtomicLong(handle)
    private val output = socket.getOutputStream()

    /** Borrowed plaintext, valid up to [packetSize] bytes until the next [readPacket]. */
    var payload: ByteArray = ByteArray(256 * 1024 + TAG)
        private set
    var packetSize: Int = 0
        private set

    /** Returns 1 for Annex-B, 2 for PCM or 3 for status JSON. Invalid records close the connection. */
    @Throws(IOException::class)
    fun readPacket(): Int =
        guarded {
            packetSize = 0
            val type = input.readUnsignedByte()
            val sealedSize = input.readInt()
            if (type !in 1..3 || sealedSize !in TAG..MAX_SEALED) throw IOException("Invalid game packet header.")
            if (payload.size < sealedSize) payload = ByteArray(minOf(MAX_SEALED, sealedSize + 32 * 1024))
            input.readFully(payload, 0, sealedSize)
            packetSize = Proto.openGamePacket(native.get(), type, payload, sealedSize)
            type
        }

    /** Serialize the nonce reservation and write together, independently of the receive thread. */
    @Synchronized
    @Throws(IOException::class)
    fun sendControl(json: ByteArray) =
        guarded {
            output.write(Proto.sealGameControl(native.get(), json))
        }

    private inline fun <T> guarded(operation: () -> T): T {
        try {
            if (native.get() == 0L) throw IOException("Game channel closed.")
            return operation()
        } catch (failure: Exception) {
            close()
            if (failure is IOException) throw failure
            throw IOException("Game channel authentication failed.", failure)
        }
    }

    override fun close() {
        val handle = native.getAndSet(0)
        if (handle == 0L) return
        try {
            socket.close()
        } catch (_: IOException) {
        }
        Proto.closeGame(handle)
    }

    internal companion object {
        const val TAG = 16
        const val MAX_SEALED = 4 * 1024 * 1024 + TAG
        private val MAGIC = "NCST2".toByteArray(Charsets.US_ASCII)
        private val random = SecureRandom()

        fun open(
            socket: Socket,
            sessionId: String,
            key: ByteArray,
        ): GameStreamChannel {
            var handle = 0L
            try {
                socket.tcpNoDelay = true
                val timeout = socket.soTimeout
                socket.soTimeout = 3500
                val output = socket.getOutputStream()
                val input = DataInputStream(BufferedInputStream(socket.getInputStream(), 256 * 1024))
                val challenge = ByteArray(32).also { random.nextBytes(it) }
                output.write(MAGIC + challenge)
                val version = ByteArray(MAGIC.size).also { input.readFully(it) }
                if (!version.contentEquals(MAGIC)) throw IOException("Invalid game channel version.")
                val server = ByteArray(32).also { input.readFully(it) }
                val proof = ByteArray(5 + TAG).also { input.readFully(it) }
                val reply = Proto.authenticateGame(key, sessionId, challenge, server, proof)
                handle = ByteBuffer.wrap(reply).long
                output.write(reply, 8, reply.size - 8)
                socket.soTimeout = timeout
                return GameStreamChannel(socket, input, handle)
            } catch (failure: Throwable) {
                if (handle != 0L) Proto.closeGame(handle)
                try {
                    socket.close()
                } catch (_: IOException) {
                }
                if (failure is IOException || failure is Error) throw failure
                throw IOException("Could not verify the game host.", failure)
            } finally {
                key.fill(0)
            }
        }
    }
}
