import type { CodexInputItem } from './types.ts';

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64URL_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const B64URL_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < B64URL_CHARS.length; i++) {
    B64URL_LOOKUP[B64URL_CHARS.charCodeAt(i)] = i;
}

const TOKEN43_RE = /^[A-Za-z0-9_-]{43}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Matches bridge/src/reader-chats.ts normalizedApp(): reverse-DNS lowercase identifier (e.g. com.nearcord.example).
const APP_ID_RE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;
const BUNDLE_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)+$/;
const HARNESS_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const VOICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export const utf8Encoder = new TextEncoder();
export const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const asciiDecoder = new TextDecoder('latin1');
const B64_BYTES = utf8Encoder.encode(B64_CHARS);
const B64URL_BYTES = utf8Encoder.encode(B64URL_CHARS);

export function encodeBase64(bytes: Uint8Array, urlSafe = false): string {
    const table = urlSafe ? B64URL_BYTES : B64_BYTES;
    const len = bytes.length;
    if (len === 0) return '';
    const rem = len % 3;
    const mainLen = len - rem;
    const outLen = (mainLen / 3) * 4 + (rem === 0 ? 0 : urlSafe ? rem + 1 : 4);
    const out = new Uint8Array(outLen);
    let outPos = 0;
    for (let i = 0; i < mainLen; i += 3) {
        const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
        out[outPos++] = table[(n >> 18) & 63]!;
        out[outPos++] = table[(n >> 12) & 63]!;
        out[outPos++] = table[(n >> 6) & 63]!;
        out[outPos++] = table[n & 63]!;
    }
    if (rem === 1) {
        const n = bytes[mainLen]! << 16;
        out[outPos++] = table[(n >> 18) & 63]!;
        out[outPos++] = table[(n >> 12) & 63]!;
        if (!urlSafe) {
            out[outPos++] = 0x3d;
            out[outPos++] = 0x3d;
        }
    } else if (rem === 2) {
        const n = (bytes[mainLen]! << 16) | (bytes[mainLen + 1]! << 8);
        out[outPos++] = table[(n >> 18) & 63]!;
        out[outPos++] = table[(n >> 12) & 63]!;
        out[outPos++] = table[(n >> 6) & 63]!;
        if (!urlSafe) {
            out[outPos++] = 0x3d;
        }
    }
    return asciiDecoder.decode(out);
}

export function encodeBase64Url(bytes: Uint8Array): string {
    return encodeBase64(bytes, true);
}

/** Strict unpadded RFC 4648 base64url decoder rejecting whitespace and non-zero trailing bits. */
export function decodeBase64Url(input: string): Uint8Array {
    const len = input.length;
    if (len % 4 === 1) {
        throw new TypeError('Invalid base64url length');
    }
    const outLen = Math.floor((len * 3) / 4);
    const out = new Uint8Array(outLen);
    let outPos = 0;
    let i = 0;

    const lookup = (idx: number): number => {
        const code = input.charCodeAt(idx);
        const val = code < 128 ? B64URL_LOOKUP[code]! : -1;
        if (val < 0) throw new TypeError('Invalid base64url character');
        return val;
    };

    for (; i + 3 < len; i += 4) {
        const n = (lookup(i) << 18) | (lookup(i + 1) << 12) | (lookup(i + 2) << 6) | lookup(i + 3);
        out[outPos++] = (n >> 16) & 0xff;
        out[outPos++] = (n >> 8) & 0xff;
        out[outPos++] = n & 0xff;
    }

    const rem = len - i;
    if (rem === 2) {
        const a = lookup(i);
        const b = lookup(i + 1);
        if ((b & 0x0f) !== 0) throw new TypeError('Non-canonical base64url trailing bits');
        out[outPos++] = (a << 2) | (b >> 4);
    } else if (rem === 3) {
        const a = lookup(i);
        const b = lookup(i + 1);
        const c = lookup(i + 2);
        if ((c & 0x03) !== 0) throw new TypeError('Non-canonical base64url trailing bits');
        out[outPos++] = (a << 2) | (b >> 4);
        out[outPos++] = ((b & 0x0f) << 4) | (c >> 2);
    }

    return out;
}

export function isValidToken43(value: unknown): value is string {
    if (typeof value !== 'string' || !TOKEN43_RE.test(value)) return false;
    try {
        const decoded = decodeBase64Url(value);
        return decoded.length === 32 && encodeBase64Url(decoded) === value;
    } catch {
        return false;
    }
}

export function isValidUuid(value: unknown): value is string {
    return typeof value === 'string' && UUID_RE.test(value);
}

export function isValidAppId(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 128 && APP_ID_RE.test(value);
}

export function isValidHarnessId(value: unknown): value is string {
    return typeof value === 'string' && HARNESS_ID_RE.test(value);
}

export function assertHarnessId(value: string): string {
    if (!isValidHarnessId(value)) {
        throw new TypeError(`Invalid harnessId: "${String(value)}"`);
    }
    return value;
}

export function isValidVoiceId(value: unknown): value is string {
    return typeof value === 'string' && VOICE_ID_RE.test(value);
}

const REGIONAL_SHARD_RE = /^[a-z0-9](?:[a-z0-9-]{0,14}[a-z0-9])?$/;
const IPV4_RE = /^\d+(?:\.\d+){3}$/;

/**
 * Returns true if `candidate` matches `trusted` exactly OR is a single-label regional shard
 * directly under a multi-label DNS host (e.g. `eu.relay.nearcord.com` for `relay.nearcord.com`).
 */
export function sameRelayOrigin(candidate: string, trusted: string): boolean {
    try {
        const urlCand = new URL(candidate);
        const urlBase = new URL(trusted);
        if (urlCand.protocol !== urlBase.protocol) return false;
        const portCand = urlCand.port || (urlCand.protocol === 'wss:' ? '443' : '80');
        const portBase = urlBase.port || (urlBase.protocol === 'wss:' ? '443' : '80');
        if (portCand !== portBase) return false;
        const hostCand = urlCand.hostname.toLowerCase();
        const hostBase = urlBase.hostname.toLowerCase();
        if (hostCand === hostBase) return true;
        if (
            urlBase.protocol !== 'wss:' ||
            !hostBase.includes('.') ||
            hostBase.includes(':') ||
            IPV4_RE.test(hostBase)
        ) {
            return false;
        }
        const suffix = `.${hostBase}`;
        if (!hostCand.endsWith(suffix)) return false;
        const shard = hostCand.slice(0, -suffix.length);
        return REGIONAL_SHARD_RE.test(shard);
    } catch {
        return false;
    }
}

export function isValidBundleId(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 128 && BUNDLE_ID_RE.test(value);
}

export function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array {
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.length;
    }
    return out;
}

export function randomToken43(): string {
    const bytes = new Uint8Array(32);
    globalThis.crypto.getRandomValues(bytes);
    return encodeBase64Url(bytes);
}

export function isValidWssUrl(value: unknown, allowLoopbackWs = false): value is string {
    if (typeof value !== 'string' || value.length === 0 || value.length > 1024) return false;
    if (/[^\x21-\x7e]|[@\\?#%]/.test(value)) return false;
    let parsed: URL;
    try {
        parsed = new URL(value);
    } catch {
        return false;
    }
    const okProto =
        parsed.protocol === 'wss:' ||
        (allowLoopbackWs &&
            parsed.protocol === 'ws:' &&
            (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'));
    if (!okProto) return false;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    return parsed.hostname.length > 0;
}

function isValidPrivateIpv6Endpoint(endpoint: string): boolean {
    try {
        const parsed = new URL(`http://${endpoint}`);
        if (!parsed.hostname.startsWith('[') || !parsed.hostname.endsWith(']')) return false;
        const inner = parsed.hostname.slice(1, -1);
        // Only allow loopback (::1), ULA (fc00::/7), or link-local (fe80::/10).
        if (inner === '::1') return true;
        const [firstHextet = ''] = inner.split(':');
        if (firstHextet.length !== 4) return false;
        const firstWord = Number.parseInt(firstHextet, 16);
        return (firstWord & 0xfe00) === 0xfc00 || (firstWord & 0xffc0) === 0xfe80;
    } catch {
        return false;
    }
}

export function isValidLanEndpoint(value: unknown): value is string {
    if (typeof value !== 'string' || value.length === 0 || value.length > 128) return false;
    const match = /^(\[[0-9a-fA-F:]+\]|[0-9.]+):([1-9][0-9]{0,4})$/.exec(value);
    if (!match) return false;
    const [, host, rawPort] = match;
    const port = Number(rawPort);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return false;
    if (host.startsWith('[')) {
        return isValidPrivateIpv6Endpoint(value);
    }
    const octets = host.split('.');
    if (octets.length !== 4) return false;
    const nums = octets.map((o) => (/^(?:0|[1-9][0-9]{0,2})$/.test(o) ? Number(o) : -1));
    if (nums.some((n) => n < 0 || n > 255)) return false;
    const [a, b] = nums as [number, number, number, number];
    return host === '127.0.0.1' || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function checkedCodexInputItems(items: readonly CodexInputItem[] | undefined): CodexInputItem[] {
    if (items === undefined) return [];
    if (!Array.isArray(items) || items.length > 32) throw new TypeError('Invalid inputItems');
    return items.map(({ type, name, path }: CodexInputItem) => {
        if (type !== 'skill' && type !== 'mention') throw new TypeError('Invalid input item type');
        assertSafeText(name, 256, false);
        assertSafeText(path, 4096, false);
        if (!name.trim() || !path.trim() || /[\p{Cc}\p{Cs}]/u.test(name) || /[\p{Cc}\p{Cs}]/u.test(path)) {
            throw new TypeError('Invalid input item name or path');
        }
        return { type, name, path };
    });
}

export function assertSafeText(value: string, maxBytes: number, multiline = true): void {
    if (typeof value !== 'string') throw new TypeError('Expected string');
    const encoded = utf8Encoder.encode(value);
    if (encoded.length > maxBytes) {
        throw new RangeError(`Text exceeds maximum length of ${maxBytes} UTF-8 bytes`);
    }
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code === 0x7f) throw new TypeError('Text contains invalid control character');
        if (code < 0x20 && !(multiline && (code === 0x09 || code === 0x0a || code === 0x0d))) {
            throw new TypeError('Text contains invalid control character');
        }
    }
}
