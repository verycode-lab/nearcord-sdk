import {
    isValidAppId,
    isValidBundleId,
    isValidLanEndpoint,
    isValidToken43,
    isValidWssUrl,
    sameRelayOrigin,
} from './encoding.ts';
import { BridgeOfflineError, InvalidInvitationError, errorFromHttp } from './errors.ts';
import type { NearcordProto } from './proto.ts';
import { validateBridgeBinding, type BridgeBinding } from './storage.ts';

export interface ParsedPairingUri {
    readonly version: 4;
    readonly binding: BridgeBinding;
    readonly secret: string;
}

function validateUriComponents(parsed: URL): void {
    if (parsed.protocol !== 'nearcord:') {
        throw new InvalidInvitationError('Unsupported pairing URI scheme.');
    }
    if (parsed.hostname !== 'pair' || (parsed.pathname && parsed.pathname !== '/')) {
        throw new InvalidInvitationError('Unexpected pairing URI path.');
    }
    if (parsed.hash || parsed.username || parsed.password || parsed.port) {
        throw new InvalidInvitationError('Invalid pairing URI components.');
    }
    const fields = new Set(['v', 'bid', 'ik', 'pq', 's', 'relay', 'lan']);
    for (const key of parsed.searchParams.keys()) {
        if (!fields.delete(key)) throw new InvalidInvitationError('Unexpected or duplicate pairing field.');
    }
    if (parsed.searchParams.get('v') !== '4') {
        throw new InvalidInvitationError('Only pairing URI v4 is supported.');
    }
}

/**
 * Strictly parses a v4 Nearcord QR URI:
 * `nearcord://pair?v=4&bid=<43>&ik=<43>&pq=<43>&s=<43>&relay=<wssUrl>[&lan=<host:port>]`
 */
export function parsePairingUri(uri: string, proto: NearcordProto, allowLoopbackWs = false): ParsedPairingUri {
    if (typeof uri !== 'string' || uri.length === 0 || uri.length > 2048) {
        throw new InvalidInvitationError('Invalid pairing URI.');
    }
    let parsed: URL;
    try {
        parsed = new URL(uri);
    } catch {
        throw new InvalidInvitationError('Malformed pairing URI.');
    }
    validateUriComponents(parsed);
    const bid = parsed.searchParams.get('bid');
    const ik = parsed.searchParams.get('ik');
    const identityPin = parsed.searchParams.get('pq');
    const secret = parsed.searchParams.get('s');
    const relay = parsed.searchParams.get('relay');
    const lan = parsed.searchParams.get('lan');

    if (!isValidToken43(bid) || !isValidToken43(ik) || !isValidToken43(identityPin) || !isValidToken43(secret)) {
        throw new InvalidInvitationError('Pairing URI contains invalid cryptographic tokens.');
    }
    if (!isValidWssUrl(relay, allowLoopbackWs)) {
        throw new InvalidInvitationError('Pairing URI contains invalid relay URL.');
    }
    if (lan !== null && !isValidLanEndpoint(lan)) {
        throw new InvalidInvitationError('Pairing URI contains invalid LAN endpoint.');
    }

    let binding: BridgeBinding;
    try {
        binding = validateBridgeBinding(
            { bridgeId: bid, bridgePublicKey: ik, identityPin, relayUrl: relay, lastLanEndpoint: lan },
            proto,
            allowLoopbackWs,
        );
    } catch {
        throw new InvalidInvitationError('Pairing URI bridgeId does not match public key.');
    }

    return { version: 4, binding, secret };
}

export function normalizePairCode(code: string): string {
    if (typeof code !== 'string' || code.length > 32) {
        throw new InvalidInvitationError('Enter a 9-digit pairing code (DDD-DDD-DDD).');
    }
    if (/[^0-9\-\s]/.test(code)) {
        throw new InvalidInvitationError('Pairing code may only contain digits, hyphens, and spaces.');
    }
    const digits = code.replace(/[-\s]/g, '');
    if (!/^\d{9}$/.test(digits)) {
        throw new InvalidInvitationError('Pairing code must contain exactly 9 digits.');
    }
    return digits;
}

export function formatPairCode(code: string): string {
    const digits = normalizePairCode(code);
    return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6, 9)}`;
}

export function relayHttpOrigin(relayUrl: string, allowLoopbackWs = false): string {
    if (!isValidWssUrl(relayUrl, allowLoopbackWs)) {
        throw new TypeError(`Invalid relay URL: "${relayUrl}"`);
    }
    const url = new URL(relayUrl);
    const httpProto = url.protocol === 'ws:' ? 'http:' : 'https:';
    return `${httpProto}//${url.host}`;
}

export interface RedeemPairCodeOptions {
    readonly relayUrl: string;
    readonly appId: string;
    readonly codeHash: string;
    readonly appBearerToken?: string;
    readonly bundleId?: string;
    readonly fetchImpl?: typeof fetch;
    readonly signal?: AbortSignal;
    readonly allowLoopbackWs?: boolean;
}

export interface RedeemedPairCode {
    readonly binding: BridgeBinding;
    readonly pairTicket: string;
}

function buildRedeemHeaders(options: RedeemPairCodeOptions): Record<string, string> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Nearcord-App': options.appId,
    };
    if (options.bundleId !== undefined) headers['X-Nearcord-Bundle'] = options.bundleId;
    if (options.appBearerToken !== undefined) headers['Authorization'] = `Bearer ${options.appBearerToken}`;
    return headers;
}

async function readOptionalJsonObject(res: Response): Promise<Record<string, unknown> | undefined> {
    try {
        const parsed = (await res.json()) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
        }
    } catch {
        // Ignore non-JSON body.
    }
    return undefined;
}

function parseRedeemedPairResponse(
    body: Record<string, unknown> | undefined,
    relayUrl: string,
    allowLoopback: boolean,
    proto: NearcordProto,
): RedeemedPairCode {
    const pairTicket = body?.pairTicket;
    if (!isValidToken43(pairTicket)) {
        throw new InvalidInvitationError('Relay returned malformed pairing descriptor.');
    }

    let binding: BridgeBinding;
    try {
        binding = validateBridgeBinding(
            {
                bridgeId: body?.bridgeId,
                bridgePublicKey: body?.bridgePublicKey,
                relayUrl: body?.relayUrl ?? relayUrl,
                lastLanEndpoint: body?.lanEndpoint ?? null,
            },
            proto,
            allowLoopback,
        );
    } catch {
        throw new InvalidInvitationError('Relay returned invalid bridge identity binding.');
    }

    // Do not redirect pairing traffic to an untrusted relay origin on the strength of a lookup response.
    if (!binding.relayUrl || !sameRelayOrigin(binding.relayUrl, relayUrl)) {
        throw new InvalidInvitationError('Relay returned an untrusted relay origin.');
    }

    return { binding, pairTicket };
}

export async function redeemPairCode(options: RedeemPairCodeOptions, proto: NearcordProto): Promise<RedeemedPairCode> {
    const allowLoopback = options.allowLoopbackWs ?? false;
    if (!isValidAppId(options.appId)) throw new TypeError('Invalid appId.');
    if (!isValidToken43(options.codeHash)) throw new InvalidInvitationError('Invalid pairing code hash.');
    if (options.bundleId !== undefined && !isValidBundleId(options.bundleId)) {
        throw new TypeError('Invalid bundleId.');
    }

    const origin = relayHttpOrigin(options.relayUrl, allowLoopback);
    const endpoint = `${origin}/v2/pair-codes/redeem?appId=${encodeURIComponent(options.appId)}`;
    const fetchFn = options.fetchImpl ?? globalThis.fetch;
    let res: Response;
    try {
        res = await fetchFn(endpoint, {
            method: 'POST',
            headers: buildRedeemHeaders(options),
            body: JSON.stringify({ codeHash: options.codeHash }),
            ...(options.signal ? { signal: options.signal } : {}),
        });
    } catch (err) {
        if (options.signal?.aborted) throw err;
        throw new BridgeOfflineError('Could not reach Nearcord relay to redeem pairing code.');
    }

    const body = await readOptionalJsonObject(res);
    if (!res.ok) throw errorFromHttp(res.status, body, false);

    return parseRedeemedPairResponse(body, options.relayUrl, allowLoopback, proto);
}
