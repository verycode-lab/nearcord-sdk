package com.nearcord.sdk

import java.net.URLDecoder

/** A QR pins the computer identity. Only its invitation secret authorizes enrolment. */
internal class PairingInvitation private constructor(
    val binding: BridgeBinding,
    val secret: String,
) {
    companion object {
        private const val PREFIX = "nearcord://pair?"
        private val required = setOf("v", "bid", "ik", "pq", "s", "relay")

        @JvmStatic
        @Throws(InvalidInvitationException::class)
        fun parse(value: String): PairingInvitation {
            val invalid = InvalidInvitationException()
            if (value.length > 2048 || !value.startsWith(PREFIX) || '#' in value || '+' in value) throw invalid
            val fields = mutableMapOf<String, String>()
            for (part in value.removePrefix(PREFIX).split('&')) {
                val eq = part.indexOf('=')
                if (eq <= 0 || fields.put(part.substring(0, eq), part.substring(eq + 1)) != null) throw invalid
            }
            if (fields["v"] != "4" || (fields.keys != required && fields.keys != required + "lan")) throw invalid
            val secret = fields.getValue("s")
            if (!isV2Key(secret)) throw invalid
            try {
                val relay = URLDecoder.decode(fields.getValue("relay"), "UTF-8")
                val lan = fields["lan"]?.let { URLDecoder.decode(it, "UTF-8") }
                return PairingInvitation(
                    BridgeBinding(fields.getValue("bid"), fields.getValue("ik"), relay, lan, fields.getValue("pq")),
                    secret,
                )
            } catch (_: IllegalArgumentException) {
                throw invalid
            }
        }
    }
}
