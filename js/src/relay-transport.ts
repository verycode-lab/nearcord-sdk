import {
    concatBytes,
    decodeBase64Url,
    encodeBase64Url,
    isValidAppId,
    isValidBundleId,
    isValidLanEndpoint,
    isValidToken43,
    isValidUuid,
    isValidWssUrl,
    sameRelayOrigin,
    utf8Decoder,
    utf8Encoder,
} from './encoding.ts';
import {
    BridgeOfflineError,
    HandshakeFailedError,
    NearcordError,
    PairingRevokedError,
    SessionExpiredError,
    TurnCancelledError,
    errorFromHttp,
    errorFromRelayClose,
} from './errors.ts';
import type { LanAdapter, LanCandidate } from './lan.ts';
import type { DecodedMuxFrame, IdentityKeyPair, NearcordProto } from './proto.ts';
import {
    FLAG_ACK,
    FLAG_DATA,
    FLAG_END_OF_BODY,
    FLAG_EPHEMERAL,
    FLAG_HANDSHAKE,
    FLAG_WANT_STREAM,
    MAX_MUX_BODY_BYTES,
    MSG_REQ_BODY,
    MSG_REQ_CANCEL,
    MSG_REQ_HEAD,
    MSG_RESP_BODY,
    MSG_RESP_HEAD,
    MSG_ROUTE_HINT,
    MSG_PAIRING_REVOKED,
    MSG_STREAM_DELTA,
    MSG_STREAM_END,
    MSG_STREAM_START,
    PqClientSession,
} from './proto.ts';
import type { BridgeBinding } from './storage.ts';
import type { CodexTurnEvent } from './types.ts';

export type ConnectionState =
    | 'connecting'
    | 'connected_lan'
    | 'connected_relay'
    | 'reconnecting'
    | 'bridge_offline'
    | 'disconnected';

export type WebSocketAuthMode = 'auto' | 'first-frame' | 'headers';

export interface WebSocketCloseEventLike {
    readonly code: number;
    readonly reason: string;
}

export interface WebSocketMessageEventLike {
    readonly data: string | ArrayBuffer | Uint8Array | Blob;
}

export interface WebSocketLike {
    binaryType: string;
    readonly readyState: number;
    send(data: string | Uint8Array): void;
    close(code?: number, reason?: string): void;
    addEventListener(type: 'open', listener: () => void): void;
    addEventListener(type: 'message', listener: (ev: WebSocketMessageEventLike) => void): void;
    addEventListener(type: 'close', listener: (ev: WebSocketCloseEventLike) => void): void;
    addEventListener(type: 'error', listener: (ev: unknown) => void): void;
}

export type WebSocketFactory = (url: string, headers?: Readonly<Record<string, string>>) => WebSocketLike;

export interface RouteHint {
    readonly lastLanEndpoint?: string;
    readonly relayUrl?: string;
}

export interface StreamEvent {
    readonly type: 'delta' | 'done' | 'error';
    readonly text?: string;
    readonly reply?: string;
    readonly error?: NearcordError;
}

export interface RelayV2TransportOptions {
    readonly proto: NearcordProto;
    readonly binding: BridgeBinding;
    readonly appId: string;
    readonly deviceIdentity: IdentityKeyPair;
    readonly bearerToken?: string | null;
    readonly appBearerToken?: string;
    /** Origin against which `appBearerToken` is trusted; token is never sent to any other relay origin. */
    readonly trustedRelayUrl?: string;
    readonly bundleId?: string;
    readonly authMode?: WebSocketAuthMode;
    readonly webSocketFactory?: WebSocketFactory;
    readonly lan?: LanAdapter;
    /** Keep code redemption and pairing on one authenticated channel. */
    readonly pairingRoute?: LanCandidate | 'relay';
    readonly allowLoopbackWs?: boolean;
    readonly maxUnackedBytes?: number;
    readonly reconnectWindowMs?: number;
    readonly handshakeTimeoutMs?: number;
    readonly onRevoked?: () => void;
    readonly onRecoveryCheck?: () => void;
    readonly onRouteHint?: (hint: RouteHint) => void;
}

export interface ConnectInfo {
    readonly sasCode: string;
    readonly transcriptHash: Uint8Array;
    readonly sessionHandleId: bigint;
}

export interface RequestOptions {
    readonly timeoutMs?: number;
    readonly maxResponseBytes?: number;
    readonly signal?: AbortSignal;
    readonly expectedSessionHandleId?: bigint;
    readonly method?: 'GET' | 'POST';
}

/** @internal Whether Bridge could have received a complete request or returned an explicit error. */
export interface RequestDelivery {
    state: 'unsent' | 'queued' | 'rejected';
}

interface TrackedRequestOptions extends RequestOptions {
    readonly delivery?: RequestDelivery;
}

interface PendingRequest {
    readonly delivery?: RequestDelivery;
    readonly id: number;
    readonly stream: boolean;
    readonly maxResponseBytes: number;
    readonly authenticated: boolean;
    started: boolean;
    streamStarted: boolean;
    wakeSender?: () => void;
    done: boolean;
    status: number;
    expectingTailFor: 'resp' | 'stream_end' | null;
    chunks: Uint8Array[];
    chunkBytes: number;
    deltaBytes: number;
    eventChunks: Uint8Array[];
    eventChunkBytes: number;
    onDelta?: (text: string) => void;
    onEvent?: (event: CodexTurnEvent) => void;
    extendTimeout?: () => void;
    resolve: (value: Record<string, unknown>) => void;
    reject: (err: Error) => void;
}

interface WindowWaiter {
    readonly neededBytes: number;
    readonly resolve: () => void;
}

interface ResumeSpec {
    readonly sessionId: string;
    readonly resumeToken: string;
    readonly lastSeq: bigint;
}

interface ConnectionAttempt {
    readonly local?: string;
    readonly ws: WebSocketLike;
    readonly resumeSpec: ResumeSpec | null;
    readonly timer: ReturnType<typeof setTimeout>;
    readonly resolve: (info: ConnectInfo) => void;
    readonly reject: (err: Error) => void;
    settled: boolean;
    phase: 'await_ready' | 'await_server_hello' | 'active';
    pendingPq: PqClientSession | null;
    lastRelayError: NearcordError | null;
}

const EMPTY = new Uint8Array(0);
const DEFAULT_WINDOW_BYTES = 1024 * 1024; // 1 MiB strict unacked window (Relay ring is 2 MiB)
const CANCEL_RESERVE_BYTES = 8192;
const MAX_UNACKED_FRAMES = 240;
const MAX_CONCURRENT_REQUESTS = 16;
/** Validate serialized UTF-8 bytes before connecting or allocating a request ID. */
export function encodeRequestBody(path: string, body: Record<string, unknown> | undefined, isGet: boolean): Uint8Array {
    if (isGet) {
        if (body && Object.keys(body).length > 0) throw new TypeError('GET requests cannot include a body.');
        return EMPTY;
    }
    const limit = path.endsWith('/interactions/respond')
        ? 32 * 1024 * 1024
        : path.endsWith('/messages') || path.endsWith('/steer')
          ? 12 * 1024 * 1024
          : path === '/v1/signage'
            ? 10 * 1024 * 1024
            : path.endsWith('/live')
              ? 1024 * 1024
              : 96 * 1024;
    const bytes = utf8Encoder.encode(JSON.stringify(body ?? {}));
    if (bytes.length > limit) throw new RangeError(`Request body exceeds ${limit} bytes.`);
    return bytes;
}
const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_STREAM_DELTA_BYTES = 1024 * 1024;
const MAX_STREAM_EVENT_BYTES = 256 * 1024;
const STREAM_DELTA_TEXT = 0;
const STREAM_EVENT_SINGLE = 1;
const STREAM_EVENT_PART = 2;
const STREAM_EVENT_END = 3;
const WS_OPEN = 1;

const TERMINAL_CLOSE_CODES = new Set<string>([
    'app_unauthorized',
    'origin_not_allowed',
    'quota_exceeded',
    'handshake_failed',
    'rate_limited',
]);

function toUint8Array(data: string | ArrayBuffer | Uint8Array | Blob): Promise<Uint8Array | string> {
    if (typeof data === 'string') return Promise.resolve(data);
    if (data instanceof Uint8Array) return Promise.resolve(data);
    if (data instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(data));
    return data.arrayBuffer().then((buf) => new Uint8Array(buf));
}

function defaultWsFactory(url: string): WebSocketLike {
    if (typeof globalThis.WebSocket === 'undefined') {
        throw new NearcordError('No global WebSocket implementation available. Provide webSocketFactory.', {
            code: 'websocket_unavailable',
        });
    }
    return new globalThis.WebSocket(url) as unknown as WebSocketLike;
}

function buildReqHeadBody(path: string, headers: Readonly<Record<string, string>>, firstChunk: Uint8Array): Uint8Array {
    const pathBytes = utf8Encoder.encode(path);
    const hdrBytes = utf8Encoder.encode(JSON.stringify(headers));
    const out = new Uint8Array(4 + pathBytes.length + hdrBytes.length + firstChunk.length);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    view.setUint16(0, pathBytes.length, false);
    out.set(pathBytes, 2);
    view.setUint16(2 + pathBytes.length, hdrBytes.length, false);
    out.set(hdrBytes, 4 + pathBytes.length);
    out.set(firstChunk, 4 + pathBytes.length + hdrBytes.length);
    return out;
}

function parseSessionReady(obj: Record<string, unknown>): {
    sessionId: string;
    resumeToken: string;
    resumed: boolean;
    lastClientSeq: bigint;
    lastBridgeSeq: bigint;
} {
    const {
        sessionId: sid,
        resumeToken: rtok,
        resumed,
        lastClientSeq: lastClientSeqRaw,
        lastBridgeSeq: lastBridgeSeqRaw,
    } = obj;
    if (
        !isValidUuid(sid) ||
        !isValidToken43(rtok) ||
        typeof resumed !== 'boolean' ||
        typeof lastClientSeqRaw !== 'number' ||
        !Number.isSafeInteger(lastClientSeqRaw) ||
        lastClientSeqRaw < 0 ||
        typeof lastBridgeSeqRaw !== 'number' ||
        !Number.isSafeInteger(lastBridgeSeqRaw) ||
        lastBridgeSeqRaw < 0
    ) {
        throw new HandshakeFailedError('Malformed session_ready payload.');
    }
    return {
        sessionId: sid,
        resumeToken: rtok,
        resumed,
        lastClientSeq: BigInt(lastClientSeqRaw),
        lastBridgeSeq: BigInt(lastBridgeSeqRaw),
    };
}

/**
 * Post-Quantum E2E (`X25519 + ML-KEM-768 + ChaCha20-Poly1305`) WebSocket transport
 * implementing `docs/relay-v2-wire-spec.md` §4–§8 with ACK flow control and seamless resume.
 */
export class RelayV2Transport {
    readonly #proto: NearcordProto;
    readonly #binding: BridgeBinding;
    readonly #appId: string;
    readonly #deviceSecret: Uint8Array;
    readonly #devicePublic: Uint8Array;
    readonly #deviceMauHash: string;
    #identityPin: string | undefined;
    readonly #expectedBridgePub: Uint8Array;
    #relayUrl: string;
    readonly #lan: LanAdapter | undefined;
    readonly #discovery = new AbortController();
    #lanEndpoint: string | null;
    #pairingRoute: LanCandidate | 'relay' | undefined;
    #direct = false;
    #acquiring = 0;
    #nextLanProbe = 0;
    readonly #appBearerToken: string | undefined;
    readonly #trustedRelayUrl: string | undefined;
    readonly #bundleId: string | undefined;
    readonly #authMode: 'first-frame' | 'headers';
    readonly #wsFactory: WebSocketFactory;
    readonly #allowLoopbackWs: boolean;
    readonly #windowBytes: number;
    readonly #reconnectWindowMs: number;
    readonly #handshakeTimeoutMs: number;
    readonly #onRevoked: (() => void) | undefined;
    readonly #onRecoveryCheck: (() => void) | undefined;
    readonly #onRouteHint: ((hint: RouteHint) => void) | undefined;

    #bearerToken: string | null;
    #state: ConnectionState = 'disconnected';
    readonly #stateListeners = new Set<(state: ConnectionState) => void>();

    #ws: WebSocketLike | null = null;
    #pq: PqClientSession | null = null;
    #sessionId: string | null = null;
    #resumeToken: string | null = null;
    #bridgeOnline = false;
    #ready = false;
    #closed = false;
    #revoked = false;
    #revokedNotified = false;

    #nextRequestId = 1;
    readonly #requests = new Map<number, PendingRequest>();

    #sentSeq = 0n;
    #receivedSeq = 0n;
    #lastAckSent = 0n;
    #unackedRecvCount = 0;
    #unackedRecvBytes = 0;
    #ackTimer: ReturnType<typeof setTimeout> | null = null;

    readonly #replay = new Map<bigint, Uint8Array>();
    #replayBytes = 0;
    readonly #windowWaiters = new Set<WindowWaiter>();
    readonly #bridgeWaiters: Array<{
        readonly resolve: (info: ConnectInfo) => void;
        readonly reject: (err: Error) => void;
    }> = [];

    #connectPromise: Promise<ConnectInfo> | null = null;
    #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    #reconnectStartedAt: number | null = null;
    #reconnectBackoffMs = 150;
    #offlineBackoffMs = 2000;
    #closingSocket = false;

    constructor(options: RelayV2TransportOptions) {
        const allowLoopback = options.allowLoopbackWs ?? false;
        if (!options.binding.relayUrl || !isValidWssUrl(options.binding.relayUrl, allowLoopback)) {
            throw new TypeError('BridgeBinding must contain a valid wss:// relayUrl.');
        }
        if (!isValidAppId(options.appId)) {
            throw new TypeError('Invalid appId.');
        }
        if (options.bundleId !== undefined && !isValidBundleId(options.bundleId)) {
            throw new TypeError('Invalid bundleId.');
        }
        if (options.bearerToken !== undefined && options.bearerToken !== null && !isValidToken43(options.bearerToken)) {
            throw new TypeError('Invalid bearerToken.');
        }

        this.#proto = options.proto;
        this.#binding = options.binding;
        this.#identityPin = options.binding.identityPin;
        this.#appId = options.appId;
        this.#deviceSecret = options.deviceIdentity.secretKey.slice();
        this.#devicePublic = options.deviceIdentity.publicKey.slice();
        this.#deviceMauHash = options.proto.deviceMauHash(options.appId, this.#devicePublic);
        this.#expectedBridgePub = decodeBase64Url(options.binding.bridgePublicKey);
        this.#relayUrl = options.binding.relayUrl;
        this.#lan = options.lan;
        this.#lanEndpoint = options.binding.lastLanEndpoint;
        this.#pairingRoute = options.pairingRoute;
        this.#bearerToken = options.bearerToken ?? null;
        this.#appBearerToken = options.appBearerToken;
        this.#trustedRelayUrl = options.trustedRelayUrl;
        this.#bundleId = options.bundleId;
        this.#allowLoopbackWs = allowLoopback;
        this.#wsFactory = options.webSocketFactory ?? defaultWsFactory;
        this.#authMode = options.authMode === 'headers' ? 'headers' : 'first-frame';
        this.#windowBytes = Math.max(
            128 * 1024,
            Math.min(options.maxUnackedBytes ?? DEFAULT_WINDOW_BYTES, DEFAULT_WINDOW_BYTES),
        );
        this.#reconnectWindowMs = options.reconnectWindowMs ?? 55_000;
        this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? 12_000;
        this.#onRevoked = options.onRevoked;
        this.#onRecoveryCheck = options.onRecoveryCheck;
        this.#onRouteHint = options.onRouteHint;
    }

    get connectionState(): ConnectionState {
        return this.#state;
    }

    get unackedBytes(): number {
        return this.#replayBytes;
    }

    get verifiedIdentityPin(): string {
        if (!this.#identityPin || !this.#pq?.established) throw new HandshakeFailedError();
        return this.#identityPin;
    }

    get currentSessionId(): string | null {
        return this.#sessionId;
    }

    setBearerToken(token: string): void {
        if (!this.#identityPin) throw new HandshakeFailedError('Missing stored hybrid identity.');
        if (!isValidToken43(token)) throw new TypeError('Invalid bearer token.');
        this.#assertOpen();
        this.#bearerToken = token;
        this.#pairingRoute = undefined;
    }

    applyRouteHint(raw: { readonly lastLanEndpoint?: unknown; readonly relayUrl?: unknown }): void {
        const hint: RouteHint = {
            ...(isValidLanEndpoint(raw.lastLanEndpoint) ? { lastLanEndpoint: raw.lastLanEndpoint } : {}),
            ...(isValidWssUrl(raw.relayUrl, this.#allowLoopbackWs) ? { relayUrl: raw.relayUrl } : {}),
        };
        if (hint.lastLanEndpoint === undefined && hint.relayUrl === undefined) return;
        if (hint.lastLanEndpoint !== undefined) this.#lanEndpoint = hint.lastLanEndpoint;
        if (hint.relayUrl !== undefined) {
            this.#relayUrl = hint.relayUrl;
        }
        this.#onRouteHint?.(hint);
    }

    onConnectionState(listener: (state: ConnectionState) => void): () => void {
        this.#stateListeners.add(listener);
        try {
            listener(this.#state);
        } catch {
            // Never allow listener errors to break transport state machine.
        }
        return () => {
            this.#stateListeners.delete(listener);
        };
    }

    #publishState(next: ConnectionState): void {
        if (this.#state === 'disconnected' && this.#closed) return;
        if (this.#state === next) return;
        this.#state = next;
        const snapshot = Array.from(this.#stateListeners);
        for (const listener of snapshot) {
            try {
                listener(next);
            } catch {
                // Ignore listener errors.
            }
        }
    }

    #assertOpen(): void {
        if (this.#revoked) throw new PairingRevokedError();
        if (this.#closed) throw new NearcordError('Transport is closed.', { code: 'transport_closed' });
    }

    #authorizedAppBearer(): string | undefined {
        if (this.#appBearerToken === undefined || this.#trustedRelayUrl === undefined) {
            return undefined;
        }
        return sameRelayOrigin(this.#relayUrl, this.#trustedRelayUrl) ? this.#appBearerToken : undefined;
    }

    #resolveBridgeWaiters(info: ConnectInfo): void {
        const list = this.#bridgeWaiters.splice(0, this.#bridgeWaiters.length);
        for (const w of list) w.resolve(info);
    }

    #rejectBridgeWaiters(err: Error): void {
        const list = this.#bridgeWaiters.splice(0, this.#bridgeWaiters.length);
        for (const w of list) w.reject(err);
    }

    #waitForBridgeReconnect(signal?: AbortSignal): Promise<ConnectInfo> {
        return new Promise<ConnectInfo>((resolve, reject) => {
            const timer = setTimeout(() => {
                cleanup();
                reject(new BridgeOfflineError('Desktop bridge remained offline.'));
            }, this.#handshakeTimeoutMs);
            const onAbort = () => {
                cleanup();
                reject(new TurnCancelledError());
            };
            const waiter = {
                resolve: (info: ConnectInfo) => {
                    cleanup();
                    resolve(info);
                },
                reject: (err: Error) => {
                    cleanup();
                    reject(err);
                },
            };
            const cleanup = () => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                const idx = this.#bridgeWaiters.indexOf(waiter);
                if (idx >= 0) this.#bridgeWaiters.splice(idx, 1);
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            this.#bridgeWaiters.push(waiter);
        });
    }

    async connect(signal?: AbortSignal): Promise<ConnectInfo> {
        this.#assertOpen();
        if (signal?.aborted) throw new TurnCancelledError();
        if (this.#ready && this.#pq?.established && this.#bridgeOnline) {
            return {
                sasCode: this.#pq.sasCode,
                transcriptHash: this.#pq.transcriptHash,
                sessionHandleId: this.#pq.sessionHandleId,
            };
        }
        // If the relay WebSocket is still open while the bridge is temporarily offline,
        // wait on the existing socket for `bridge_reconnected` instead of opening a duplicate socket.
        if (
            this.#ready &&
            this.#pq?.established &&
            !this.#bridgeOnline &&
            this.#ws &&
            this.#ws.readyState === WS_OPEN
        ) {
            return this.#waitForBridgeReconnect(signal);
        }
        if (!this.#connectPromise) {
            this.#connectPromise = this.#openConnection(false).finally(() => {
                this.#connectPromise = null;
            });
        }
        if (!signal) return this.#connectPromise;

        return new Promise<ConnectInfo>((resolve, reject) => {
            const onAbort = () => reject(new TurnCancelledError());
            signal.addEventListener('abort', onAbort, { once: true });
            this.#connectPromise!.then(
                (info) => {
                    signal.removeEventListener('abort', onAbort);
                    resolve(info);
                },
                (err) => {
                    signal.removeEventListener('abort', onAbort);
                    reject(err);
                },
            );
        });
    }

    /**
     * Forces dropping the underlying WebSocket so the reconnect/resume path can be triggered
     * explicitly on network transitions or in tests.
     */
    simulateNetworkDrop(): void {
        if (this.#ws && !this.#closed) {
            this.#ws.close(4000, 'network_drop');
        }
    }

    #buildUpgradeHeaders(appBearer: string | undefined, resumeSpec: ResumeSpec | null): Record<string, string> {
        const headers: Record<string, string> = {
            'X-Nearcord-App': this.#appId,
            'X-Nearcord-Target': this.#binding.bridgeId,
            'X-Nearcord-Device': this.#deviceMauHash,
        };
        if (this.#bundleId !== undefined) headers['X-Nearcord-Bundle'] = this.#bundleId;
        if (appBearer !== undefined) headers['Authorization'] = `Bearer ${appBearer}`;
        if (resumeSpec) {
            headers['X-Nearcord-Session'] = resumeSpec.sessionId;
            headers['X-Nearcord-Resume-Token'] = resumeSpec.resumeToken;
            headers['X-Nearcord-Last-Seq'] = resumeSpec.lastSeq.toString();
        }
        return headers;
    }

    #finishAttemptSuccess(attempt: ConnectionAttempt, info: ConnectInfo): void {
        if (attempt.settled) return;
        attempt.settled = true;
        clearTimeout(attempt.timer);
        this.#reconnectStartedAt = null;
        this.#reconnectBackoffMs = 150;
        this.#offlineBackoffMs = 2000;
        attempt.resolve(info);
    }

    #finishAttemptError(attempt: ConnectionAttempt, err: NearcordError): void {
        if (attempt.settled) return;
        attempt.settled = true;
        clearTimeout(attempt.timer);
        if (attempt.pendingPq && attempt.pendingPq !== this.#pq) {
            attempt.pendingPq.close();
        }
        attempt.pendingPq = null;
        attempt.reject(err);
    }

    #sendFirstFrameAuth(attempt: ConnectionAttempt, appBearer: string | undefined): void {
        const authFrame: Record<string, unknown> = {
            type: 'client_auth',
            app: this.#appId,
            target: this.#binding.bridgeId,
            device: this.#deviceMauHash,
        };
        if (this.#bundleId !== undefined) authFrame.bundle = this.#bundleId;
        if (appBearer !== undefined) authFrame.bearer = appBearer;
        if (attempt.resumeSpec) {
            authFrame.session = attempt.resumeSpec.sessionId;
            authFrame.resumeToken = attempt.resumeSpec.resumeToken;
            authFrame.lastSeq = Number(attempt.resumeSpec.lastSeq);
        }
        try {
            attempt.ws.send(JSON.stringify(authFrame));
        } catch {
            this.#finishAttemptError(attempt, new BridgeOfflineError('Failed to send client_auth frame.'));
            attempt.ws.close();
        }
    }

    #handleSessionReady(attempt: ConnectionAttempt, obj: Record<string, unknown>): void {
        if (obj.type !== 'session_ready') {
            throw new HandshakeFailedError('Expected session_ready frame from relay.');
        }
        const ready = parseSessionReady(obj);
        if (attempt.resumeSpec) {
            this.#completeResumedSession(attempt, ready);
            return;
        }
        if (ready.resumed || ready.lastClientSeq !== 0n || ready.lastBridgeSeq !== 0n) {
            throw new HandshakeFailedError('Unexpected resumed session on fresh connect.');
        }
        this.#sessionId = ready.sessionId;
        this.#resumeToken = ready.resumeToken;
        attempt.pendingPq = new PqClientSession(this.#proto, this.#deviceSecret);
        attempt.phase = 'await_server_hello';
        attempt.ws.send(this.#proto.encodeClientFrame(FLAG_HANDSHAKE, 0n, attempt.pendingPq.clientHello));
    }

    #completeResumedSession(attempt: ConnectionAttempt, ready: ReturnType<typeof parseSessionReady>): void {
        const { resumeSpec } = attempt;
        if (
            !resumeSpec ||
            !ready.resumed ||
            ready.sessionId !== resumeSpec.sessionId ||
            ready.resumeToken !== resumeSpec.resumeToken ||
            ready.lastClientSeq > this.#sentSeq ||
            ready.lastBridgeSeq < this.#receivedSeq
        ) {
            throw new SessionExpiredError('Relay resume cursor mismatch.');
        }
        // Verify we still hold any unaccepted frames needed to fill the gap.
        if (ready.lastClientSeq < this.#sentSeq && !this.#replay.has(ready.lastClientSeq + 1n)) {
            throw new SessionExpiredError('Client replay buffer evicted required frames.');
        }
        attempt.phase = 'active';
        this.#ready = true;
        this.#bridgeOnline = true;
        this.#publishState('connected_relay');
        // Re-send any frames after Relay's lastClientSeq, WITHOUT evicting <= lastClientSeq
        // from #replay: only Bridge FLAG_ACK proves Bridge drained them and frees <= 1 MiB credit.
        for (const [seq, wire] of this.#replay) {
            if (seq > ready.lastClientSeq) attempt.ws.send(wire);
        }
        if (this.#receivedSeq > 0n) this.#sendAck(true);
        this.#drainWindowWaiters();
        const resumedInfo: ConnectInfo = {
            sasCode: this.#pq!.sasCode,
            transcriptHash: this.#pq!.transcriptHash,
            sessionHandleId: this.#pq!.sessionHandleId,
        };
        this.#resolveBridgeWaiters(resumedInfo);
        this.#finishAttemptSuccess(attempt, resumedInfo);
    }

    #handleActiveControl(obj: Record<string, unknown>): void {
        if (obj.type === 'bridge_disconnected') {
            this.#bridgeOnline = false;
            this.#publishState('reconnecting');
            return;
        }
        if (obj.type === 'bridge_reconnected') {
            this.#bridgeOnline = true;
            this.#publishState(this.#direct ? 'connected_lan' : 'connected_relay');
            this.#sendAck(true);
            this.#drainWindowWaiters();
            if (this.#pq?.established) {
                this.#resolveBridgeWaiters({
                    sasCode: this.#pq.sasCode,
                    transcriptHash: this.#pq.transcriptHash,
                    sessionHandleId: this.#pq.sessionHandleId,
                });
            }
        }
    }

    #handleControlFrame(attempt: ConnectionAttempt, text: string): void {
        const obj = this.#parseControlJson(text);
        if (obj.type === 'error') {
            attempt.lastRelayError = errorFromRelayClose(
                typeof obj.code === 'string' ? obj.code : undefined,
                undefined,
                typeof obj.message === 'string' ? obj.message : undefined,
            );
            try {
                attempt.ws.close();
            } catch {
                if (!attempt.settled) this.#finishAttemptError(attempt, attempt.lastRelayError);
            }
            return;
        }
        if (attempt.phase === 'await_ready') {
            this.#handleSessionReady(attempt, obj);
            return;
        }
        if (attempt.phase === 'active') {
            this.#handleActiveControl(obj);
        }
    }

    async #handleServerHello(
        attempt: ConnectionAttempt,
        flags: number,
        seq: bigint,
        payload: Uint8Array,
    ): Promise<void> {
        if (!attempt.pendingPq || flags !== FLAG_HANDSHAKE || seq !== 0n) {
            throw new HandshakeFailedError('Expected ServerHello handshake frame.');
        }
        const clientFinish = attempt.pendingPq.finish(payload, this.#expectedBridgePub);
        const pin = encodeBase64Url(this.#proto.peerIdentityPin(attempt.pendingPq.sessionHandleId));
        if (this.#identityPin !== undefined && this.#identityPin !== pin) {
            throw new HandshakeFailedError('Bridge hybrid identity has changed.');
        }
        if (this.#identityPin === undefined && this.#bearerToken !== null) {
            throw new HandshakeFailedError('Missing stored hybrid identity.');
        }
        this.#identityPin = pin;
        attempt.ws.send(this.#proto.encodeClientFrame(FLAG_HANDSHAKE, 0n, clientFinish));
        this.#pq?.close();
        this.#pq = attempt.pendingPq;
        attempt.pendingPq = null;
        attempt.phase = 'active';
        this.#ready = true;
        this.#bridgeOnline = true;
        this.#direct = attempt.local !== undefined;
        if (attempt.local) this.applyRouteHint({ lastLanEndpoint: attempt.local });
        this.#publishState(this.#direct ? 'connected_lan' : 'connected_relay');
        this.#drainWindowWaiters();
        const connectedInfo: ConnectInfo = {
            sasCode: this.#pq.sasCode,
            transcriptHash: this.#pq.transcriptHash,
            sessionHandleId: this.#pq.sessionHandleId,
        };
        this.#resolveBridgeWaiters(connectedInfo);
        this.#finishAttemptSuccess(attempt, connectedInfo);
    }

    #handleIncomingMessage(attempt: ConnectionAttempt, payload: Uint8Array | string): void | Promise<void> {
        if (this.#closed || this.#ws !== attempt.ws) return;
        if (typeof payload === 'string') {
            this.#handleControlFrame(attempt, payload);
            return;
        }
        const frame = this.#proto.decodeClientFrame(payload);
        if (attempt.phase === 'await_server_hello') {
            return this.#handleServerHello(attempt, frame.flags, frame.seq, frame.payload);
        }
        if (attempt.phase === 'active') {
            this.#handleActiveBinaryFrame(frame.flags, frame.seq, frame.payload);
        }
    }

    #mapCloseError(attempt: ConnectionAttempt, ev: WebSocketCloseEventLike): NearcordError {
        if (attempt.lastRelayError) return attempt.lastRelayError;
        if (ev.code === 1000) return new BridgeOfflineError('Relay closed connection.');
        if (ev.code >= 4400) return errorFromRelayClose(ev.reason || undefined, ev.code);
        return new BridgeOfflineError(`WebSocket closed (${ev.code}).`, ev.code);
    }

    #handleNonActiveSocketClose(attempt: ConnectionAttempt): boolean {
        // Ignore stale close events from an already-replaced socket so they cannot reset an active socket.
        if (this.#ws !== attempt.ws) {
            if (!attempt.settled) {
                this.#finishAttemptError(
                    attempt,
                    attempt.lastRelayError ?? new BridgeOfflineError('Replaced relay socket closed.'),
                );
            }
            return true;
        }
        this.#ws = null;
        this.#ready = false;
        this.#bridgeOnline = false;

        if (this.#closed || this.#closingSocket) {
            if (!attempt.settled) {
                const fallback = this.#revoked
                    ? new PairingRevokedError()
                    : new NearcordError('Transport closed.', { code: 'transport_closed' });
                this.#finishAttemptError(attempt, attempt.lastRelayError ?? fallback);
            }
            return true;
        }
        return false;
    }

    #mayRediscoverLan(): boolean {
        return !!this.#lan && !!this.#bearerToken && this.#requests.size === 0 && this.#replay.size === 0;
    }

    #handleSocketClose(attempt: ConnectionAttempt, ev: WebSocketCloseEventLike): void {
        if (this.#handleNonActiveSocketClose(attempt)) return;

        const closeErr = this.#mapCloseError(attempt, ev);
        if (attempt.local) {
            // Bridge does not retain local sessions. Never replay a possibly
            // committed local operation or reuse its resume token on Relay.
            this.#resetPqSession();
            if (attempt.phase !== 'active') {
                this.#finishAttemptError(attempt, closeErr);
                return;
            }
            this.#failAllRequests(closeErr);
            this.#publishState('bridge_offline');
            this.#scheduleGrantCheck();
            return;
        }
        if (this.#mayRediscoverLan() && closeErr instanceof BridgeOfflineError) {
            // An idle relay has no work to resume. Rediscover before dialing WAN.
            this.#resetPqSession();
        }
        if (TERMINAL_CLOSE_CODES.has(closeErr.code)) {
            this.#resetPqSession();
            this.#failAllRequests(closeErr);
            this.#publishState('bridge_offline');
            if (!attempt.settled) this.#finishAttemptError(attempt, closeErr);
            return;
        }
        if (closeErr instanceof SessionExpiredError) {
            this.#handleSessionExpiredClose(attempt, closeErr);
            return;
        }
        // Transient network / bridge drop while an established session exists -> resume!
        if (this.#sessionId !== null && this.#pq?.established && closeErr instanceof BridgeOfflineError) {
            if (!attempt.settled) this.#finishAttemptError(attempt, closeErr);
            this.#scheduleReconnect(true);
            return;
        }
        this.#resetPqSession();
        this.#failAllRequests(closeErr);
        if (this.#reconnectStartedAt === null || !(closeErr instanceof BridgeOfflineError)) {
            this.#publishState('bridge_offline');
            if (closeErr instanceof BridgeOfflineError) this.#scheduleGrantCheck();
        }
        if (!attempt.settled) this.#finishAttemptError(attempt, closeErr);
    }

    #handleSessionExpiredClose(attempt: ConnectionAttempt, closeErr: SessionExpiredError): void {
        // Session expired (4410): fail any in-flight mutations (never replay mutations onto a fresh session!),
        // clear old session state, and transparently allow a fresh PQ session.
        this.#resetPqSession();
        this.#failAllRequests(closeErr);
        if (!attempt.settled) {
            if (attempt.resumeSpec) {
                attempt.settled = true;
                clearTimeout(attempt.timer);
                this.#openConnection(false).then(attempt.resolve, attempt.reject);
                return;
            }
            this.#finishAttemptError(attempt, closeErr);
            return;
        }
        this.#scheduleReconnect(false);
    }

    // A LAN hint can change with DHCP. Keep the healthy WAN connection until
    // we have a candidate and the old socket has no work or replay outstanding.
    async #preferNearby(lan: LanAdapter, signal?: AbortSignal): Promise<void> {
        const previous = this.#ws;
        this.#nextLanProbe = Date.now() + 30_000;
        for await (const candidate of this.#nearbyRoutes(lan, signal)) {
            if (
                previous !== this.#ws ||
                !this.#ready ||
                !this.#bridgeOnline ||
                this.#connectPromise ||
                this.#acquiring !== 1 ||
                !this.#mayRediscoverLan() ||
                signal?.aborted
            )
                return;
            this.#ready = false;
            this.#bridgeOnline = false;
            this.#resetPqSession();
            this.#connectPromise = this.#openConnection(false, candidate).finally(() => {
                this.#connectPromise = null;
            });
            // A cancelled caller may leave a shared connection attempt running.
            this.#connectPromise.catch(() => {});
            return;
        }
    }

    async #openConnection(isResumeAttempt: boolean, preferred?: LanCandidate): Promise<ConnectInfo> {
        this.#assertOpen();
        this.#clearReconnectTimer();
        this.#publishState(isResumeAttempt ? 'reconnecting' : 'connecting');

        if (!this.#sessionId && this.#pairingRoute && this.#pairingRoute !== 'relay')
            return this.#dial(this.#pairingRoute);
        if (!this.#sessionId && this.#lan && !this.#pairingRoute) {
            const local = await this.#connectNearby(this.#lan, preferred);
            if (local) return local;
            this.#assertOpen();
            this.#clearReconnectTimer();
        }
        return this.#dial();
    }

    async *#nearbyRoutes(lan: LanAdapter, caller?: AbortSignal): AsyncGenerator<LanCandidate> {
        const signal = AbortSignal.any([
            this.#discovery.signal,
            AbortSignal.timeout(3500),
            ...(caller ? [caller] : []),
        ]);
        if (signal.aborted) return;
        const search = {
            signal,
            bridgeId: this.#binding.bridgeId,
            timeoutMs: 400,
            ...(this.#lanEndpoint ? { endpoint: this.#lanEndpoint } : {}),
        };
        try {
            let attempts = 0;
            for await (const route of lan.candidates(search)) {
                if (signal.aborted || ++attempts > 5) break;
                if (this.#matches(route)) yield route;
            }
        } catch {
            /* Missing multicast permissions never disable the authenticated Relay route. */
        }
    }

    async #connectNearby(lan: LanAdapter, preferred?: LanCandidate): Promise<ConnectInfo | undefined> {
        for await (const route of preferred ? [preferred] : this.#nearbyRoutes(lan)) {
            try {
                return await this.#dial(route);
            } catch {
                if (this.#closed) break;
                const old = this.#ws;
                this.#ws = null;
                try {
                    old?.close();
                } catch {
                    /* Already closed */
                }
                this.#resetPqSession();
            }
        }
        return undefined;
    }

    #matches(route: LanCandidate) {
        return (
            isValidLanEndpoint(route.endpoint) &&
            route.bridgeId === this.#binding.bridgeId &&
            route.bridgePublicKey === this.#binding.bridgePublicKey
        );
    }

    async #dial(local?: LanCandidate): Promise<ConnectInfo> {
        this.#assertOpen();
        if (local && (!this.#matches(local) || this.#sessionId)) throw new HandshakeFailedError();
        const resumeSpec: ResumeSpec | null =
            this.#sessionId !== null && this.#resumeToken !== null && this.#pq?.established
                ? { sessionId: this.#sessionId, resumeToken: this.#resumeToken, lastSeq: this.#receivedSeq }
                : null;

        if (!local) this.#nextLanProbe = Date.now() + 30_000;
        const appBearer = local ? undefined : this.#authorizedAppBearer();
        const upgradeHeaders = this.#buildUpgradeHeaders(appBearer, local ? null : resumeSpec);

        const previousWs = this.#ws;
        this.#ws = null;
        if (previousWs) {
            try {
                previousWs.close(1000, 'replaced');
            } catch {
                // Ignore stale close error.
            }
        }

        const ws = local
            ? local.open(upgradeHeaders)
            : this.#wsFactory(this.#relayUrl, this.#authMode === 'headers' ? upgradeHeaders : undefined);
        ws.binaryType = 'arraybuffer';
        this.#ws = ws;
        this.#ready = false;

        return new Promise<ConnectInfo>((resolve, reject) => {
            const timer = setTimeout(
                () => {
                    if (!attempt.settled) {
                        this.#finishAttemptError(
                            attempt,
                            new BridgeOfflineError('Timed out connecting to Nearcord relay.'),
                        );
                        try {
                            ws.close(4000, 'handshake_timeout');
                        } catch {
                            // Ignore close error.
                        }
                    }
                },
                local ? Math.min(2000, this.#handshakeTimeoutMs) : this.#handshakeTimeoutMs,
            );

            const attempt: ConnectionAttempt = {
                ws,
                ...(local ? { local: local.endpoint } : {}),
                resumeSpec,
                timer,
                resolve,
                reject,
                settled: false,
                phase: 'await_ready',
                pendingPq: null,
                lastRelayError: null,
            };

            ws.addEventListener('open', () => {
                if (this.#closed || this.#ws !== ws) {
                    ws.close(1000, 'closed');
                    return;
                }
                if (!local && this.#authMode === 'first-frame') {
                    this.#sendFirstFrameAuth(attempt, appBearer);
                }
            });

            ws.addEventListener('error', () => {
                // Close event always follows; avoid swallowing the real close code.
            });

            ws.addEventListener('message', (ev) => {
                void toUint8Array(ev.data)
                    .then((payload) => this.#handleIncomingMessage(attempt, payload))
                    .catch((err: unknown) => {
                        if (this.#closed || this.#ws !== attempt.ws) return;
                        const mapped =
                            err instanceof NearcordError
                                ? err
                                : new HandshakeFailedError('Invalid protocol frame from relay.', err);
                        attempt.lastRelayError = mapped;
                        if (!attempt.settled) {
                            this.#finishAttemptError(attempt, mapped);
                        } else {
                            this.#failAllRequests(mapped);
                        }
                        try {
                            ws.close(1002, 'protocol_error');
                        } catch {
                            // Ignore.
                        }
                    });
            });

            ws.addEventListener('close', (ev) => this.#handleSocketClose(attempt, ev));
        });
    }

    // Once the short replay window is gone, only a grant check may start a fresh session.
    #scheduleGrantCheck(): void {
        if (this.#closed || !this.#bearerToken || !this.#onRecoveryCheck || this.#reconnectTimer !== null) return;
        this.#reconnectTimer = setTimeout(() => {
            this.#reconnectTimer = null;
            if (!this.#closed && this.#state === 'bridge_offline') this.#onRecoveryCheck?.();
        }, this.#offlineBackoffMs);
        // Keep Node processes free to exit. Browsers return a numeric timer ID.
        const timer: unknown = this.#reconnectTimer;
        if (typeof timer === 'object' && timer && 'unref' in timer && typeof timer.unref === 'function') timer.unref();
        this.#offlineBackoffMs = Math.min(60_000, this.#offlineBackoffMs * 2);
    }

    #scheduleReconnect(isResume: boolean): void {
        if (this.#closed || this.#revoked || this.#reconnectTimer !== null) return;
        const now = Date.now();
        if (this.#reconnectStartedAt === null) {
            this.#reconnectStartedAt = now;
            this.#reconnectBackoffMs = 150;
        }
        if (now - this.#reconnectStartedAt >= this.#reconnectWindowMs) {
            this.#reconnectStartedAt = null;
            const err = new BridgeOfflineError('Desktop bridge remained unreachable during reconnect window.');
            this.#resetPqSession();
            this.#failAllRequests(err);
            this.#publishState('bridge_offline');
            this.#scheduleGrantCheck();
            return;
        }

        this.#publishState('reconnecting');
        const delay = this.#reconnectBackoffMs;
        this.#reconnectBackoffMs = Math.min(2000, this.#reconnectBackoffMs * 2);

        this.#reconnectTimer = setTimeout(() => {
            this.#reconnectTimer = null;
            if (this.#closed || this.#revoked) return;
            if (!this.#connectPromise) {
                this.#connectPromise = this.#openConnection(isResume)
                    .catch((err: unknown) => {
                        if (!this.#closed && !this.#revoked && err instanceof BridgeOfflineError) {
                            this.#scheduleReconnect(this.#sessionId !== null);
                        }
                        throw err instanceof Error ? err : new BridgeOfflineError('Reconnect attempt failed.');
                    })
                    .finally(() => {
                        this.#connectPromise = null;
                    });
                // Prevent unhandled rejection when reconnecting in background.
                this.#connectPromise.catch(() => {});
            }
        }, delay);
    }

    #clearReconnectTimer(): void {
        if (this.#reconnectTimer !== null) {
            clearTimeout(this.#reconnectTimer);
            this.#reconnectTimer = null;
        }
    }

    #parseControlJson(text: string): Record<string, unknown> {
        if (text.length > 8192) throw new HandshakeFailedError('Oversized relay control frame.');
        const parsed = JSON.parse(text) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new HandshakeFailedError('Invalid relay JSON control frame.');
        }
        return parsed as Record<string, unknown>;
    }

    #handleActiveBinaryFrame(flags: number, seq: bigint, payload: Uint8Array): void {
        const pq = this.#pq;
        if (!pq || !pq.established) throw new HandshakeFailedError('Inactive PQ session.');

        if (flags === FLAG_ACK) {
            if (payload.length !== 0 || seq < 0n || seq > this.#sentSeq) {
                throw new HandshakeFailedError('Invalid ACK frame.');
            }
            for (const [k, wire] of this.#replay) {
                if (k <= seq) {
                    this.#replayBytes -= wire.length;
                    this.#replay.delete(k);
                }
            }
            this.#drainWindowWaiters();
            return;
        }

        if (flags === FLAG_EPHEMERAL) {
            pq.open(flags, seq, payload);
            return;
        }

        if (flags !== FLAG_DATA) {
            throw new HandshakeFailedError(`Unexpected frame flags: ${flags}`);
        }

        const plain = pq.open(flags, seq, payload);
        if (plain === null) {
            // Duplicate replayed frame after reconnect: acknowledge cleanly without double-delivering.
            this.#sendAck(true);
            return;
        }

        if (seq !== this.#receivedSeq + 1n) {
            throw new HandshakeFailedError(`Out-of-order DATA frame: got ${seq}, expected ${this.#receivedSeq + 1n}`);
        }
        this.#receivedSeq = seq;
        this.#unackedRecvCount++;
        this.#unackedRecvBytes += plain.length;

        const mux = this.#proto.decodeMuxFrame(plain);
        this.#handleMuxFrame(mux);
        if (this.#closed) return;

        if (this.#unackedRecvCount >= 8 || this.#unackedRecvBytes >= 256 * 1024) {
            this.#sendAck(false);
        } else if (this.#ackTimer === null) {
            this.#ackTimer = setTimeout(() => {
                this.#ackTimer = null;
                this.#sendAck(false);
            }, 15);
        }
    }

    #sendAck(force: boolean): void {
        if (this.#ackTimer !== null) {
            clearTimeout(this.#ackTimer);
            this.#ackTimer = null;
        }
        if (this.#closed || !this.#ws || this.#ws.readyState !== WS_OPEN) return;
        if (this.#receivedSeq === 0n) return;
        if (!force && this.#receivedSeq <= this.#lastAckSent) return;
        try {
            this.#ws.send(this.#proto.encodeClientFrame(FLAG_ACK, this.#receivedSeq, EMPTY));
            this.#lastAckSent = this.#receivedSeq;
            this.#unackedRecvCount = 0;
            this.#unackedRecvBytes = 0;
        } catch {
            // Ignore send error; close handler will reconnect.
        }
    }

    #handleRespHead(req: PendingRequest, mux: DecodedMuxFrame): void {
        const status = mux.meta & 0x03ff;
        if (
            req.streamStarted ||
            req.expectingTailFor !== null ||
            (mux.meta & 0x7c00) !== 0 ||
            status < 200 ||
            status > 599
        ) {
            throw new NearcordError('Unexpected RESP_HEAD frame.', { code: 'invalid_frame' });
        }
        req.status = status;
        if (req.delivery && status >= 300) req.delivery.state = 'rejected';
        const end = (mux.meta & 0x8000) !== 0;
        this.#appendRespChunk(req, mux.body);
        if (end) {
            this.#completeJsonRequest(req);
        } else {
            req.expectingTailFor = 'resp';
        }
    }

    #handleRespBody(req: PendingRequest, mux: DecodedMuxFrame): void {
        if (req.expectingTailFor === null || (mux.meta & ~FLAG_END_OF_BODY) !== 0) {
            throw new NearcordError('Unexpected RESP_BODY frame.', { code: 'invalid_frame' });
        }
        const end = (mux.meta & FLAG_END_OF_BODY) !== 0;
        this.#appendRespChunk(req, mux.body);
        if (!end) return;
        if (req.expectingTailFor === 'stream_end') {
            this.#completeStreamEnd(req);
        } else {
            this.#completeJsonRequest(req);
        }
    }

    #handleStreamStart(req: PendingRequest, mux: DecodedMuxFrame): void {
        if (!req.stream || req.streamStarted || req.expectingTailFor !== null || mux.meta < 200 || mux.meta > 599) {
            throw new NearcordError('Unexpected STREAM_START on non-stream request.', { code: 'invalid_frame' });
        }
        req.streamStarted = true;
        req.status = mux.meta;
        if (req.delivery && mux.meta >= 300) req.delivery.state = 'rejected';
    }

    #handleStreamEventChunk(req: PendingRequest, mux: DecodedMuxFrame): void {
        if (req.eventChunkBytes + mux.body.length > MAX_STREAM_EVENT_BYTES) {
            // Drop oversized malformed event chunk sequence safely without killing the turn.
            req.eventChunks = [];
            req.eventChunkBytes = 0;
            return;
        }
        req.eventChunks.push(mux.body);
        req.eventChunkBytes += mux.body.length;
        if (mux.meta !== STREAM_EVENT_END) return;
        const raw = req.eventChunks.length === 1 ? req.eventChunks[0]! : concatBytes(...req.eventChunks);
        req.eventChunks = [];
        req.eventChunkBytes = 0;
        this.#deliverTurnEvent(req, raw);
    }

    #handleStreamDelta(req: PendingRequest, mux: DecodedMuxFrame): void {
        if (!req.stream || !req.streamStarted || req.expectingTailFor !== null) {
            throw new NearcordError('Unexpected STREAM_DELTA frame.', { code: 'invalid_frame' });
        }
        if (mux.meta === STREAM_DELTA_TEXT) {
            if (req.deltaBytes + mux.body.length > MAX_STREAM_DELTA_BYTES) {
                throw new NearcordError('Stream text delta exceeds maximum allowed byte size.', {
                    code: 'response_too_large',
                });
            }
            req.deltaBytes += mux.body.length;
            const text = utf8Decoder.decode(mux.body);
            if (text.length > 0) req.onDelta?.(text);
            return;
        }
        if (mux.meta === STREAM_EVENT_SINGLE) {
            if (mux.body.length <= MAX_STREAM_EVENT_BYTES) this.#deliverTurnEvent(req, mux.body);
            return;
        }
        if (mux.meta === STREAM_EVENT_PART || mux.meta === STREAM_EVENT_END) {
            this.#handleStreamEventChunk(req, mux);
            return;
        }
        throw new NearcordError(`Invalid STREAM_DELTA meta: ${mux.meta}`, { code: 'invalid_frame' });
    }

    #handleStreamEnd(req: PendingRequest, mux: DecodedMuxFrame): void {
        const status = mux.meta & 0x03ff;
        if (!req.stream || req.expectingTailFor !== null || (mux.meta & 0x7c00) !== 0 || status < 200 || status > 599) {
            throw new NearcordError('Unexpected STREAM_END on non-stream request.', { code: 'invalid_frame' });
        }
        req.status = status;
        if (req.delivery && status >= 300) req.delivery.state = 'rejected';
        const end = (mux.meta & 0x8000) !== 0;
        this.#appendRespChunk(req, mux.body);
        if (end) {
            this.#completeStreamEnd(req);
        } else {
            req.expectingTailFor = 'stream_end';
        }
    }

    #handleMuxFrame(mux: DecodedMuxFrame): void {
        if (mux.msgType === MSG_PAIRING_REVOKED) {
            if (this.#bearerToken && this.#proto.matchesGrantDigest(this.#bearerToken, mux.body)) {
                this.#handleRevocation();
            }
            return;
        }
        if (mux.msgType === MSG_ROUTE_HINT && mux.requestId === 0) {
            if (mux.meta !== 0) return;
            try {
                const raw = JSON.parse(utf8Decoder.decode(mux.body)) as Record<string, unknown>;
                this.applyRouteHint(raw);
            } catch {
                // Ignore malformed route hints safely.
            }
            return;
        }

        const req = this.#requests.get(mux.requestId);
        if (!req || req.done) return; // Late frame for cancelled/completed request.

        try {
            switch (mux.msgType) {
                case MSG_RESP_HEAD:
                    this.#handleRespHead(req, mux);
                    break;
                case MSG_RESP_BODY:
                    this.#handleRespBody(req, mux);
                    break;
                case MSG_STREAM_START:
                    this.#handleStreamStart(req, mux);
                    break;
                case MSG_STREAM_DELTA:
                    this.#handleStreamDelta(req, mux);
                    break;
                case MSG_STREAM_END:
                    this.#handleStreamEnd(req, mux);
                    break;
                default:
                    throw new NearcordError(`Unknown mux message type: ${mux.msgType}`, { code: 'invalid_frame' });
            }
        } catch (err) {
            const mapped =
                err instanceof NearcordError
                    ? err
                    : new NearcordError('Failed to decode response frame.', { code: 'invalid_response', cause: err });
            this.#settleRequestError(req, mapped);
        }
    }

    #deliverTurnEvent(req: PendingRequest, raw: Uint8Array): void {
        try {
            const parsed = JSON.parse(utf8Decoder.decode(raw)) as unknown;
            if (
                parsed &&
                typeof parsed === 'object' &&
                !Array.isArray(parsed) &&
                typeof (parsed as Record<string, unknown>).type === 'string'
            ) {
                const event = parsed as CodexTurnEvent;
                if (event.type === 'interaction_requested' || event.type === 'interaction_resolved') {
                    req.extendTimeout?.();
                }
                req.onEvent?.(event);
            }
        } catch {
            // Ignore malformed event JSON safely without crashing an active turn.
        }
    }

    #appendRespChunk(req: PendingRequest, chunk: Uint8Array): void {
        if (chunk.length === 0) return;
        if (req.chunkBytes + chunk.length > req.maxResponseBytes) {
            throw new NearcordError('Response exceeds maximum allowed byte size.', { code: 'response_too_large' });
        }
        req.chunks.push(chunk);
        req.chunkBytes += chunk.length;
    }

    #parseBufferedJson(req: PendingRequest): Record<string, unknown> {
        const raw = req.chunks.length === 1 ? req.chunks[0]! : concatBytes(...req.chunks);
        const text = utf8Decoder.decode(raw);
        const parsed = JSON.parse(text) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new NearcordError('Bridge returned non-object JSON response.', { code: 'invalid_response' });
        }
        return parsed as Record<string, unknown>;
    }

    #completeJsonRequest(req: PendingRequest): void {
        const parsed = this.#parseBufferedJson(req);
        if (req.status < 200 || req.status >= 300) {
            const err = errorFromHttp(req.status, parsed, req.authenticated);
            if (err instanceof PairingRevokedError) {
                this.#handleRevocation();
            }
            this.#settleRequestError(req, err);
            return;
        }
        req.done = true;
        this.#requests.delete(req.id);
        req.resolve(parsed);
    }

    #completeStreamEnd(req: PendingRequest): void {
        const parsed = this.#parseBufferedJson(req);
        if (parsed.type === 'error' || req.status < 200 || req.status >= 300) {
            if (req.delivery) req.delivery.state = 'rejected';
            const err = errorFromHttp(req.status >= 400 ? req.status : 500, parsed, req.authenticated);
            if (err instanceof PairingRevokedError) {
                this.#handleRevocation();
            }
            this.#settleRequestError(req, err);
            return;
        }
        if (parsed.type !== 'done' || (typeof parsed.reply !== 'string' && parsed.started !== true)) {
            this.#settleRequestError(
                req,
                new NearcordError('Malformed terminal stream frame from bridge.', { code: 'invalid_response' }),
            );
            return;
        }
        req.done = true;
        this.#requests.delete(req.id);
        req.resolve(parsed);
    }

    #settleRequestError(req: PendingRequest, err: Error): void {
        if (req.done) return;
        req.done = true;
        this.#requests.delete(req.id);
        req.reject(err);
    }

    #failAllRequests(err: Error): void {
        const snapshot = Array.from(this.#requests.values());
        for (const req of snapshot) {
            this.#settleRequestError(req, err);
        }
        this.#rejectBridgeWaiters(err);
    }

    #canSendWithWindow(wireBytes: number, priorityCancel: boolean): boolean {
        if (
            !this.#ready ||
            !this.#bridgeOnline ||
            !this.#ws ||
            this.#ws.readyState !== WS_OPEN ||
            !this.#pq?.established
        ) {
            return false;
        }
        const budget = priorityCancel ? this.#windowBytes : this.#windowBytes - CANCEL_RESERVE_BYTES;
        if (priorityCancel) {
            return this.#replayBytes + wireBytes <= budget;
        }
        return this.#replayBytes + wireBytes <= budget && this.#replay.size < MAX_UNACKED_FRAMES;
    }

    #waitForWindow(req: PendingRequest, neededBytes: number, deadlineMs: number): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const remaining = deadlineMs - Date.now();
            if (remaining <= 0) {
                reject(new BridgeOfflineError('Timed out waiting for relay flow-control window.'));
                return;
            }

            const cleanup = () => {
                clearTimeout(timer);
                this.#windowWaiters.delete(waiter);
                delete req.wakeSender;
            };
            const waiter: WindowWaiter = {
                neededBytes,
                resolve: () => {
                    cleanup();
                    resolve();
                },
            };
            const timer = setTimeout(() => {
                cleanup();
                reject(new BridgeOfflineError('Timed out waiting for relay flow-control window.'));
            }, remaining);

            req.wakeSender = waiter.resolve;
            this.#windowWaiters.add(waiter);
        });
    }

    #drainWindowWaiters(): void {
        for (const waiter of this.#windowWaiters) {
            if (this.#canSendWithWindow(waiter.neededBytes, false)) waiter.resolve();
        }
    }

    #transmitMux(msgType: number, requestId: number, meta: number, body: Uint8Array, delivery?: RequestDelivery): void {
        const pq = this.#pq;
        const ws = this.#ws;
        if (!pq?.established || !ws || ws.readyState !== WS_OPEN) {
            throw new BridgeOfflineError('Relay transport is not connected.');
        }
        const mux = this.#proto.encodeMuxFrame(msgType, requestId, meta, body);
        const seq = this.#sentSeq + 1n;
        const sealed = pq.seal(FLAG_DATA, seq, mux);
        const wire = this.#proto.encodeClientFrame(FLAG_DATA, seq, sealed);
        this.#sentSeq = seq;
        this.#replay.set(seq, wire);
        this.#replayBytes += wire.length;
        // Once queued, resumption can deliver this frame even if the socket throws during send.
        if (delivery) delivery.state = 'queued';
        ws.send(wire);
    }

    #trySendCancel(requestId: number): void {
        if (this.#closed || !this.#ready || !this.#pq?.established) return;
        const estWire = 10 + 24 + 7;
        if (this.#canSendWithWindow(estWire, true)) {
            try {
                this.#transmitMux(MSG_REQ_CANCEL, requestId, 0, EMPTY);
            } catch {
                // Best-effort cancel.
            }
        }
    }

    async requestJson(
        path: string,
        body?: Record<string, unknown>,
        options: TrackedRequestOptions = {},
    ): Promise<Record<string, unknown>> {
        if (path.endsWith('/messages')) {
            const res = await this.#exchange(path, body, true, undefined, undefined, options);
            if (res.type === 'done' && typeof res.reply === 'string') {
                return { reply: res.reply };
            }
            return res;
        }
        return this.#exchange(path, body, false, undefined, undefined, options);
    }

    async requestJsonStream(
        path: string,
        body: Record<string, unknown>,
        options: TrackedRequestOptions = {},
        onEvent?: (event: CodexTurnEvent) => void,
    ): Promise<Record<string, unknown>> {
        return this.#exchange(path, body, true, undefined, onEvent, options);
    }

    async requestStream(
        path: string,
        body: Record<string, unknown>,
        onDelta: (text: string) => void,
        options: RequestOptions = {},
        onEvent?: (event: CodexTurnEvent) => void,
    ): Promise<string> {
        const res = await this.#exchange(path, body, true, onDelta, onEvent, options);
        if (typeof res.reply !== 'string') {
            throw new NearcordError('Bridge did not return a terminal reply string.', { code: 'invalid_response' });
        }
        return res.reply;
    }

    #prepareRequestPayload(
        path: string,
        isGet: boolean,
        stream: boolean,
    ): {
        readonly reqId: number;
        readonly headers: Record<string, string>;
        readonly headOverhead: number;
        readonly authenticated: boolean;
    } {
        if (this.#requests.size >= MAX_CONCURRENT_REQUESTS) {
            throw new NearcordError('Too many concurrent requests on this session.', { code: 'too_many_requests' });
        }
        const reqId = this.#nextRequestId++;
        if (reqId > 0x7fffffff) {
            throw new SessionExpiredError('Request ID space exhausted; open a new session.');
        }
        const headers: Record<string, string> = {
            accept: stream ? 'application/x-ndjson' : 'application/json',
        };
        if (!isGet) headers['content-type'] = 'application/json';
        const authenticated = this.#bearerToken !== null;
        if (this.#bearerToken !== null) headers['authorization'] = `Bearer ${this.#bearerToken}`;

        const headOverhead = 4 + utf8Encoder.encode(path).length + utf8Encoder.encode(JSON.stringify(headers)).length;
        if (headOverhead > MAX_MUX_BODY_BYTES) {
            throw new RangeError('Request path/headers exceed mux frame limit.');
        }
        return { reqId, headers, headOverhead, authenticated };
    }

    async #transmitRequestBody(
        reqRef: PendingRequest,
        path: string,
        headers: Readonly<Record<string, string>>,
        bodyBytes: Uint8Array,
        headOverhead: number,
        stream: boolean,
        deadlineMs: number,
        options: TrackedRequestOptions,
    ): Promise<void> {
        let offset = 0;
        let isFirst = true;
        do {
            if (reqRef.done) break;
            if (options.signal?.aborted) throw new TurnCancelledError();
            this.#assertOpen();

            const maxPayloadHere = isFirst ? MAX_MUX_BODY_BYTES - headOverhead : MAX_MUX_BODY_BYTES;
            const sliceLen = Math.min(bodyBytes.length - offset, maxPayloadHere);
            const chunk = bodyBytes.subarray(offset, offset + sliceLen);
            const isLast = offset + sliceLen >= bodyBytes.length;

            const frameBody = isFirst ? buildReqHeadBody(path, headers, chunk) : chunk;
            const estWireBytes = 10 + 24 + 7 + frameBody.length;
            while (!this.#canSendWithWindow(estWireBytes, false)) {
                await this.#waitForWindow(reqRef, estWireBytes, deadlineMs);
                if (reqRef.done) break;
                if (options.signal?.aborted) throw new TurnCancelledError();
                this.#assertOpen();
            }

            if (reqRef.done) break;
            if (options.signal?.aborted) throw new TurnCancelledError();
            this.#assertOpen();

            const meta = (isFirst && stream ? FLAG_WANT_STREAM : 0) | (isLast ? FLAG_END_OF_BODY : 0);
            this.#transmitMux(
                isFirst ? MSG_REQ_HEAD : MSG_REQ_BODY,
                reqRef.id,
                meta,
                frameBody,
                isLast ? options.delivery : undefined,
            );
            reqRef.started = true;

            offset += sliceLen;
            isFirst = false;
        } while (offset < bodyBytes.length);
    }

    #canProbeBefore(options: TrackedRequestOptions): boolean {
        return (
            !this.#direct &&
            this.#ready &&
            this.#bridgeOnline &&
            this.#acquiring === 1 &&
            options.expectedSessionHandleId === undefined &&
            Date.now() >= this.#nextLanProbe &&
            this.#mayRediscoverLan()
        );
    }

    async #exchange(
        path: string,
        body: Record<string, unknown> | undefined,
        stream: boolean,
        onDelta: ((text: string) => void) | undefined,
        onEvent: ((event: CodexTurnEvent) => void) | undefined,
        options: TrackedRequestOptions,
    ): Promise<Record<string, unknown>> {
        if (!/^\/v[12]\/[A-Za-z0-9_/-]+$/.test(path) || path.length > 256 || path.includes('//')) {
            throw new TypeError(`Invalid RPC path: "${path}"`);
        }
        const timeoutMs = options.timeoutMs ?? (stream ? 300_000 : 30_000);
        const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
        const deadlineMs = Date.now() + timeoutMs;

        this.#assertOpen();
        if (options.signal?.aborted) throw new TurnCancelledError();

        const isGet = options.method === 'GET' || path === '/v1/capabilities';
        const bodyBytes = encodeRequestBody(path, body, isGet);
        let info: ConnectInfo;
        this.#acquiring++;
        try {
            if (this.#canProbeBefore(options) && this.#lan) await this.#preferNearby(this.#lan, options.signal);
            info = await this.connect(options.signal);
        } finally {
            this.#acquiring--;
        }
        if (options.expectedSessionHandleId !== undefined && info.sessionHandleId !== options.expectedSessionHandleId) {
            throw new SessionExpiredError('PQ session changed before pairing confirmation was sent.');
        }

        const { reqId, headers, headOverhead, authenticated } = this.#prepareRequestPayload(path, isGet, stream);

        const maxEndAt = Date.now() + Math.max(timeoutMs, 30 * 60_000);
        let timeoutTimer!: ReturnType<typeof setTimeout>;
        const armTimeout = (ms: number) => {
            timeoutTimer = setTimeout(() => {
                if (!reqRef.done) {
                    if (reqRef.started) this.#trySendCancel(reqId);
                    this.#settleRequestError(
                        reqRef,
                        new BridgeOfflineError('Request timed out waiting for desktop bridge.'),
                    );
                }
            }, ms);
        };
        const extendTimeout = () => {
            if (reqRef.done) return;
            const remainingCap = maxEndAt - Date.now();
            if (remainingCap <= 0) return;
            clearTimeout(timeoutTimer);
            armTimeout(Math.min(remainingCap, Math.max(timeoutMs, 330_000)));
        };

        let reqRef!: PendingRequest;
        const replyPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
            reqRef = {
                id: reqId,
                ...(options.delivery && { delivery: options.delivery }),
                stream,
                maxResponseBytes,
                authenticated,
                started: false,
                streamStarted: false,
                done: false,
                status: 0,
                expectingTailFor: null,
                chunks: [],
                chunkBytes: 0,
                deltaBytes: 0,
                eventChunks: [],
                eventChunkBytes: 0,
                ...(onDelta ? { onDelta } : {}),
                ...(onEvent ? { onEvent } : {}),
                ...(stream ? { extendTimeout } : {}),
                resolve,
                reject,
            };
            this.#requests.set(reqId, reqRef);
        });

        // A terminal reply can arrive while a large request is still waiting for its next ACK.
        const wakeSender = () => reqRef.wakeSender?.();
        void replyPromise.then(wakeSender, wakeSender);
        armTimeout(timeoutMs);

        const onAbort = () => {
            if (!reqRef.done) {
                if (reqRef.started) this.#trySendCancel(reqId);
                this.#settleRequestError(reqRef, new TurnCancelledError());
            }
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });

        try {
            await this.#transmitRequestBody(
                reqRef,
                path,
                headers,
                bodyBytes,
                headOverhead,
                stream,
                deadlineMs,
                options,
            );
            return await replyPromise;
        } catch (err) {
            if (!reqRef.done) {
                if (reqRef.started) this.#trySendCancel(reqId);
                this.#settleRequestError(reqRef, err instanceof Error ? err : new Error(String(err)));
            }
            throw err;
        } finally {
            clearTimeout(timeoutTimer);
            options.signal?.removeEventListener('abort', onAbort);
        }
    }

    #handleRevocation(): void {
        this.#revoked = true;
        const shouldNotify = !this.#revokedNotified;
        this.#revokedNotified = true;
        if (shouldNotify) {
            try {
                this.#onRevoked?.();
            } catch {
                // Ignore callback error.
            }
        }
        this.close();
    }

    #resetPqSession(): void {
        if (this.#ackTimer !== null) {
            clearTimeout(this.#ackTimer);
            this.#ackTimer = null;
        }
        this.#direct = false;
        this.#pq?.close();
        this.#pq = null;
        this.#sessionId = null;
        this.#resumeToken = null;
        this.#sentSeq = 0n;
        this.#receivedSeq = 0n;
        this.#lastAckSent = 0n;
        this.#unackedRecvCount = 0;
        this.#unackedRecvBytes = 0;
        this.#replay.clear();
        this.#replayBytes = 0;
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#discovery.abort();
        this.#ready = false;
        this.#bridgeOnline = false;
        this.#clearReconnectTimer();
        const err = this.#revoked
            ? new PairingRevokedError()
            : new NearcordError('Transport closed.', { code: 'transport_closed' });
        this.#failAllRequests(err);
        this.#resetPqSession();
        this.#deviceSecret.fill(0);
        this.#bearerToken = null;

        const ws = this.#ws;
        this.#ws = null;
        if (ws) {
            this.#closingSocket = true;
            try {
                ws.close(1000, 'client_closed');
            } catch {
                // Ignore.
            } finally {
                this.#closingSocket = false;
            }
        }
        this.#publishState('disconnected');
    }
}
