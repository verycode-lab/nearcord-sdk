package com.nearcord.sdk

import android.content.Context
import android.net.Network
import android.os.Build
import com.nearcord.proto.NearcordProto
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.atomic.AtomicReference

/** All invitations converge on the same proof of the computer key, durable grant and routing policy. */
internal class RelayPairing(
    context: Context,
    appId: String,
    private val vault: PairingStore,
    private val relayCredentials: RelayAppCredentials? = null,
) {
    private val appId = appId.lowercase(java.util.Locale.ROOT)
    private val discovery = RelayDiscovery(context)
    private val bundle = context.packageName
    private val deviceKind = DeviceKind.current(context)
    private val identity by lazy { vault.deviceIdentity() }
    private val grant = AtomicReference<SavedPairing?>()
    private val active = AtomicReference<AdaptiveRelayTransport?>()
    private var persisted: SavedPairing? = null

    private fun channel(
        binding: BridgeBinding,
        net: Network?,
        pin: ByteArray? = null,
    ): RelayV2Transport {
        val token = grant.get()?.bearer
        val revoked = {
            try {
                grant.get()?.let(vault::forget)
            } finally {
                active.get()?.revoke()
            }
            Unit
        }
        if (net ==
            null
        ) {
            return RelayV2Transport(binding, appId, bundle, identity, token, revoked, null, relayCredentials)
        }
        val endpoint = requireNotNull(binding.lastLanEndpoint)
        val dial: (Int) -> javax.net.ssl.SSLSocket = dial@{ timeout ->
            val bound = minOf(timeout, 500)
            if (pin != null) {
                try {
                    return@dial discovery.dial(net, endpoint, RelayDiscovery.pinnedTls(pin), bound)
                } catch (
                    _: javax.net.ssl.SSLHandshakeException,
                ) {
                    // A renewed TLS leaf still has to prove both pinned identity keys.
                }
            }
            val fingerprint = discovery.provisionalPin(net, endpoint, bound)
            discovery.dial(net, endpoint, RelayDiscovery.pinnedTls(fingerprint), bound)
        }
        return RelayV2Transport(binding, appId, bundle, identity, token, revoked, dial, null)
    }

    private class Pending(
        val binding: BridgeBinding,
        val channel: RelayV2Transport,
        val network: Network?,
        val credential: String,
    )

    private fun qrChannel(
        invite: PairingInvitation,
        previous: SavedPairing?,
    ): Pending {
        val binding = preservePin(invite.binding, previous)
        val net = binding.lastLanEndpoint?.let(discovery::localNetwork)
        if (net != null) {
            val lan = channel(binding, net)
            try {
                lan.connect(500)
                return Pending(binding, lan, net, invite.secret)
            } catch (_: IOException) {
                lan.close()
            }
        }
        return Pending(binding, channel(binding, null), null, invite.secret)
    }

    private fun localCode(
        hash: String,
        wait: Int,
        attempted: MutableSet<String>,
        previous: SavedPairing?,
    ): Pending? {
        for (candidate in discovery.candidates(wait)) {
            if (!attempted.add(candidate.endpoint)) continue
            val net = discovery.localNetwork(candidate.endpoint) ?: continue
            var provisional: PqChannel? = null
            try {
                val pin = discovery.provisionalPin(net, candidate.endpoint, 500)
                val binding =
                    preservePin(discovery.descriptor(net, candidate.endpoint, pin, candidate.bridgeId), previous)
                val lan = channel(binding, net, pin)
                provisional = lan
                val reply = lan.requestJson("/v1/pair-code/resolve", JSONObject().put("codeHash", hash), 1500, 4096)
                val ticket = RelayDiscovery.ticket(reply)
                provisional = null
                return Pending(binding, lan, net, ticket)
            } catch (_: IOException) {
                // A network may advertise several computers. Only a successful lookup consumes its code.
            } catch (_: IllegalArgumentException) {
                // Malformed discovery records are untrusted.
            } finally {
                provisional?.close()
            }
        }
        return null
    }

    private fun codeChannel(
        hash: String,
        relayUrl: String,
        previous: SavedPairing?,
    ): Pending {
        val attempted = mutableSetOf<String>()
        localCode(hash, 400, attempted, previous)?.let { return it }
        val (discovered, ticket) =
            try {
                RelayDiscovery.redeem(relayUrl, appId, bundle, hash, relayCredentials)
            } catch (
                e: NearcordException,
            ) {
                if (e !is BridgeOfflineException && e !is InvalidInvitationException) throw e
                // Some Android versions need a full DNS-SD announcement after waking the radio.
                return localCode(hash, 3000, attempted, previous) ?: throw e
            }
        val binding = preservePin(discovered, previous)
        return Pending(binding, channel(binding, null), null, ticket)
    }

    fun pair(
        invite: PairingInvitation?,
        code: String?,
        project: ProjectIdentity,
        access: AccessLevel = AccessLevel.CHAT,
        onSas: (String) -> Unit,
        relayUrl: String = RelayDiscovery.DEFAULT_RELAY,
    ): NearcordSession {
        val hash = code?.let { NearcordProto.pairCodeHash(digits(it)) }
        val previous = vault.read()
        val pending =
            if (invite != null) {
                qrChannel(invite, previous)
            } else {
                codeChannel(requireNotNull(hash), relayUrl, previous)
            }
        return finish(pending, hash, project, access, onSas, previous)
    }

    private fun finish(
        pending: Pending,
        hash: String?,
        project: ProjectIdentity,
        access: AccessLevel,
        onSas: (String) -> Unit,
        previous: SavedPairing?,
    ): NearcordSession {
        val pq = pending.channel
        try {
            val label =
                Build.MODEL
                    .orEmpty()
                    .filter {
                        !it.isISOControl() && Character.getType(it) != Character.FORMAT.toInt() && it !in "\u2028\u2029"
                    }.take(64)
                    .trim()
                    .ifEmpty { "Android" }
            val reply = requestGrant(pq, pending.credential, hash, project, access, label, onSas, deviceKind)
            val token = (reply.opt("token") as? String)?.takeIf(::isV2Key) ?: throw InvalidInvitationException()
            val saved =
                authenticatedRoutes(
                    SavedPairing(pending.binding.copy(identityPin = pq.verifiedPin()), token, null),
                    reply,
                )
            val granted = grantedAccessBy(reply)
            publishGrant(vault, previous, saved, pq, reply.opt("replacement") == true)
            grant.set(saved)
            val caps = reply.optJSONObject("capabilities")
            return session(
                saved,
                pq,
                pending.network,
                caps?.opt("openOnComputer") == true,
                granted,
                pending.binding.relayUrl,
                caps?.opt("gameStream") == true,
            )
        } catch (e: Exception) {
            pq.close()
            throw e
        }
    }

    fun restore(saved: SavedPairing): NearcordSession {
        grant.set(saved)
        return session(saved)
    }

    private fun session(
        saved: SavedPairing,
        initial: PqChannel? = null,
        network: Network? = null,
        open: Boolean = false,
        access: AccessLevel? = null,
        initialRelayUrl: String? = null,
        gameStream: Boolean = false,
    ): NearcordSession {
        persisted = saved
        val transport =
            AdaptiveRelayTransport(
                local = {
                    val current = grant.get()!!
                    current.binding.lastLanEndpoint?.let(discovery::localNetwork)?.let { net ->
                        LocalPqRoute(net.networkHandle) { channel(current.binding, net, current.pin?.let(::pinBytes)) }
                    }
                },
                remote = {
                    val binding = grant.get()!!.binding
                    binding.relayUrl?.let { url -> RemotePqRoute(url) { channel(binding, null) } }
                },
                initial = initial,
                initialNetwork = network?.networkHandle,
                onSession = { reply ->
                    synchronized(grant) {
                        val next = authenticatedRoutes(grant.get()!!, reply)
                        grant.set(next)
                        val durable = checkNotNull(persisted)
                        if (durable.binding != next.binding || durable.pin != next.pin) {
                            // A storage outage must not invalidate an authenticated session.
                            // Retry from the last durable value on the next verified response.
                            try {
                                if (vault.update(durable, next)) persisted = next
                            } catch (_: NearcordException) {
                            }
                        }
                    }
                },
                observeNetwork = discovery::observeNetwork,
                initialRelayUrl = initialRelayUrl,
                deviceKind = deviceKind,
                rediscover = {
                    val binding = grant.get()!!.binding
                    // DNS-SD only proposes an address. Never accept a key, pin or relay URL from it.
                    discovery
                        .candidates(800, binding.bridgeId)
                        .mapNotNull { candidate ->
                            if (candidate.endpoint == binding.lastLanEndpoint) return@mapNotNull null
                            val net = discovery.localNetwork(candidate.endpoint) ?: return@mapNotNull null
                            val moved = binding.copy(lastLanEndpoint = candidate.endpoint)
                            LocalPqRoute(net.networkHandle) { channel(moved, net) }
                        }.take(2)
                },
            )
        active.set(transport)
        val screenId =
            if (appId == "com.nearcord.tv.signage") {
                java.security.MessageDigest
                    .getInstance("SHA-256")
                    .digest(saved.bearer.toByteArray(Charsets.UTF_8))
                    .take(8)
                    .joinToString("") { "%02x".format(it) }
            } else {
                null
            }
        return PairedSession(
            TransportSessionClient(transport, open, access, {
                vault.forget(saved)
            }, gameStream, deviceKind),
            screenId,
        )
    }

    companion object {
        /** A route ID commits only to Ed25519. Re-pairing the same Bridge must
         * also authenticate its saved ML-DSA key, even when discovered by code. */
        fun preservePin(
            binding: BridgeBinding,
            previous: SavedPairing?,
        ): BridgeBinding {
            if (previous == null || previous.binding.bridgeId != binding.bridgeId) return binding
            val pin = requireNotNull(previous.binding.identityPin)
            if (binding.identityPin != null && binding.identityPin != pin) {
                throw NearcordException("The computer's identity key changed.", "handshake_failed")
            }
            return binding.copy(identityPin = pin)
        }

        /** A protected use of the new token confirms durability. If the reply is lost,
         * the first authenticated operation after restore performs the same transition. */
        fun publishGrant(
            vault: PairingStore,
            previous: SavedPairing?,
            saved: SavedPairing,
            pq: PqChannel,
            replacement: Boolean,
        ) {
            val stored =
                try {
                    vault.replace(previous, saved)
                } catch (failure: Exception) {
                    // A failed write may already have reached the commit point. Release
                    // only an initial grant with a confirmed empty vault and no successor.
                    if (previous == null && !replacement) {
                        try {
                            if (vault.read() == null) {
                                pq.setBearer(saved.bearer)
                                pq.requestJson("/v1/disconnect", JSONObject().put("uncommitted", true), 2000, 1024)
                            }
                        } catch (_: Exception) {
                            // Keep the original persistence error.
                        }
                    }
                    throw failure
                }
            if (!stored) throw NearcordException("Pairing state has already changed.", "pairing_changed")
            pq.setBearer(saved.bearer)
            if (replacement) {
                try {
                    pq.requestJson("/v1/session", JSONObject(), 5000, 4096)
                } catch (
                    e: PairingRevokedException,
                ) {
                    vault.forget(saved)
                    throw e
                } catch (
                    _: IOException,
                ) {
                    // The vault is authoritative after reconnect.
                }
            }
        }

        @JvmOverloads fun requestGrant(
            pq: PqChannel,
            credential: String,
            hash: String?,
            project: ProjectIdentity,
            access: AccessLevel = AccessLevel.CHAT,
            label: String,
            onSas: (String) -> Unit,
            deviceKind: DeviceKind? = null,
        ): JSONObject {
            val sas = pq.connect()
            val body = JSONObject().put("deviceLabel", label).put("access", access.wireName)
            deviceKind?.let { body.put("deviceKind", it.wireName) }
            if (hash == null) {
                body.put("secret", credential)
            } else {
                body.put("mode", "code").put("codeHash", hash).put("pairTicket", credential)
            }
            project.addTo(body)
            // Code pairing and any elevated access (workspace/full_agent) require confirmation on the computer.
            if (hash != null || access != AccessLevel.CHAT) onSas(sas)
            return pq.requestJson("/v1/pair", body, 70_000, 4096)
        }

        fun digits(value: String): String {
            if (value.length > 32 ||
                value.any { it !in '0'..'9' && it != '-' && it != ' ' }
            ) {
                throw InvalidInvitationException("Enter the 9-digit code shown on your computer.")
            }
            return value.filter { it in '0'..'9' }.takeIf { it.length == 9 }
                ?: throw InvalidInvitationException("Enter the 9-digit code shown on your computer.")
        }

        private fun pinBytes(hex: String) = ByteArray(32) { hex.substring(2 * it, 2 * it + 2).toInt(16).toByte() }

        private fun authenticatedRoutes(
            old: SavedPairing,
            response: JSONObject,
        ): SavedPairing {
            try {
                val pin = response.opt("pin") as? String
                val endpoint = response.opt("lanEndpoint") as? String
                require((pin == null) == (endpoint == null))
                return SavedPairing(
                    old.binding.copy(
                        relayUrl = response.opt("relayUrl") as? String ?: old.binding.relayUrl,
                        lastLanEndpoint = endpoint ?: old.binding.lastLanEndpoint,
                    ),
                    old.bearer,
                    pin ?: old.pin,
                )
            } catch (
                _: IllegalArgumentException,
            ) {
                throw NearcordException("The computer returned an invalid connection route.")
            }
        }
    }
}
