import {
    assertSafeText,
    isValidAppId,
    isValidBundleId,
    isValidLanEndpoint,
    isValidToken43,
    isValidWssUrl,
    randomToken43,
    sameRelayOrigin,
} from './encoding.ts';
import {
    BridgeOfflineError,
    HandshakeFailedError,
    InvalidInvitationError,
    PairingRevokedError,
    TurnCancelledError,
} from './errors.ts';
import type { LanCandidate } from './lan.ts';
import { normalizePairCode, parsePairingUri, redeemPairCode } from './pairing.ts';
import type { IdentityKeyPair, NearcordProto } from './proto.ts';
import { loadNearcordProto } from './proto.ts';
import type { RouteHint } from './relay-transport.ts';
import { RelayV2Transport } from './relay-transport.ts';
import { LiveNearcordSession } from './session.ts';
import type { AccessLevel, BridgeBinding, NearcordStorage, PersistedPairing, StoredDeviceState } from './storage.ts';
import {
    DEFAULT_ACCESS,
    MemoryStorage,
    createFreshDeviceState,
    isAccessLevel,
    loadDeviceState,
    parseAccessLevel,
    parseDeviceState,
    saveDeviceState,
    validateBridgeBinding,
    withStorageLock,
} from './storage.ts';
import type { NearcordConfig, NearcordSession, PairByCodeOptions, PairByUriOptions } from './types.ts';
import { WebStorageAdapter } from './web-storage.ts';

export const DEFAULT_RELAY_URL = 'wss://relay.nearcord.com/v2/client';

function preservePin(binding: BridgeBinding, state: StoredDeviceState): BridgeBinding {
    const saved = state.pairing?.binding;
    if (!saved || saved.bridgeId !== binding.bridgeId) return binding;
    if (!saved.identityPin || (binding.identityPin !== undefined && binding.identityPin !== saved.identityPin)) {
        throw new HandshakeFailedError('Bridge identity changed.');
    }
    return { ...binding, identityPin: saved.identityPin };
}

function sanitizeDeviceLabel(raw: string | undefined): string {
    const value = (raw ?? 'Web Client')
        .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '')
        .trim()
        .slice(0, 64);
    return value.length > 0 ? value : 'Web Client';
}

export class NearcordClient {
    readonly #config: NearcordConfig;
    readonly #relayUrl: string;
    readonly #defaultAccess: AccessLevel;
    readonly #storage: NearcordStorage;
    readonly #storageKey: string;
    readonly #allowLoopbackWs: boolean;
    #protoPromise: Promise<NearcordProto> | undefined;

    constructor(config: NearcordConfig) {
        if (!isValidAppId(config.appId)) {
            throw new TypeError(
                `Invalid appId "${String(config.appId)}": expected reverse-DNS lowercase identifier (e.g. "com.nearcord.example").`,
            );
        }
        assertSafeText(config.appName, 128, false);
        if (config.appName.trim().length === 0) {
            throw new TypeError('appName must not be empty.');
        }
        if (config.bundleId !== undefined && !isValidBundleId(config.bundleId)) {
            throw new TypeError(`Invalid bundleId: "${config.bundleId}"`);
        }
        if (config.deviceKind !== undefined && !['tv', 'phone', 'tablet'].includes(config.deviceKind)) {
            throw new TypeError('deviceKind must be tv, phone, or tablet.');
        }
        const allowLoopback = config.allowLoopbackWs ?? false;
        const relayUrl = config.relayUrl ?? DEFAULT_RELAY_URL;
        if (!isValidWssUrl(relayUrl, allowLoopback)) {
            throw new TypeError(`Invalid relayUrl: "${relayUrl}"`);
        }

        this.#config = config;
        this.#relayUrl = relayUrl;
        this.#defaultAccess =
            config.defaultAccess !== undefined ? parseAccessLevel(config.defaultAccess) : DEFAULT_ACCESS;
        this.#storage =
            config.storage ??
            (typeof window !== 'undefined' || 'indexedDB' in globalThis
                ? new WebStorageAdapter()
                : new MemoryStorage());
        this.#storageKey = config.storageKey ?? `device-v5:${config.appId}`;
        this.#allowLoopbackWs = allowLoopback;
    }

    get appId(): string {
        return this.#config.appId;
    }

    get relayUrl(): string {
        return this.#relayUrl;
    }

    async #getProto(): Promise<NearcordProto> {
        if (!this.#protoPromise) {
            this.#protoPromise = loadNearcordProto(this.#config.wasmSource);
            this.#protoPromise.catch(() => {
                this.#protoPromise = undefined;
            });
        }
        return this.#protoPromise;
    }

    #enqueueStorageOp<T>(op: () => Promise<T>): Promise<T> {
        return withStorageLock(this.#storage, this.#storageKey, op);
    }

    #ensureIdentity(proto: NearcordProto): Promise<StoredDeviceState> {
        return this.#enqueueStorageOp(async () => {
            const existing = await loadDeviceState(this.#storage, this.#storageKey, proto, this.#allowLoopbackWs);
            if (existing) return existing;
            const fresh = createFreshDeviceState(proto);
            await saveDeviceState(this.#storage, this.#storageKey, fresh);
            return fresh;
        });
    }

    async #clearPersistedPairing(proto: NearcordProto, expectedGrantId: string): Promise<void> {
        await this.#enqueueStorageOp(async () => {
            const current = await loadDeviceState(this.#storage, this.#storageKey, proto, this.#allowLoopbackWs);
            if (!current || !current.pairing) return;
            // Compare strictly against this specific pairing's grantId so an old session closing
            // or revoking can NEVER erase a newer replacement pairing (even to the same bridgeId).
            if (current.pairing.grantId !== expectedGrantId) {
                return;
            }
            await saveDeviceState(this.#storage, this.#storageKey, {
                ...current,
                pairing: null,
            });
        });
    }

    async #updatePersistedBinding(
        proto: NearcordProto,
        expectedGrantId: string,
        nextBinding: BridgeBinding,
    ): Promise<void> {
        await this.#enqueueStorageOp(async () => {
            const current = await loadDeviceState(this.#storage, this.#storageKey, proto, this.#allowLoopbackWs);
            if (!current || !current.pairing || current.pairing.grantId !== expectedGrantId) {
                return;
            }
            if (current.pairing.binding.identityPin !== nextBinding.identityPin) {
                throw new HandshakeFailedError('Route updates must preserve the identity pin.');
            }
            await saveDeviceState(this.#storage, this.#storageKey, {
                ...current,
                pairing: {
                    ...current.pairing,
                    binding: nextBinding,
                },
            });
        });
    }

    async #updatePersistedAccess(
        proto: NearcordProto,
        expectedGrantId: string,
        nextAccess: AccessLevel,
    ): Promise<void> {
        await this.#enqueueStorageOp(async () => {
            const current = await loadDeviceState(this.#storage, this.#storageKey, proto, this.#allowLoopbackWs);
            if (!current || !current.pairing || current.pairing.grantId !== expectedGrantId) {
                return;
            }
            await saveDeviceState(this.#storage, this.#storageKey, {
                ...current,
                pairing: {
                    ...current.pairing,
                    grantedAccess: nextAccess,
                },
            });
        });
    }

    #createTransport(
        proto: NearcordProto,
        identity: IdentityKeyPair,
        binding: BridgeBinding,
        bearerToken: string | null,
        grantIdRef: { current: string | null },
        sessionRef: { current: LiveNearcordSession | null },
        pairingRoute?: LanCandidate | 'relay',
    ): RelayV2Transport {
        const onRouteHint = (hint: RouteHint) => {
            const { current } = sessionRef;
            const { current: grantId } = grantIdRef;
            if (!current || !grantId) return;
            const nextLan = hint.lastLanEndpoint ?? current.binding.lastLanEndpoint;
            const nextRelay = hint.relayUrl ?? current.binding.relayUrl;
            if (nextLan === current.binding.lastLanEndpoint && nextRelay === current.binding.relayUrl) {
                return;
            }
            const next: BridgeBinding = {
                ...current.binding,
                lastLanEndpoint: nextLan,
                relayUrl: nextRelay,
            };
            current.updateBinding(next);
            void this.#updatePersistedBinding(proto, grantId, next).catch(() => {});
        };

        return new RelayV2Transport({
            proto,
            binding,
            appId: this.#config.appId,
            deviceIdentity: identity,
            bearerToken,
            ...(this.#config.lan ? { lan: this.#config.lan } : {}),
            ...(pairingRoute ? { pairingRoute } : {}),
            // Bind appBearerToken strictly to the trusted relayUrl origin (never leak to foreign QR relay origins).
            ...(this.#config.appBearerToken !== undefined
                ? { appBearerToken: this.#config.appBearerToken, trustedRelayUrl: this.#relayUrl }
                : {}),
            ...(this.#config.bundleId !== undefined ? { bundleId: this.#config.bundleId } : {}),
            ...(this.#config.authMode !== undefined ? { authMode: this.#config.authMode } : {}),
            ...(this.#config.webSocketFactory !== undefined ? { webSocketFactory: this.#config.webSocketFactory } : {}),
            allowLoopbackWs: this.#allowLoopbackWs,
            ...(this.#config.maxUnackedBytes !== undefined ? { maxUnackedBytes: this.#config.maxUnackedBytes } : {}),
            onRecoveryCheck: () => {
                void sessionRef.current?.verifyPairing().catch(() => {});
            },
            onRevoked: () => {
                sessionRef.current?.markRevoked();
                const grantId = grantIdRef.current;
                if (grantId) {
                    void this.#clearPersistedPairing(proto, grantId).catch(() => {});
                }
            },
            onRouteHint,
        });
    }

    async pairByUri(qrUri: string, options: PairByUriOptions = {}): Promise<NearcordSession> {
        if (this.#config.reviewSession) return this.#config.reviewSession;
        const proto = await this.#getProto();
        const parsed = parsePairingUri(qrUri, proto, this.#allowLoopbackWs);
        const state = await this.#ensureIdentity(proto);
        const access = options.access !== undefined ? parseAccessLevel(options.access) : this.#defaultAccess;
        const deviceLabel = sanitizeDeviceLabel(options.deviceLabel ?? this.#config.deviceLabel);
        // Reuse durable installation ownerKey so re-pairing preserves prior chat ownership & replaces the single Bridge slot.
        const { ownerKey } = state;

        const grantIdRef: { current: string | null } = { current: null };
        const sessionRef: { current: LiveNearcordSession | null } = { current: null };
        const binding = preservePin(parsed.binding, state);
        const transport = this.#createTransport(proto, state.identity, binding, null, grantIdRef, sessionRef);

        try {
            const info = await transport.connect(options.signal);
            // Security invariant: QR + workspace/full_agent ALWAYS requires desktop confirmation with SAS!
            if (access !== 'chat') {
                options.onSasCode?.(info.sasCode);
            }

            const reply = await transport.requestJson(
                '/v1/pair',
                {
                    secret: parsed.secret,
                    appId: this.#config.appId,
                    projectName: this.#config.appName,
                    ownerKey,
                    deviceLabel,
                    ...(this.#config.deviceKind && { deviceKind: this.#config.deviceKind }),
                    access,
                },
                {
                    timeoutMs: 70_000,
                    expectedSessionHandleId: info.sessionHandleId,
                    ...(options.signal ? { signal: options.signal } : {}),
                },
            );

            return await this.#commitPairing(proto, state, binding, reply, transport, grantIdRef, sessionRef);
        } catch (err) {
            transport.close();
            throw err;
        }
    }

    async #resolveNearby(
        proto: NearcordProto,
        state: StoredDeviceState,
        codeHash: string,
        relayUrl: string,
        grant: { current: string | null },
        session: { current: LiveNearcordSession | null },
        attempted: Set<string>,
        timeoutMs: number,
        signal?: AbortSignal,
    ) {
        const { lan } = this.#config;
        if (!lan) return;
        const timeout = AbortSignal.timeout(timeoutMs + 4000);
        const limit = signal ? AbortSignal.any([signal, timeout]) : timeout;
        let count = 0;
        try {
            for await (const route of lan.candidates({ signal: limit, timeoutMs })) {
                if (limit.aborted || ++count > 4) break;
                if (attempted.has(route.endpoint)) continue;
                attempted.add(route.endpoint);
                let candidate: RelayV2Transport | undefined;
                try {
                    const untrusted = validateBridgeBinding(
                        {
                            bridgeId: route.bridgeId,
                            bridgePublicKey: route.bridgePublicKey,
                            relayUrl,
                            lastLanEndpoint: route.endpoint,
                        },
                        proto,
                        this.#allowLoopbackWs,
                    );
                    const binding = preservePin(untrusted, state);
                    candidate = this.#createTransport(proto, state.identity, binding, null, grant, session, route);
                    const info = await candidate.connect(limit);
                    const response = await candidate.requestJson(
                        '/v1/pair-code/resolve',
                        { codeHash },
                        {
                            signal: limit,
                            timeoutMs: 1500,
                            maxResponseBytes: 4096,
                            expectedSessionHandleId: info.sessionHandleId,
                        },
                    );
                    if (isValidToken43(response.pairTicket))
                        return { binding, pairTicket: response.pairTicket, transport: candidate, info };
                } catch {
                    /* Multiple computers can share this network. */
                }
                candidate?.close();
            }
        } catch {
            /* Fall through to the configured Relay when discovery is unavailable. */
        }
        if (signal?.aborted) throw new TurnCancelledError();
        return;
    }

    #redemptionBearer(relayUrl: string) {
        return sameRelayOrigin(relayUrl, this.#relayUrl) ? this.#config.appBearerToken : undefined;
    }

    async #resolveCode(
        proto: NearcordProto,
        state: StoredDeviceState,
        codeHash: string,
        relayUrl: string,
        grant: { current: string | null },
        session: { current: LiveNearcordSession | null },
        options: PairByCodeOptions,
    ) {
        const attempted = new Set<string>();
        const local = (ms: number) =>
            this.#resolveNearby(proto, state, codeHash, relayUrl, grant, session, attempted, ms, options.signal);
        const nearby = await local(400);
        if (nearby) return nearby;
        if (options.signal?.aborted) throw new TurnCancelledError();
        try {
            const trustedAppBearer = this.#redemptionBearer(relayUrl);
            const redeemed = await redeemPairCode(
                {
                    relayUrl,
                    appId: this.#config.appId,
                    codeHash,
                    ...(trustedAppBearer !== undefined ? { appBearerToken: trustedAppBearer } : {}),
                    ...(this.#config.bundleId !== undefined ? { bundleId: this.#config.bundleId } : {}),
                    ...(this.#config.fetchImpl !== undefined ? { fetchImpl: this.#config.fetchImpl } : {}),
                    ...(options.signal ? { signal: options.signal } : {}),
                    allowLoopbackWs: this.#allowLoopbackWs,
                },
                proto,
            );

            const binding = preservePin(redeemed.binding, state);
            const transport = this.#createTransport(proto, state.identity, binding, null, grant, session, 'relay');
            return { binding, transport, pairTicket: redeemed.pairTicket, info: undefined };
        } catch (error) {
            // A sleeping network interface may miss the first DNS-SD answer.
            if (error instanceof BridgeOfflineError || error instanceof InvalidInvitationError) {
                const delayed = await local(3000);
                if (delayed) return delayed;
            }
            throw error;
        }
    }

    async pairByCode(code: string, options: PairByCodeOptions): Promise<NearcordSession> {
        if (this.#config.reviewSession) return this.#config.reviewSession;
        const proto = await this.#getProto();
        const digits = normalizePairCode(code);
        const codeHash = proto.pairCodeHash(digits);
        const access = options.access !== undefined ? parseAccessLevel(options.access) : this.#defaultAccess;
        const deviceLabel = sanitizeDeviceLabel(options.deviceLabel ?? this.#config.deviceLabel);
        const relayUrl = options.relayUrl ?? this.#relayUrl;

        const state = await this.#ensureIdentity(proto);
        const { ownerKey } = state;
        const grantIdRef: { current: string | null } = { current: null };
        const sessionRef: { current: LiveNearcordSession | null } = { current: null };
        const pending = await this.#resolveCode(proto, state, codeHash, relayUrl, grantIdRef, sessionRef, options);
        const { binding, transport } = pending;
        try {
            const info = pending.info ?? (await transport.connect(options.signal));
            if (options.signal?.aborted) throw new TurnCancelledError();
            // Display the 6-digit SAS bound strictly to this exact PQ handshake transcript.
            options.onSasCode(info.sasCode);

            const reply = await transport.requestJson(
                '/v1/pair',
                {
                    mode: 'code',
                    codeHash,
                    pairTicket: pending.pairTicket,
                    appId: this.#config.appId,
                    projectName: this.#config.appName,
                    ownerKey,
                    deviceLabel,
                    ...(this.#config.deviceKind && { deviceKind: this.#config.deviceKind }),
                    access,
                },
                {
                    timeoutMs: 70_000,
                    expectedSessionHandleId: info.sessionHandleId,
                    ...(options.signal ? { signal: options.signal } : {}),
                },
            );

            return await this.#commitPairing(proto, state, binding, reply, transport, grantIdRef, sessionRef);
        } catch (err) {
            transport.close();
            throw err;
        }
    }

    async #commitPairing(
        proto: NearcordProto,
        state: StoredDeviceState,
        binding: BridgeBinding,
        reply: Record<string, unknown>,
        transport: RelayV2Transport,
        grantIdRef: { current: string | null },
        sessionRef: { current: LiveNearcordSession | null },
    ): Promise<NearcordSession> {
        const { token } = reply;
        if (!isValidToken43(token)) {
            throw new InvalidInvitationError('Bridge did not return a valid bearer token.');
        }

        const caps = reply.capabilities as Record<string, unknown> | undefined;
        if (!caps || !isAccessLevel(caps.access)) {
            throw new InvalidInvitationError('Bridge did not confirm granted access level.');
        }
        const grantedAccess = caps.access;
        const canOpenOnComputer = caps.openOnComputer === true;

        const updatedBinding: BridgeBinding = {
            ...binding,
            identityPin: transport.verifiedIdentityPin,
            ...(typeof reply.relayUrl === 'string' && isValidWssUrl(reply.relayUrl, this.#allowLoopbackWs)
                ? { relayUrl: reply.relayUrl }
                : {}),
            ...(isValidLanEndpoint(reply.lanEndpoint) ? { lastLanEndpoint: reply.lanEndpoint } : {}),
        };

        const grantId = randomToken43();
        const pairing: PersistedPairing = {
            grantId,
            binding: updatedBinding,
            bearerToken: token,
            grantedAccess,
            canOpenOnComputer,
        };

        // A rejected write may already have reached the disk. Only release an initial
        // grant if a second read confirms the same installation still has no grant.
        await this.#enqueueStorageOp(async () => {
            const current = await loadDeviceState(this.#storage, this.#storageKey, proto, this.#allowLoopbackWs);
            if (
                !current ||
                current.devicePin !== state.devicePin ||
                current.ownerKey !== state.ownerKey ||
                current.pairing?.grantId !== state.pairing?.grantId
            ) {
                throw new HandshakeFailedError('Pairing changed during approval.');
            }
            try {
                await saveDeviceState(this.#storage, this.#storageKey, { ...current, pairing });
            } catch (error) {
                if (!current.pairing && reply.replacement !== true) {
                    const after = await loadDeviceState(
                        this.#storage,
                        this.#storageKey,
                        proto,
                        this.#allowLoopbackWs,
                    ).catch(() => null);
                    if (
                        after &&
                        after.devicePin === current.devicePin &&
                        after.ownerKey === current.ownerKey &&
                        !after.pairing
                    ) {
                        transport.setBearerToken(token);
                        await transport
                            .requestJson('/v1/disconnect', { uncommitted: true }, { timeoutMs: 2500 })
                            .catch(() => {});
                    }
                }
                throw error;
            }
        });
        grantIdRef.current = grantId;
        transport.setBearerToken(token);
        if (updatedBinding.relayUrl && updatedBinding.relayUrl !== binding.relayUrl) {
            transport.applyRouteHint({ relayUrl: updatedBinding.relayUrl });
        }
        const session = new LiveNearcordSession({
            transport,
            binding: updatedBinding,
            grantedAccess,
            deviceKind: this.#config.deviceKind,
            canOpenOnComputer,
            onDisconnect: () => this.#clearPersistedPairing(proto, grantId),
            onAccessUpdated: (next) => this.#updatePersistedAccess(proto, grantId, next),
        });
        sessionRef.current = session;
        if (reply.replacement === true) {
            try {
                await transport.requestJson(
                    '/v1/session',
                    this.#config.deviceKind ? { deviceKind: this.#config.deviceKind } : {},
                    { timeoutMs: 5000 },
                );
            } catch (error) {
                if (error instanceof PairingRevokedError) {
                    await this.#clearPersistedPairing(proto, grantId);
                    throw error;
                }
                // Retry using the saved grant on the next authenticated request.
            }
        }
        if (session.grantedAccess === null) throw new PairingRevokedError();
        return session;
    }

    async restoreSession(): Promise<NearcordSession | null> {
        if (this.#config.reviewSession) return this.#config.reviewSession;
        const proto = await this.#getProto();
        const state = await this.#enqueueStorageOp(() =>
            loadDeviceState(this.#storage, this.#storageKey, proto, this.#allowLoopbackWs),
        );
        if (!state || !state.pairing) return null;

        const { grantId } = state.pairing;
        const grantIdRef: { current: string | null } = { current: grantId };
        const sessionRef: { current: LiveNearcordSession | null } = { current: null };
        const transport = this.#createTransport(
            proto,
            state.identity,
            state.pairing.binding,
            state.pairing.bearerToken,
            grantIdRef,
            sessionRef,
        );
        const session = new LiveNearcordSession({
            transport,
            binding: state.pairing.binding,
            grantedAccess: state.pairing.grantedAccess,
            deviceKind: this.#config.deviceKind,
            canOpenOnComputer: state.pairing.canOpenOnComputer,
            onDisconnect: () => this.#clearPersistedPairing(proto, grantId),
            onAccessUpdated: (next) => this.#updatePersistedAccess(proto, grantId, next),
        });
        sessionRef.current = session;
        return session;
    }

    async forget(): Promise<void> {
        const proto = await this.#getProto();
        const state = await this.#enqueueStorageOp(async () => {
            const raw = await this.#storage.getItem(this.#storageKey);
            if (raw === null) return null;
            const loaded = parseDeviceState(raw, proto, this.#allowLoopbackWs);
            if (!loaded) {
                await this.#storage.removeItem(this.#storageKey);
                return null;
            }
            return loaded;
        });
        if (!state?.pairing) return;

        const { grantId } = state.pairing;
        const grantIdRef: { current: string | null } = { current: grantId };
        const sessionRef: { current: LiveNearcordSession | null } = { current: null };
        const transport = this.#createTransport(
            proto,
            state.identity,
            state.pairing.binding,
            state.pairing.bearerToken,
            grantIdRef,
            sessionRef,
        );
        try {
            await transport.requestJson('/v1/disconnect', {}, { timeoutMs: 3_000 });
        } catch {
            // Unconditionally remove local binding even when bridge is offline.
        } finally {
            transport.close();
            await this.#clearPersistedPairing(proto, grantId);
        }
    }
}
