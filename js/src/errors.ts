export interface NearcordErrorOptions {
    readonly code: string;
    readonly status?: number;
    readonly wsCode?: number;
    readonly cause?: unknown;
}

export class NearcordError extends Error {
    readonly code: string;
    readonly status: number | undefined;
    readonly wsCode: number | undefined;

    constructor(message: string, options: NearcordErrorOptions) {
        super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
        this.name = new.target.name;
        this.code = options.code;
        this.status = options.status;
        this.wsCode = options.wsCode;
    }
}

export class InvalidInvitationError extends NearcordError {
    constructor(message = 'Invalid or expired pairing invitation.', status = 401) {
        super(message, { code: 'invalid_invitation', status });
    }
}

export class PairingDeniedError extends NearcordError {
    constructor(message = 'Pairing request was denied on the desktop.') {
        super(message, { code: 'pairing_denied', status: 403 });
    }
}

export class PairingTimeoutError extends NearcordError {
    constructor(message = 'Pairing confirmation timed out on the desktop.') {
        super(message, { code: 'pairing_timeout', status: 408 });
    }
}

export class PairingRevokedError extends NearcordError {
    constructor(message = 'Device pairing has been revoked.', wsCode?: number) {
        super(
            message,
            wsCode !== undefined
                ? { code: 'pairing_revoked', status: 401, wsCode }
                : { code: 'pairing_revoked', status: 401 },
        );
    }
}

export class BridgeOfflineError extends NearcordError {
    constructor(message = 'Desktop bridge is offline or unreachable.', wsCode?: number) {
        super(
            message,
            wsCode !== undefined
                ? { code: 'bridge_offline', status: 503, wsCode }
                : { code: 'bridge_offline', status: 503 },
        );
    }
}

export class RelayQuotaExceededError extends NearcordError {
    constructor(message = 'Monthly active device quota exceeded for this application.', wsCode = 4402) {
        super(message, { code: 'quota_exceeded', status: 402, wsCode });
    }
}

export class AppUnauthorizedError extends NearcordError {
    constructor(message = 'Application is not authorized on the relay.', wsCode = 4401) {
        super(message, { code: 'app_unauthorized', status: 401, wsCode });
    }
}

export class OriginNotAllowedError extends NearcordError {
    constructor(message = 'Origin is not authorized for this application.', wsCode = 4403) {
        super(message, { code: 'origin_not_allowed', status: 403, wsCode });
    }
}

export class AccessDeniedError extends NearcordError {
    constructor(message = 'Requested operation exceeds granted device access level.') {
        super(message, { code: 'access_denied', status: 403 });
    }
}

export class AccessChangedError extends NearcordError {
    constructor(message = 'Device access level changed while operation was in progress.') {
        super(message, { code: 'access_changed', status: 409 });
    }
}

export class InteractionExpiredError extends NearcordError {
    constructor(message = 'Codex interactive request has already been resolved or expired.') {
        super(message, { code: 'interaction_expired', status: 409 });
    }
}

export class InvalidInteractionResponseError extends NearcordError {
    constructor(message = 'Invalid response for the pending Codex interactive request.') {
        super(message, { code: 'invalid_interaction_response', status: 400 });
    }
}

export class HarnessUnavailableError extends NearcordError {
    constructor(message = 'Requested AI harness is unavailable on the desktop.') {
        super(message, { code: 'harness_unavailable', status: 503 });
    }
}

export class UnsupportedMediaTypeError extends NearcordError {
    readonly mediaType: string | undefined;

    constructor(mediaType?: string, message?: string) {
        super(
            message ??
                (mediaType
                    ? `Active desktop harness does not accept attachment media type "${mediaType}".`
                    : 'Active desktop harness does not accept this attachment media type.'),
            { code: 'unsupported_media_type', status: 415 },
        );
        this.mediaType = mediaType;
    }
}

export class ModelUnsupportedError extends NearcordError {
    readonly mediaType: string | undefined;

    constructor(mediaType?: string, message?: string) {
        super(
            message ??
                (mediaType
                    ? `Selected model does not accept attachment media type "${mediaType}".`
                    : 'Selected model does not accept this attachment media type.'),
            { code: 'model_unsupported', status: 415 },
        );
        this.mediaType = mediaType;
    }
}

export class TurnCancelledError extends NearcordError {
    constructor(message = 'Turn was cancelled.') {
        super(message, { code: 'turn_cancelled', status: 499 });
    }
}

export class RateLimitedError extends NearcordError {
    constructor(message = 'Rate limit exceeded. Retry with backoff.', wsCode?: number) {
        super(
            message,
            wsCode !== undefined
                ? { code: 'rate_limited', status: 429, wsCode }
                : { code: 'rate_limited', status: 429 },
        );
    }
}

export class CodexAuthRequiredError extends NearcordError {
    constructor(message = 'Desktop Codex account authentication is required.') {
        super(message, { code: 'codex_auth_required', status: 502 });
    }
}

export class CodexRateLimitedError extends NearcordError {
    constructor(message = 'Desktop AI harness rate limit reached.') {
        super(message, { code: 'codex_rate_limited', status: 429 });
    }
}

export class HandshakeFailedError extends NearcordError {
    constructor(message = 'Post-quantum handshake or peer identity verification failed.', cause?: unknown) {
        super(message, cause !== undefined ? { code: 'handshake_failed', cause } : { code: 'handshake_failed' });
    }
}

export class SessionExpiredError extends NearcordError {
    constructor(message = 'Relay session expired and could not be resumed.', wsCode = 4410) {
        super(message, { code: 'session_expired', wsCode });
    }
}

const WS_CLOSE_CODES: Readonly<Record<number, string>> = {
    4401: 'app_unauthorized',
    4402: 'quota_exceeded',
    4403: 'bridge_offline',
    4404: 'bridge_offline',
    4410: 'session_expired',
    4429: 'rate_limited',
};

const RELAY_CLOSE_FACTORIES: Readonly<Record<string, (message: string | undefined, wsCode?: number) => NearcordError>> =
    {
        app_unauthorized: (msg, wsCode) => new AppUnauthorizedError(msg, wsCode ?? 4401),
        origin_not_allowed: (msg, wsCode) => new OriginNotAllowedError(msg, wsCode ?? 4403),
        quota_exceeded: (msg, wsCode) => new RelayQuotaExceededError(msg, wsCode ?? 4402),
        // A relay close or text control is outside the authenticated Bridge channel.
        pairing_revoked: (_msg, wsCode) => new BridgeOfflineError(undefined, wsCode ?? 4403),
        bridge_offline: (msg, wsCode) => new BridgeOfflineError(msg, wsCode ?? 4404),
        session_expired: (msg, wsCode) => new SessionExpiredError(msg, wsCode ?? 4410),
        rate_limited: (msg, wsCode) => new RateLimitedError(msg, wsCode ?? 4429),
        bridge_busy: (msg, wsCode) => new RateLimitedError(msg, wsCode ?? 4429),
        busy: (msg, wsCode) => new RateLimitedError(msg, wsCode ?? 4429),
        handshake_failed: (msg) => new HandshakeFailedError(msg),
    };

export function errorFromRelayClose(code?: string, wsCode?: number, message?: string): NearcordError {
    const normalized = code || (wsCode !== undefined ? WS_CLOSE_CODES[wsCode] : undefined) || 'relay_closed';
    const factory = Object.hasOwn(RELAY_CLOSE_FACTORIES, normalized) ? RELAY_CLOSE_FACTORIES[normalized] : undefined;
    if (factory) {
        return factory(message || undefined, wsCode);
    }
    return new NearcordError(message || `Relay closed connection (${normalized}).`, {
        code: normalized,
        ...(wsCode !== undefined ? { wsCode } : {}),
    });
}

const HTTP_CODE_FACTORIES: Readonly<Record<string, (authenticated: boolean) => NearcordError>> = {
    invalid_invitation: () => new InvalidInvitationError(),
    pair_code_not_found: () => new InvalidInvitationError(),
    pairing_denied: () => new PairingDeniedError(),
    pairing_timeout: () => new PairingTimeoutError(),
    pairing_revoked: () => new PairingRevokedError(),
    unauthorized: (auth) => (auth ? new PairingRevokedError() : new InvalidInvitationError()),
    app_unauthorized: () => new AppUnauthorizedError(),
    origin_not_allowed: () => new OriginNotAllowedError(),
    access_denied: () => new AccessDeniedError(),
    access_changed: () => new AccessChangedError(),
    interaction_expired: () => new InteractionExpiredError(),
    invalid_interaction_response: () => new InvalidInteractionResponseError(),
    quota_exceeded: () => new RelayQuotaExceededError(),
    harness_unavailable: () => new HarnessUnavailableError(),
    bridge_offline: () => new BridgeOfflineError(),
    codex_auth_required: () => new CodexAuthRequiredError(),
    codex_rate_limited: () => new CodexRateLimitedError(),
    turn_interrupted: () => new TurnCancelledError(),
    turn_cancelled: () => new TurnCancelledError(),
    request_aborted: () => new TurnCancelledError(),
    rate_limited: () => new RateLimitedError(),
    desktop_chat_busy: () =>
        new NearcordError('This chat is currently open in Codex on the computer.', {
            code: 'desktop_chat_busy',
            status: 409,
        }),
};

const BUSY_HTTP_CODES = new Set<string>(['busy', 'pairing_busy', 'thread_busy']);

function errorFromHttpStatus(status: number, rawCode: string | undefined, authenticated: boolean): NearcordError {
    if (status === 401) return authenticated ? new PairingRevokedError() : new InvalidInvitationError();
    if (status === 408) return new PairingTimeoutError();
    if (status === 429) return new RateLimitedError();
    if (status === 503) return new BridgeOfflineError();
    return new NearcordError(
        rawCode ? `Bridge returned HTTP ${status} (${rawCode}).` : `Bridge returned HTTP ${status}.`,
        { code: rawCode ?? `http_${status}`, status },
    );
}

export function errorFromHttp(
    status: number,
    body: Record<string, unknown> | undefined,
    authenticated: boolean,
): NearcordError {
    const rawCode =
        typeof body?.error === 'string' ? body.error : typeof body?.code === 'string' ? body.code : undefined;
    const mediaType = typeof body?.mediaType === 'string' ? body.mediaType : undefined;

    if (rawCode === 'model_unsupported') return new ModelUnsupportedError(mediaType);
    if (rawCode === 'unsupported_media_type' || (status === 415 && rawCode === undefined)) {
        return new UnsupportedMediaTypeError(mediaType);
    }
    if (rawCode && Object.hasOwn(HTTP_CODE_FACTORIES, rawCode)) {
        return HTTP_CODE_FACTORIES[rawCode]!(authenticated);
    }
    if (rawCode && BUSY_HTTP_CODES.has(rawCode)) {
        return new NearcordError(`Bridge is busy (${rawCode}).`, { code: rawCode, status });
    }
    return errorFromHttpStatus(status, rawCode, authenticated);
}
