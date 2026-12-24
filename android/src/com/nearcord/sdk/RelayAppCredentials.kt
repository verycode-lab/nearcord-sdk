package com.nearcord.sdk

import java.net.URI

/** Relay credential supplied by the embedding app. Its WSS origin must come from app configuration. */
class RelayAppCredentials(
    val trustedRelayUrl: String,
    private val bearerToken: String,
) {
    init {
        require(BridgeBinding.validRelay(trustedRelayUrl)) { "Invalid trusted relay URL" }
        require(bearerToken.length in 1..512 && bearerToken.all { it.code in 33..126 }) { "Invalid app bearer token" }
    }

    private val trustedOrigin = URI(trustedRelayUrl)

    internal fun authorizationFor(relay: URI): String? =
        if (sameRelayOrigin(trustedOrigin, relay)) "Bearer $bearerToken" else null

    /** Returns true if [relayUrl] matches the trusted origin or a single-label regional shard under it. */
    fun matchesOrigin(relayUrl: String): Boolean =
        BridgeBinding.validRelay(relayUrl) && sameRelayOrigin(trustedOrigin, URI(relayUrl))
}

private val REGIONAL_SHARD_LABEL = Regex("^[a-z0-9](?:[a-z0-9-]{0,14}[a-z0-9])?$")
private val IPV4_LITERAL = Regex("^\\d+(?:\\.\\d+){3}$")

/**
 * Accepts exact origin match OR a single-label regional shard directly under a multi-label DNS host
 * (e.g. `eu.relay.nearcord.com` under `relay.nearcord.com`) over `wss:` on the same port.
 */
internal fun sameRelayOrigin(
    trusted: URI,
    candidate: URI,
): Boolean {
    fun port(uri: URI) = if (uri.port == -1) 443 else uri.port
    if (trusted.scheme != "wss" || candidate.scheme != "wss" || port(trusted) != port(candidate)) return false
    val baseHost = trusted.host?.lowercase(java.util.Locale.ROOT) ?: return false
    val candHost = candidate.host?.lowercase(java.util.Locale.ROOT) ?: return false
    if (baseHost == candHost) return true
    if ('.' !in baseHost || ':' in baseHost || IPV4_LITERAL.matches(baseHost)) return false
    val suffix = ".$baseHost"
    if (!candHost.endsWith(suffix)) return false
    val shard = candHost.removeSuffix(suffix)
    return REGIONAL_SHARD_LABEL.matches(shard)
}
