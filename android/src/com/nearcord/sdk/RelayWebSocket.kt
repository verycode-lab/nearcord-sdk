package com.nearcord.sdk

import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/** A bounded RFC 6455 client. Compression, redirects and subprotocols are never negotiated. */
internal class RelayWebSocket private constructor(
    private val socket: SSLSocket,
    private val underlying: Socket,
) : Closeable {
    data class Message(
        val binary: Boolean,
        val bytes: ByteArray,
    )

    private val input = DataInputStream(socket.inputStream.buffered())
    private val output = DataOutputStream(socket.outputStream.buffered())
    private val writeLock = Any()

    private fun upgrade(
        uri: URI,
        headers: Map<String, String>,
    ) {
        val nonce = ByteArray(16).also(random::nextBytes)
        val key = Base64.getEncoder().encodeToString(nonce)
        val lines =
            buildString {
                append("GET /v2/client HTTP/1.1\r\nHost: ").append(uri.rawAuthority)
                append(
                    "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ",
                )
                append(key).append("\r\n")
                for ((name, value) in headers) {
                    require(name.matches(Regex("[A-Za-z0-9-]+")))
                    if (name == "Authorization") {
                        require(
                            value.startsWith("Bearer ") && value.length in 8..519 &&
                                value.drop(7).all { it.code in 33..126 },
                        )
                    } else {
                        require(value.length in 1..256 && value.all { it.code in 33..126 })
                    }
                    append(name).append(": ").append(value).append("\r\n")
                }
                append("\r\n")
            }
        output.write(lines.toByteArray(Charsets.US_ASCII))
        output.flush()
        val response = ByteArrayOutputStream()
        var tail = 0
        while (tail != 0x0d0a0d0a) {
            if (response.size() == 8192) invalid()
            val byte = input.readUnsignedByte()
            if (byte !in 32..126 && byte != 9 && byte != 10 && byte != 13) invalid()
            response.write(byte)
            tail = (tail shl 8) or byte
        }
        val parts = response.toString("US-ASCII").dropLast(4).split("\r\n")
        val status = Regex("HTTP/1\\.1 ([0-9]{3})(?: .*)?").matchEntire(parts.first())?.groupValues?.get(1) ?: invalid()
        when (status) {
            "101" -> Unit

            "401", "403" -> throw RelayAppUnauthorizedException()

            "429" -> throw NearcordException(
                "Too many Relay connections. Try again later.",
                "rate_limited",
            )

            "502", "503", "504" -> throw BridgeOfflineException("Relay is temporarily unavailable.")

            else -> invalid()
        }
        val fields = mutableMapOf<String, String>()
        for (line in parts.drop(1)) {
            val at = line.indexOf(':')
            if (at <= 0) invalid()
            val field = line.take(at).lowercase()
            if (fields.put(field, line.substring(at + 1).trim()) != null) invalid()
        }
        val expected =
            Base64.getEncoder().encodeToString(
                MessageDigest
                    .getInstance(
                        "SHA-1",
                    ).digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray(Charsets.US_ASCII)),
            )
        if (fields["sec-websocket-accept"] != expected || !fields["upgrade"].equals("websocket", true) ||
            fields["connection"]?.split(',')?.none { it.trim().equals("upgrade", true) } != false ||
            "sec-websocket-extensions" in fields || "sec-websocket-protocol" in fields
        ) {
            invalid()
        }
    }

    fun read(): Message {
        var kind = 0
        val parts = ByteArrayOutputStream()
        var fragments = 0
        var fragmentDeadline = 0L
        while (true) {
            val first = input.readUnsignedByte()
            if (kind != 0 && System.nanoTime() >= fragmentDeadline) invalid()
            val fin = first and 128 != 0
            val opcode = first and 15
            // soTimeout resets on each successful read. Bound the total time for one partial frame too.
            val payload = RelayIo.within(underlying, 15_000) { readBody(first, MAX_FRAME - parts.size()) }
            val length = payload.size
            when (opcode) {
                8 -> {
                    if (length == 1) invalid()
                    val code = if (length < 2) 1000 else ByteBuffer.wrap(payload).short.toInt() and 65535
                    if (code !in 1000..4999 || code in listOf(1004, 1005, 1006, 1015)) invalid()
                    val reason = if (length > 2) relayText(payload.copyOfRange(2, length)) else null
                    try {
                        write(8, payload)
                    } catch (_: IOException) {
                    }
                    throw RelayClose(code, reason)
                }

                9 -> {
                    write(10, payload)
                }

                10 -> {
                    Unit
                }

                0, 1, 2 -> {
                    if ((opcode == 0) != (kind != 0)) invalid()
                    if (++fragments > 256) invalid()
                    if (opcode != 0) {
                        kind = opcode
                        fragmentDeadline = System.nanoTime() + 15_000_000_000L
                    }
                    if (parts.size() == 0 && fin) return Message(kind == 2, payload)
                    parts.write(payload)
                    if (fin) return Message(kind == 2, parts.toByteArray())
                }

                else -> {
                    invalid()
                }
            }
        }
    }

    private fun readBody(
        first: Int,
        remaining: Int,
    ): ByteArray {
        val second = input.readUnsignedByte()
        if (first and 112 != 0 || second and 128 != 0) invalid()
        val length =
            when (second) {
                126 -> input.readUnsignedShort().also { if (it < 126) invalid() }
                127 -> input.readLong().also { if (it !in 65536..MAX_FRAME.toLong()) invalid() }.toInt()
                else -> second
            }
        val opcode = first and 15
        if (opcode >= 8 && (first and 128 == 0 || length > 125)) invalid()
        if (opcode <= 2 && length > remaining) invalid()
        return ByteArray(length).also(input::readFully)
    }

    fun readTimeout(ms: Int) {
        socket.soTimeout = ms
    }

    fun <T> duringHandshake(block: () -> T): T = RelayIo.within(underlying, 8000, block)

    fun send(bytes: ByteArray) = write(2, bytes)

    fun ping() = write(9, ByteArray(0))

    fun goodbye() = write(8, byteArrayOf(3, -24))

    private fun write(
        opcode: Int,
        bytes: ByteArray,
    ) = synchronized(writeLock) {
        require(bytes.size <= MAX_FRAME)
        RelayIo.within(underlying, 8000) { writeMasked(opcode, bytes) }
    }

    private fun writeMasked(
        opcode: Int,
        bytes: ByteArray,
    ) {
        output.writeByte(0x80 or opcode)
        when (val size = bytes.size) {
            in 0..125 -> {
                output.writeByte(0x80 or size)
            }

            in 126..65535 -> {
                output.writeByte(0xfe)
                output.writeShort(size)
            }

            else -> {
                output.writeByte(0xff)
                output.writeLong(size.toLong())
            }
        }
        val mask = ByteArray(4).also(random::nextBytes)
        output.write(mask)
        val masked = ByteArray(bytes.size) { i -> (bytes[i].toInt() xor mask[i and 3].toInt()).toByte() }
        output.write(masked)
        output.flush()
    }

    override fun close() {
        try {
            underlying.close()
        } catch (_: IOException) {
        }
        if (underlying !== socket) {
            try {
                socket.close()
            } catch (_: IOException) {
            }
        }
    }

    companion object {
        private val random = SecureRandom()
        private const val MAX_FRAME = 262_144

        private fun invalid(): Nothing =
            throw NearcordException("Relay sent an invalid WebSocket frame.", "relay_protocol_error")

        fun open(
            uri: URI,
            headers: Map<String, String>,
            timeout: Int,
            localDial: ((Int) -> SSLSocket)?,
        ): RelayWebSocket {
            require(
                uri.scheme == "wss" && uri.host != null && uri.userInfo == null && uri.query == null &&
                    uri.fragment == null &&
                    uri.path in listOf("", "/", "/v2/client"),
            )
            var underlying: Socket? = null
            val ssl =
                localDial?.invoke(timeout) ?: run {
                    val raw = Socket()
                    underlying = raw
                    try {
                        val host = uri.host.removeSurrounding("[", "]")
                        val port = if (uri.port < 0) 443 else uri.port
                        raw.connect(InetSocketAddress(host, port), timeout)
                        val factory = SSLSocketFactory.getDefault() as SSLSocketFactory
                        (factory.createSocket(raw, host, port, true) as SSLSocket).apply {
                            soTimeout = timeout
                            sslParameters = sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
                            RelayIo.within(raw, timeout) { startHandshake() }
                        }
                    } catch (e: Exception) {
                        raw.close()
                        throw e
                    }
                }
            try {
                ssl.soTimeout = timeout
                ssl.tcpNoDelay = true
                val transport = underlying ?: ssl
                return RelayIo.within(
                    transport,
                    timeout,
                ) { RelayWebSocket(ssl, transport).also { it.upgrade(uri, headers) } }
            } catch (e: Exception) {
                ssl.close()
                throw e
            }
        }
    }
}

internal class RelayClose(
    val status: Int,
    val reason: String?,
) : IOException()
