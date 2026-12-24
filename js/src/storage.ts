import {
    decodeBase64Url,
    encodeBase64Url,
    isValidLanEndpoint,
    isValidToken43,
    isValidWssUrl,
    randomToken43,
} from './encoding.ts';
import type { IdentityKeyPair, NearcordProto } from './proto.ts';

/**
 * Hierarchical access level granted to a paired installation or assigned to a thread:
 * - `'chat'`: text, voice, attachments, structured JSON — strict read-only sandbox (no local tools).
 * - `'workspace'`: isolated per-chat workspace folder for reading/writing artifacts (no shell/MCP/network).
 * - `'full_agent'`: transparent access to the computer owner's native Codex environment (tools, MCP, skills, approvals).
 */
export type AccessLevel = 'chat' | 'workspace' | 'full_agent';

export const ACCESS_LEVELS: readonly AccessLevel[] = Object.freeze(['chat', 'workspace', 'full_agent']);

export const ACCESS_RANK: Readonly<Record<AccessLevel, number>> = Object.freeze({
    chat: 0,
    workspace: 1,
    full_agent: 2,
});

export const DEFAULT_ACCESS: AccessLevel = 'chat';

export function isAccessLevel(value: unknown): value is AccessLevel {
    return typeof value === 'string' && (ACCESS_LEVELS as readonly string[]).includes(value);
}

export function parseAccessLevel(value: unknown): AccessLevel {
    if (!isAccessLevel(value)) {
        throw new TypeError(`Invalid access level: ${String(value)}`);
    }
    return value;
}

export function permitsAccess(granted: AccessLevel, required: AccessLevel): boolean {
    return ACCESS_RANK[granted] >= ACCESS_RANK[required];
}

export interface BridgeBinding {
    readonly bridgeId: string;
    readonly bridgePublicKey: string;
    /** Absent only during unauthenticated code discovery. */
    readonly identityPin?: string;
    readonly relayUrl: string | null;
    readonly lastLanEndpoint: string | null;
}

export function validateBridgeBinding(value: unknown, proto: NearcordProto, allowLoopbackWs = false): BridgeBinding {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('Invalid bridge binding object.');
    }
    const raw = value as Record<string, unknown>;
    const { bridgeId, bridgePublicKey, relayUrl = null, lastLanEndpoint = null } = raw;
    if (!isValidToken43(bridgeId) || !isValidToken43(bridgePublicKey)) {
        throw new TypeError('Invalid bridgeId or bridgePublicKey.');
    }
    const { identityPin } = raw;
    if (identityPin !== undefined && !isValidToken43(identityPin)) {
        throw new TypeError('Invalid hybrid identity pin.');
    }
    const pubBytes = decodeBase64Url(bridgePublicKey);
    if (pubBytes.length !== 32 || proto.bridgeIdFromPublicKey(pubBytes) !== bridgeId) {
        throw new TypeError('bridgeId does not match SHA-256 of bridgePublicKey.');
    }
    if (relayUrl !== null && !isValidWssUrl(relayUrl, allowLoopbackWs)) {
        throw new TypeError('Invalid relayUrl in bridge binding.');
    }
    if (lastLanEndpoint !== null && !isValidLanEndpoint(lastLanEndpoint)) {
        throw new TypeError('Invalid lastLanEndpoint in bridge binding.');
    }
    return {
        bridgeId,
        bridgePublicKey,
        ...(identityPin !== undefined ? { identityPin } : {}),
        relayUrl,
        lastLanEndpoint,
    };
}

export interface NearcordStorage {
    /** Serialize read/compare/write across all instances of durable storage. */
    withLock?<T>(key: string, operation: () => Promise<T>): Promise<T>;
    getItem(key: string): string | null | Promise<string | null>;
    setItem(key: string, value: string): void | Promise<void>;
    removeItem(key: string): void | Promise<void>;
}

const queues = new WeakMap<NearcordStorage, Map<string, Promise<void>>>();

/** Serialize the entire read/compare/write, including a first launch in another tab. */
export async function withStorageLock<T>(
    adapter: NearcordStorage,
    key: string,
    operation: () => Promise<T>,
): Promise<T> {
    if (adapter.withLock) return adapter.withLock(key, operation);
    const storage = adapter;
    const name = key;
    const queue = queues.get(storage) ?? new Map<string, Promise<void>>();
    queues.set(storage, queue);
    const result = (queue.get(name) ?? Promise.resolve()).then(operation);
    const done = () => {
        if (queue.get(name) === tail) queue.delete(name);
    };
    const tail = result.then(done, done);
    queue.set(name, tail);
    return result;
}

/** Simple in-memory key-value storage (default for Node/Bun/tests). */
export class MemoryStorage implements NearcordStorage {
    readonly #map = new Map<string, string>();

    getItem(key: string): string | null {
        return this.#map.get(key) ?? null;
    }

    setItem(key: string, value: string): void {
        this.#map.set(key, value);
    }

    removeItem(key: string): void {
        this.#map.delete(key);
    }
}

export interface PersistedPairing {
    /** Unique identifier of this specific pairing grant (prevents stale sessions from erasing newer pairings). */
    readonly grantId: string;
    readonly binding: BridgeBinding;
    readonly bearerToken: string;
    readonly grantedAccess: AccessLevel;
    readonly canOpenOnComputer: boolean;
}

export interface StoredDeviceState {
    readonly identity: IdentityKeyPair;
    readonly devicePin: string;
    /** Durable installation owner key preserved across re-pairings so chat history remains owned by this installation. */
    readonly ownerKey: string;
    readonly pairing: PersistedPairing | null;
}

interface SerializedState {
    version: 5;
    devicePin: string;
    deviceSecret: string;
    devicePublic: string;
    ownerKey: string;
    pairing: {
        grantId: string;
        binding: BridgeBinding;
        bearerToken: string;
        grantedAccess: AccessLevel;
        canOpenOnComputer: boolean;
    } | null;
}

function parsePersistedPairing(
    rawPairing: unknown,
    proto: NearcordProto,
    allowLoopbackWs: boolean,
): PersistedPairing | null {
    if (!rawPairing || typeof rawPairing !== 'object' || Array.isArray(rawPairing)) {
        return null;
    }
    const p = rawPairing as Partial<NonNullable<SerializedState['pairing']>>;
    const binding = validateBridgeBinding(p.binding, proto, allowLoopbackWs);
    if (!isValidToken43(p.grantId) || !isValidToken43(p.bearerToken) || !isAccessLevel(p.grantedAccess)) {
        return null;
    }
    return {
        grantId: p.grantId,
        binding,
        bearerToken: p.bearerToken,
        grantedAccess: p.grantedAccess,
        canOpenOnComputer: Boolean(p.canOpenOnComputer),
    };
}

function parseIdentity(proto: NearcordProto, encoded: string, routingKey: string, pin: string): IdentityKeyPair {
    const secretKey = decodeBase64Url(encoded);
    try {
        if (secretKey.length !== 64 || encodeBase64Url(secretKey) !== encoded)
            throw new TypeError('Invalid signing identity.');
        const publicKey = proto.publicKeyFromSecret(secretKey);
        if (encodeBase64Url(publicKey) !== routingKey || encodeBase64Url(proto.identityPin(secretKey)) !== pin) {
            throw new TypeError('Stored signing keys do not match.');
        }
        return { secretKey, publicKey };
    } catch (error) {
        secretKey.fill(0);
        throw error;
    }
}

export function parseDeviceState(raw: string, proto: NearcordProto, allowLoopbackWs = false): StoredDeviceState | null {
    if (!raw) return null;
    try {
        const parsedRaw: unknown = JSON.parse(raw);
        if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
            return null;
        }
        const parsed = parsedRaw as Partial<SerializedState>;
        if (
            parsed.version !== 5 ||
            typeof parsed.deviceSecret !== 'string' ||
            parsed.deviceSecret.length !== 86 ||
            !isValidToken43(parsed.devicePin) ||
            !isValidToken43(parsed.devicePublic) ||
            !isValidToken43(parsed.ownerKey)
        ) {
            return null;
        }
        let pairing: PersistedPairing | null = null;
        if (parsed.pairing !== null) {
            pairing = parsePersistedPairing(parsed.pairing, proto, allowLoopbackWs);
            if (!pairing?.binding.identityPin) return null;
        }
        return {
            identity: parseIdentity(proto, parsed.deviceSecret, parsed.devicePublic, parsed.devicePin),
            devicePin: parsed.devicePin,
            ownerKey: parsed.ownerKey,
            pairing,
        };
    } catch {
        return null;
    }
}

export async function loadDeviceState(
    storage: NearcordStorage,
    key: string,
    proto: NearcordProto,
    allowLoopbackWs = false,
): Promise<StoredDeviceState | null> {
    const raw = await storage.getItem(key);
    if (raw === null) return null;
    const state = parseDeviceState(raw, proto, allowLoopbackWs);
    if (!state)
        throw new Error('Stored device credentials are invalid. Restore or explicitly forget this installation.');
    return state;
}

export function createFreshDeviceState(proto: NearcordProto): StoredDeviceState {
    const identity = proto.generateIdentity();
    return {
        identity,
        devicePin: encodeBase64Url(proto.identityPin(identity.secretKey)),
        ownerKey: randomToken43(),
        pairing: null,
    };
}

export async function saveDeviceState(storage: NearcordStorage, key: string, state: StoredDeviceState): Promise<void> {
    if (state.pairing && !isValidToken43(state.pairing.binding.identityPin)) {
        throw new TypeError('Refusing to persist an unpinned grant.');
    }
    if (state.identity.secretKey.length !== 64 || !isValidToken43(state.devicePin))
        throw new TypeError('Invalid signing identity.');
    const serialized: SerializedState = {
        version: 5,
        devicePin: state.devicePin,
        deviceSecret: encodeBase64Url(state.identity.secretKey),
        devicePublic: encodeBase64Url(state.identity.publicKey),
        ownerKey: state.ownerKey,
        pairing: state.pairing
            ? {
                  grantId: state.pairing.grantId,
                  binding: state.pairing.binding,
                  bearerToken: state.pairing.bearerToken,
                  grantedAccess: state.pairing.grantedAccess,
                  canOpenOnComputer: state.pairing.canOpenOnComputer,
              }
            : null,
    };
    await storage.setItem(key, JSON.stringify(serialized));
}
