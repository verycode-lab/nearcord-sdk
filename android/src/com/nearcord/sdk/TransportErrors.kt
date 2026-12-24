package com.nearcord.sdk

import java.io.IOException

open class NearcordException
    @JvmOverloads
    constructor(
        message: String,
        val code: String? = null,
    ) : IOException(message) {
        /** Bridge response status, or null when the failure occurred locally or on the transport. */
        var httpStatus: Int? = null
            private set

        internal fun withHttpStatus(status: Int): NearcordException {
            httpStatus = status
            return this
        }
    }

class InvalidInvitationException
    @JvmOverloads
    constructor(
        message: String = "The QR code is invalid. Open a new QR code on your computer.",
    ) : NearcordException(message, "invalid_invitation")

class PairingRevokedException :
    NearcordException("Pairing was revoked. Open a new QR code on your computer.", "pairing_revoked")

class BridgeOfflineException
    @JvmOverloads
    constructor(
        message: String = "The computer is currently offline.",
    ) : NearcordException(message, "bridge_offline")

class UnsupportedMediaTypeException internal constructor(
    val mediaType: String? = null,
) : NearcordException("The selected agent does not support this file type.", "unsupported_media_type")

class ModelUnsupportedException internal constructor(
    val mediaType: String?,
) : NearcordException("The selected model does not accept this attachment type.", "model_unsupported")

class AccessDeniedException :
    NearcordException("The app does not have sufficient access permissions on the computer.", "access_denied")

class AccessChangedException : NearcordException("The app access level has changed.", "access_changed")

class InteractionExpiredException : NearcordException("The Codex interactive request is already closed.", "interaction_expired")

class InvalidInteractionResponseException :
    NearcordException("Invalid response to the Codex request.", "invalid_interaction_response")

class RelayQuotaExceededException : NearcordException("Relay quota exceeded for this app.", "quota_exceeded")

class CodexAuthRequiredException : NearcordException("Sign in to Codex on your computer.", "codex_auth_required")

class CodexRateLimitedException :
    NearcordException("Codex rate limit reached. Try again later.", "codex_rate_limited")

class TurnCancelledException : NearcordException("Response cancelled.", "turn_interrupted")

internal fun remoteError(code: String?): NearcordException? =
    when (code) {
        "invalid_invitation" -> {
            InvalidInvitationException()
        }

        "bridge_offline" -> {
            BridgeOfflineException()
        }

        "pairing_revoked" -> {
            PairingRevokedException()
        }

        "pairing_denied" -> {
            NearcordException("Pairing was denied on the computer.", "pairing_denied")
        }

        "pairing_timeout" -> {
            NearcordException(
                "Approval timed out. Retry the request on your computer.",
                "pairing_timeout",
            )
        }

        "access_denied" -> {
            AccessDeniedException()
        }

        "access_changed" -> {
            AccessChangedException()
        }

        "interaction_expired" -> {
            InteractionExpiredException()
        }

        "invalid_interaction_response" -> {
            InvalidInteractionResponseException()
        }

        "quota_exceeded" -> {
            RelayQuotaExceededException()
        }

        "codex_auth_required" -> {
            CodexAuthRequiredException()
        }

        "codex_rate_limited" -> {
            CodexRateLimitedException()
        }

        "turn_interrupted" -> {
            TurnCancelledException()
        }

        "file_too_large" -> {
            NearcordException("File is too large to download. Maximum size is 8 MiB.", code)
        }

        "busy" -> {
            NearcordException("The computer is busy. Try again after current operations finish.", code)
        }

        "workspace_unavailable" -> {
            NearcordException("Reading files from the workspace is unavailable on this computer.", code)
        }

        "game_stream_unavailable" -> {
            NearcordException(
                "3D game streaming from the computer GPU is unavailable (install Google Chrome on Mac).",
                code,
            )
        }

        "game_stream_failed" -> {
            NearcordException("Failed to start the WebRTC stream on the computer GPU.", code)
        }

        else -> {
            null
        }
    }

/** Only an authorization failure on an authenticated operation revokes the grant. */
@JvmOverloads internal fun httpFailure(
    status: Int,
    code: String?,
    authenticated: Boolean,
    mediaType: String? = null,
    requestPath: String? = null,
): NearcordException {
    remoteError(code)?.let { return it.withHttpStatus(status) }
    val error =
        when {
            code == "model_unsupported" -> {
                ModelUnsupportedException(mediaType?.takeIf { Attachment.byteLimit(it) != null })
            }

            code == "unsupported_media_type" || (status == 415 && code == null) -> {
                UnsupportedMediaTypeException(mediaType?.takeIf { Attachment.byteLimit(it) != null })
            }

            status == 401 && code == "unauthorized" -> {
                if (authenticated) PairingRevokedException() else InvalidInvitationException()
            }

            else -> {
                NearcordException(
                    when (status) {
                        404 -> {
                            when {
                                requestPath?.endsWith(
                                    "/workspace/read",
                                ) == true -> "File is not available in the thread workspace."

                                requestPath?.endsWith(
                                    "/workspace/list",
                                ) == true -> "Requested directory is not available in this thread."

                                else -> "Thread is not available for this app installation."
                            }
                        }

                        409 -> {
                            when (code) {
                                "live_catalog_mismatch" -> {
                                    "Create a voice thread with this function catalog or pass the original catalog."
                                }

                                "no_active_turn" -> {
                                    "The requested turn has already finished."
                                }

                                "live_inactive" -> {
                                    "This voice call has ended."
                                }

                                "desktop_chat_busy" -> {
                                    "Thread is busy in Codex on the computer. Close it there or start a new thread."
                                }

                                else -> {
                                    "Thread is busy. Wait for the current operation to finish and try again."
                                }
                            }
                        }

                        501 -> {
                            "This feature is unavailable on the computer."
                        }

                        502 -> {
                            "Nearcord Bridge received no response from Codex on the computer."
                        }

                        else -> {
                            "The computer rejected the request (HTTP $status)."
                        }
                    },
                    code,
                )
            }
        }
    return error.withHttpStatus(status)
}
