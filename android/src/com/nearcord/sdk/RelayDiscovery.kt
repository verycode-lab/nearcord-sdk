package com.nearcord.sdk

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.X509TrustManager

/** Provisional LAN addresses and certificate hashes identify a route only. Authority comes from the signed PQ handshake. */
internal class RelayDiscovery(
    context: Context,
) {
    private val networks = context.getSystemService(ConnectivityManager::class.java)
    private val nsd = context.getSystemService(NsdManager::class.java)

    /** Recheck routes when the default network changes, including while the conversation is idle. */
    fun observeNetwork(change: () -> Unit): AutoCloseable {
        val initial = networks.activeNetwork
        val callback =
            object : ConnectivityManager.NetworkCallback() {
                private var current = initial
                private var links = initial?.let { networks.getLinkProperties(it)?.linkAddresses?.toSet() }

                // From API 26 the default network's initial link properties follow onAvailable in order.
                override fun onLinkPropertiesChanged(
                    network: Network,
                    properties: LinkProperties,
                ) {
                    val nextLinks = properties.linkAddresses.toSet()
                    if (current == network && links == nextLinks) return
                    current = network
                    links = nextLinks
                    change()
                }

                override fun onLost(network: Network) {
                    if (current != network) return
                    current = null
                    links = null
                    change()
                }
            }
        try {
            networks.registerDefaultNetworkCallback(callback)
        } catch (_: RuntimeException) {
            // Requests still select the current network when a vendor restricts background callbacks.
            return AutoCloseable {}
        }
        return AutoCloseable { networks.unregisterNetworkCallback(callback) }
    }

    @Suppress("DEPRECATION")
    private fun localNetworks(): List<Network> =
        try {
            val available = networks.boundNetworkForProcess?.let { arrayOf(it) } ?: networks.allNetworks
            available.filter { net ->
                val caps = networks.getNetworkCapabilities(net)
                caps != null && !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) &&
                    (
                        caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
                    )
            }
        } catch (_: SecurityException) {
            emptyList()
        }

    fun localNetwork(endpoint: String): Network? {
        if (!BridgeBinding.validLan(endpoint)) return null
        val ip = InetAddress.getByName(URL("https://$endpoint").host.removeSurrounding("[", "]"))
        if (ip.isLoopbackAddress) return null
        // An embedding app can explicitly bind its process to one Android Network (e.g. a cellular-only session).
        return localNetworks().firstOrNull { net ->
            networks.getLinkProperties(net)?.linkAddresses?.any { link ->
                val a = ip.address
                val b = link.address.address
                a.size == b.size && link.prefixLength in 1..a.size * 8 &&
                    (0 until link.prefixLength).all { bit ->
                        ((a[bit / 8].toInt() xor b[bit / 8].toInt()) and (128 ushr (bit % 8))) == 0
                    }
            } == true
        }
    }

    /** Observe only a self-issued local endpoint certificate. Never pass an HTTP header or body on this connection. */
    fun provisionalPin(
        net: Network,
        endpoint: String,
        timeout: Int,
    ): ByteArray {
        var fingerprint: ByteArray? = null
        val capture =
            object : X509TrustManager {
                override fun getAcceptedIssuers() = emptyArray<X509Certificate>()

                override fun checkClientTrusted(
                    chain: Array<out X509Certificate>?,
                    authType: String?,
                ): Unit = throw CertificateException()

                override fun checkServerTrusted(
                    chain: Array<out X509Certificate>?,
                    authType: String?,
                ) {
                    val cert = chain?.singleOrNull() ?: throw CertificateException()
                    cert.checkValidity()
                    cert.verify(cert.publicKey)
                    fingerprint = MessageDigest.getInstance("SHA-256").digest(cert.encoded)
                    // No TLS session is accepted under this trust manager.
                    throw CertificateException()
                }
            }
        val context = SSLContext.getInstance("TLS").apply { init(null, arrayOf(capture), null) }
        try {
            dial(net, endpoint, context, timeout).close()
        } catch (_: IOException) {
        }
        return fingerprint ?: throw BridgeOfflineException()
    }

    fun dial(
        net: Network,
        endpoint: String,
        context: SSLContext,
        timeout: Int,
    ): SSLSocket {
        val uri = URI("https://$endpoint")
        val host = uri.host.removeSurrounding("[", "]")
        val plain = net.socketFactory.createSocket()
        try {
            plain.connect(InetSocketAddress(host, uri.port), timeout)
            val tls = context.socketFactory.createSocket(plain, host, uri.port, true) as SSLSocket
            tls.soTimeout = timeout
            tls.sslParameters = tls.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
            tls.startHandshake()
            val cert = tls.session.peerCertificates.firstOrNull() as? X509Certificate
            val address = InetAddress.getByName(host)
            val matchingIp =
                cert?.subjectAlternativeNames?.any { entry ->
                    val ip = entry.getOrNull(1) as? String
                    entry.firstOrNull() == 7 && ip != null && ip.matches(Regex("[0-9A-Fa-f:.]+")) &&
                        InetAddress.getByName(ip) == address
                } == true
            if (!matchingIp) throw IOException("LAN certificate has no matching IP SAN")
            return tls
        } catch (e: Exception) {
            plain.close()
            throw e
        }
    }

    class Candidate(
        val endpoint: String,
        val bridgeId: String,
    )

    /** Android NSD owns its multicast socket. Resolve services serially for releases with one outstanding resolve. */
    @Suppress("DEPRECATION")
    fun candidates(
        timeoutMs: Int,
        expectedId: String? = null,
    ): List<Candidate> {
        if (expectedId != null && localNetworks().isEmpty()) return emptyList()
        val manager = nsd ?: return emptyList()
        val found = LinkedBlockingQueue<NsdServiceInfo>(8)
        val answers = mutableListOf<Candidate>()
        val listener =
            object : NsdManager.DiscoveryListener {
                override fun onDiscoveryStarted(type: String) {}

                override fun onDiscoveryStopped(type: String) {}

                override fun onStartDiscoveryFailed(
                    type: String,
                    error: Int,
                ) {}

                override fun onStopDiscoveryFailed(
                    type: String,
                    error: Int,
                ) {}

                override fun onServiceLost(service: NsdServiceInfo) {}

                override fun onServiceFound(service: NsdServiceInfo) {
                    found.offer(service)
                }
            }
        try {
            manager.discoverServices("_nearcord._tcp.", NsdManager.PROTOCOL_DNS_SD, listener)
            val until = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs.toLong())
            while (answers.size < 4 && System.nanoTime() < until) {
                val service =
                    found.poll(if (answers.isEmpty()) until - System.nanoTime() else 0, TimeUnit.NANOSECONDS) ?: break
                val result = LinkedBlockingQueue<Pair<Boolean, NsdServiceInfo>>(1)
                manager.resolveService(
                    service,
                    object : NsdManager.ResolveListener {
                        override fun onResolveFailed(
                            info: NsdServiceInfo,
                            error: Int,
                        ) {
                            result.offer(false to info)
                        }

                        override fun onServiceResolved(info: NsdServiceInfo) {
                            result.offer(true to info)
                        }
                    },
                )
                val (ok, info) = result.poll(until - System.nanoTime(), TimeUnit.NANOSECONDS) ?: break
                if (!ok || info.attributes["v"]?.toString(Charsets.US_ASCII) != "3") continue
                val id = info.attributes["bid"]?.toString(Charsets.US_ASCII) ?: continue
                if (expectedId != null && expectedId != id) continue
                val host = info.host?.hostAddress ?: continue
                val endpoint = (if (':' in host) "[$host]" else host) + ":" + info.port
                if (isV2Key(id) && BridgeBinding.validLan(endpoint) &&
                    answers.none { it.endpoint == endpoint }
                ) {
                    answers.add(Candidate(endpoint, id))
                }
            }
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            throw TurnCancelledException()
        } catch (_: IllegalArgumentException) {
        } catch (_: SecurityException) {
        } finally {
            try {
                manager.stopServiceDiscovery(listener)
            } catch (_: RuntimeException) {
            }
        }
        return answers
    }

    fun descriptor(
        net: Network,
        endpoint: String,
        pin: ByteArray,
        expectedId: String? = null,
    ): BridgeBinding {
        val http = net.openConnection(URL("https://$endpoint/v2/identity"), Proxy.NO_PROXY) as HttpsURLConnection
        return inspectIdentity(http, endpoint, pin, expectedId)
    }

    companion object {
        const val DEFAULT_RELAY = "wss://relay.nearcord.com/v2/client"

        fun pinnedTls(pin: ByteArray): SSLContext {
            require(pin.size == 32)
            val verifier =
                object : X509TrustManager {
                    override fun getAcceptedIssuers() = emptyArray<X509Certificate>()

                    override fun checkClientTrusted(
                        chain: Array<out X509Certificate>?,
                        authType: String?,
                    ): Unit = throw CertificateException()

                    override fun checkServerTrusted(
                        chain: Array<out X509Certificate>?,
                        authType: String?,
                    ) {
                        val cert = chain?.firstOrNull() ?: throw CertificateException()
                        cert.checkValidity()
                        if (!MessageDigest.isEqual(
                                pin,
                                MessageDigest.getInstance("SHA-256").digest(cert.encoded),
                            )
                        ) {
                            throw CertificateException()
                        }
                    }
                }
            return SSLContext.getInstance("TLS").apply { init(null, arrayOf(verifier), null) }
        }

        /** The public lookup is the only pre-PQ HTTP request sent directly to the computer. */
        fun inspectIdentity(
            http: HttpsURLConnection,
            endpoint: String,
            pin: ByteArray,
            expectedId: String?,
        ): BridgeBinding {
            require(BridgeBinding.validLan(endpoint) && pin.size == 32)
            http.sslSocketFactory = pinnedTls(pin).socketFactory
            val descriptor = readDescriptor(http, null, null, 500)
            val key = descriptor.opt("bridgePublicKey") as? String ?: throw InvalidInvitationException()
            val id = descriptor.opt("bridgeId") as? String ?: throw InvalidInvitationException()
            if (expectedId != null && id != expectedId) throw InvalidInvitationException()
            try {
                return BridgeBinding(id, key, descriptor.opt("relayUrl") as? String, endpoint)
            } catch (
                _: IllegalArgumentException,
            ) {
                throw InvalidInvitationException()
            }
        }

        fun redeem(
            relay: String,
            appId: String,
            bundle: String,
            codeHash: String,
            relayCredentials: RelayAppCredentials? = null,
        ): Pair<BridgeBinding, String> {
            require(BridgeBinding.validRelay(relay))
            val uri = URI(relay)
            val url = URL("https://${uri.rawAuthority}/v2/pair-codes/redeem")
            val http = url.openConnection(Proxy.NO_PROXY) as HttpsURLConnection
            http.setRequestProperty("X-Nearcord-Bundle", bundle)
            relayCredentials?.authorizationFor(uri)?.let { http.setRequestProperty("Authorization", it) }
            val reply =
                readDescriptor(
                    http,
                    JSONObject().put("codeHash", codeHash),
                    appId,
                    4000,
                )
            val binding =
                try {
                    BridgeBinding(
                        reply.getString("bridgeId"),
                        reply.getString("bridgePublicKey"),
                        reply.getString("relayUrl"),
                        reply.opt("lanEndpoint") as? String,
                    )
                } catch (_: Exception) {
                    throw InvalidInvitationException()
                }
            // Do not move account traffic to an untrusted relay on the strength of a lookup response.
            if (!sameRelayOrigin(uri, URI(binding.relayUrl!!))) throw InvalidInvitationException()
            return binding to ticket(reply)
        }

        fun ticket(reply: JSONObject): String =
            (reply.opt("pairTicket") as? String)?.takeIf(::isV2Key)
                ?: throw InvalidInvitationException()

        private fun readDescriptor(
            http: HttpsURLConnection,
            body: JSONObject?,
            appId: String?,
            timeout: Int,
        ): JSONObject {
            try {
                http.instanceFollowRedirects = false
                http.useCaches = false
                http.connectTimeout = timeout
                http.readTimeout = timeout
                if (body != null) {
                    http.requestMethod = "POST"
                    http.doOutput = true
                    http.setRequestProperty("Content-Type", "application/json")
                    http.setRequestProperty("X-Nearcord-App", appId)
                    val data = body.toString().toByteArray(Charsets.UTF_8)
                    http.setFixedLengthStreamingMode(data.size)
                    http.outputStream.use { it.write(data) }
                }
                val status = http.responseCode
                when (status) {
                    200 -> {}

                    404, 410 -> {
                        throw InvalidInvitationException("Code not found or expired. Refresh it on your computer.")
                    }

                    401, 403 -> {
                        throw RelayAppUnauthorizedException()
                    }

                    429 -> {
                        throw NearcordException("Too many attempts. Try again in a minute.", "rate_limited")
                    }

                    else -> {
                        throw BridgeOfflineException()
                    }
                }
                return http.inputStream.use { input ->
                    val bytes = ByteArrayOutputStream()
                    val buffer = ByteArray(1024)
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        if (bytes.size() + n > 4096) throw InvalidInvitationException()
                        bytes.write(buffer, 0, n)
                    }
                    try {
                        JSONObject(bytes.toString("UTF-8"))
                    } catch (
                        _: Exception,
                    ) {
                        throw InvalidInvitationException()
                    }
                }
            } catch (
                e: NearcordException,
            ) {
                throw e
            } catch (_: IOException) {
                throw BridgeOfflineException()
            } finally {
                http.disconnect()
            }
        }
    }
}
