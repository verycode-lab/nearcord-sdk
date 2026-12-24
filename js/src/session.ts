import { isAllowedMediaType, validateAttachmentList } from './attachments.ts';
import {
    assertHarnessId,
    assertSafeText,
    checkedCodexInputItems,
    decodeBase64Url,
    isValidHarnessId,
    isValidUuid,
    isValidVoiceId,
} from './encoding.ts';
import {
    BridgeOfflineError,
    NearcordError,
    PairingRevokedError,
    RateLimitedError,
    SessionExpiredError,
    TurnCancelledError,
} from './errors.ts';
import { LiveFunctions } from './live-functions.ts';
import type { ConnectionState, RelayV2Transport, RequestDelivery } from './relay-transport.ts';
import type { AccessLevel, BridgeBinding } from './storage.ts';
import { isAccessLevel, parseAccessLevel, permitsAccess } from './storage.ts';
import { LiveCalls, ThreadLive } from './thread-live.ts';
import { createTurnEventChannel } from './turn-events.ts';
import {
    assertThreadId,
    assertThreadTitle,
    assertPlainRecord,
    buildReviewBody,
    checkReplySize,
} from './turn-requests.ts';
import type {
    AccessChangeOptions,
    BridgeCapabilities,
    ChatHistoryPage,
    CodexInteraction,
    CodexProject,
    CodexTurnEvent,
    CreateThreadOptions,
    DeviceKind,
    DownloadedImage,
    HarnessCapabilities,
    HarnessDescriptor,
    HarnessStatus,
    InteractionResponse,
    ListWorkspaceFilesOptions,
    ModelCatalog,
    NearcordSession,
    NearcordThread,
    PairingStatus,
    PendingInteractionsOptions,
    ReviewOptions,
    ReviewResult,
    SendRequest,
    SendStructuredRequest,
    SteerRequest,
    ThreadListPage,
    TurnHandle,
    VoiceCatalog,
    WorkspaceFile,
    WorkspaceFileList,
} from './types.ts';
import {
    parseWorkspaceFile,
    parseWorkspaceList,
    workspaceDigest,
    workspaceListOptions,
    workspacePath,
} from './workspace-files.ts';

const IMAGE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:jpg|png|webp)$/;
const INTERACTION_KINDS = new Set<string>(['command', 'file_change', 'permissions', 'user_input', 'mcp_elicitation']);
const MAX_DOWNLOADED_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_DOWNLOADED_IMAGE_BASE64_LEN = Math.ceil((4 * MAX_DOWNLOADED_IMAGE_BYTES) / 3);
const TRANSIENT_PAIRING_CODES = new Set<string>([
    'bridge_offline',
    'relay_closed',
    'session_expired',
    'rate_limited',
    'busy',
    'bridge_busy',
    'transport_error',
    'connection_lost',
    'timeout',
    'request_timeout',
]);

const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_HEADER = [0xff, 0xd8, 0xff];
const RIFF_HEADER = [0x52, 0x49, 0x46, 0x46];
const WEBP_HEADER = [0x57, 0x45, 0x42, 0x50];

function hasHeaderAt(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
    if (bytes.length < offset + expected.length) return false;
    for (let i = 0; i < expected.length; i++) {
        if (bytes[offset + i] !== expected[i]) return false;
    }
    return true;
}

function matchesDownloadedImageMagic(mediaType: string, bytes: Uint8Array): mediaType is DownloadedImage['mediaType'] {
    switch (mediaType) {
        case 'image/png':
            return bytes.length >= 16 && hasHeaderAt(bytes, 0, PNG_HEADER);
        case 'image/jpeg':
            return bytes.length >= 16 && hasHeaderAt(bytes, 0, JPEG_HEADER);
        case 'image/webp':
            return bytes.length >= 16 && hasHeaderAt(bytes, 0, RIFF_HEADER) && hasHeaderAt(bytes, 8, WEBP_HEADER);
        default:
            return false;
    }
}

export function encodeTurnInput(request: SteerRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {};
    const text = request.text ?? '';
    assertSafeText(text, 16_384, true);
    if (text.trim()) body.text = text;
    const attachments = request.attachments ? validateAttachmentList(request.attachments) : [];
    if (attachments.length) body.attachments = attachments.map((a) => a.toWireObject());
    const inputItems = checkedCodexInputItems(request.inputItems);
    if (inputItems.length) body.inputItems = inputItems;
    if (!Object.keys(body).length) throw new TypeError('Turn must include text, attachments, or input items.');
    return body;
}

function invalidCapabilities(): never {
    throw new NearcordError('Bridge returned malformed capabilities.', { code: 'invalid_response' });
}

function parseCapString(obj: Record<string, unknown>, key: string): string {
    const value = obj[key];
    if (typeof value !== 'string' || value.trim().length === 0) invalidCapabilities();
    try {
        assertSafeText(value, 128, false);
    } catch {
        invalidCapabilities();
    }
    return value;
}

function parseCapBool(obj: Record<string, unknown>, key: string): boolean {
    const value = obj[key];
    if (typeof value !== 'boolean') invalidCapabilities();
    return value;
}

function parseHarnessCapabilities(raw: unknown): HarnessCapabilities {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalidCapabilities();
    const caps = raw as Record<string, unknown>;
    const rawTypes = caps.acceptedMediaTypes;
    if (!Array.isArray(rawTypes) || rawTypes.length > 64) invalidCapabilities();
    const seen = new Set<string>();
    const acceptedMediaTypes: string[] = [];
    for (const item of rawTypes) {
        if (!isAllowedMediaType(item) || seen.has(item)) invalidCapabilities();
        seen.add(item);
        acceptedMediaTypes.push(item);
    }
    const rawMaxAccess = caps.maxAccess;
    const maxAccess = rawMaxAccess === null ? null : isAccessLevel(rawMaxAccess) ? rawMaxAccess : invalidCapabilities();
    return {
        streaming: parseCapBool(caps, 'streaming'),
        acceptedMediaTypes,
        structuredOutput: parseCapBool(caps, 'structuredOutput'),
        voiceLive: parseCapBool(caps, 'voiceLive'),
        liveSpeech: parseCapBool(caps, 'liveSpeech'),
        liveFunctions: parseCapBool(caps, 'liveFunctions'),
        liveTransport: parseCapString(caps, 'liveTransport'),
        interactiveAgent: parseCapBool(caps, 'interactiveAgent'),
        turnEvents: parseCapBool(caps, 'turnEvents'),
        maxAccess,
    };
}

function parseHarnessDescriptor(raw: unknown): HarnessDescriptor {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalidCapabilities();
    const row = raw as Record<string, unknown>;
    const id = parseCapString(row, 'id');
    if (!isValidHarnessId(id)) invalidCapabilities();
    return {
        id,
        name: parseCapString(row, 'name'),
        enabled: parseCapBool(row, 'enabled'),
        status: parseCapString(row, 'status') as HarnessStatus,
        capabilities: parseHarnessCapabilities(row.capabilities),
    };
}

function parseBridgeCapabilities(reply: Record<string, unknown>): BridgeCapabilities {
    if (reply.protocolVersion !== 2 || !Array.isArray(reply.harnesses)) invalidCapabilities();
    if (reply.harnesses.length < 1 || reply.harnesses.length > 64) invalidCapabilities();
    const harnesses: HarnessDescriptor[] = [];
    const ids = new Set<string>();
    for (const raw of reply.harnesses) {
        const descriptor = parseHarnessDescriptor(raw);
        if (ids.has(descriptor.id)) invalidCapabilities();
        ids.add(descriptor.id);
        harnesses.push(descriptor);
    }
    const defaultHarness = parseCapString(reply, 'defaultHarness');
    if (!ids.has(defaultHarness)) invalidCapabilities();
    return {
        protocolVersion: 2,
        bridgeVersion: parseCapString(reply, 'bridgeVersion'),
        defaultHarness,
        harnesses,
    };
}

function buildSendBody(request: SendRequest, clientTurnId: string, wantEvents: boolean): Record<string, unknown> {
    const body = encodeTurnInput(request);
    body.clientTurnId = clientTurnId;
    if (request.model !== undefined) body.model = request.model;
    if (request.effort !== undefined) body.effort = request.effort;
    if (request.outputSchema !== undefined) body.outputSchema = assertPlainRecord(request.outputSchema, 'outputSchema');
    if (request.collaborationMode !== undefined) {
        body.collaborationMode = assertPlainRecord(request.collaborationMode, 'collaborationMode');
    }
    if (request.personality !== undefined) {
        assertSafeText(request.personality, 64, false);
        body.personality = request.personality;
    }
    if (request.summary !== undefined) {
        assertSafeText(request.summary, 64, false);
        body.summary = request.summary;
    }
    if (request.serviceTier !== undefined) {
        assertSafeText(request.serviceTier, 64, false);
        body.serviceTier = request.serviceTier;
    }
    if (wantEvents) body.events = true;
    return body;
}

export function buildCreateThreadBody(options: CreateThreadOptions): Record<string, unknown> {
    const body: Record<string, unknown> = {};
    if (options.harnessId !== undefined) body.harnessId = assertHarnessId(options.harnessId);
    if (options.model !== undefined) body.model = options.model;
    if (options.effort !== undefined) body.effort = options.effort;
    if (options.instructions !== undefined) {
        assertSafeText(options.instructions, 16_384, true);
        body.instructions = options.instructions;
    }
    if (options.title !== undefined) body.title = assertThreadTitle(options.title);
    if (options.mode !== undefined) body.mode = options.mode;
    if (options.liveFunctions !== undefined)
        body.liveFunctions =
            options.liveFunctions instanceof LiveFunctions ? options.liveFunctions.definitions : options.liveFunctions;
    if (options.access !== undefined) body.access = parseAccessLevel(options.access);
    if (options.cwd !== undefined) {
        assertSafeText(options.cwd, 1024, false);
        if (options.cwd.trim().length === 0) throw new TypeError('cwd must not be blank.');
        body.cwd = options.cwd;
    }
    if (options.personality !== undefined) {
        assertSafeText(options.personality, 64, false);
        body.personality = options.personality;
    }
    if (options.serviceTier !== undefined) {
        assertSafeText(options.serviceTier, 64, false);
        body.serviceTier = options.serviceTier;
    }
    return body;
}

function parseProjectRoots(rawRoots: unknown): string[] {
    if (!Array.isArray(rawRoots)) return [];
    const roots: string[] = [];
    for (const root of rawRoots) {
        if (typeof root === 'string' && root.length > 0) {
            roots.push(root);
        } else if (root && typeof root === 'object') {
            const { path } = root as Record<string, unknown>;
            if (typeof path === 'string' && path.length > 0) roots.push(path);
        }
    }
    return roots;
}

function parsePendingInteractionsOptions(options?: AbortSignal | PendingInteractionsOptions): {
    signal?: AbortSignal;
    id?: string;
} {
    if (!options || typeof options !== 'object') return {};
    if ('aborted' in options && typeof options.aborted === 'boolean') {
        return { signal: options as AbortSignal };
    }
    const opts = options as PendingInteractionsOptions;
    if (opts.id !== undefined && !isValidUuid(opts.id)) {
        throw new TypeError(`Invalid interaction id: "${String(opts.id)}"`);
    }
    return {
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        ...(opts.id !== undefined ? { id: opts.id } : {}),
    };
}

function invalidPendingInteractions(): never {
    throw new NearcordError('Invalid pending interactions response.', { code: 'invalid_response' });
}

function isValidInteractionRow(raw: unknown, expected?: string): raw is CodexInteraction {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const row = raw as Record<string, unknown>;
    if (!isValidUuid(row.id) || (expected && row.id !== expected)) return false;
    if (typeof row.turnId !== 'string' || !row.turnId) return false;
    if (typeof row.expiresAt !== 'number' || !Number.isSafeInteger(row.expiresAt) || row.expiresAt <= 0) return false;
    if (typeof row.kind !== 'string' || !INTERACTION_KINDS.has(row.kind)) return false;
    return Boolean(row.data) && typeof row.data === 'object' && !Array.isArray(row.data);
}

function validateInteractionRows(items: unknown, expected?: string): CodexInteraction[] {
    if (!Array.isArray(items) || items.length > 16) invalidPendingInteractions();
    const seen = new Set<string>();
    for (const row of items) {
        if (!isValidInteractionRow(row, expected) || seen.has(row.id)) invalidPendingInteractions();
        seen.add(row.id);
    }
    return items as CodexInteraction[];
}

class LiveNearcordThread extends ThreadLive implements NearcordThread {
    #access: AccessLevel | undefined;
    readonly #transport: RelayV2Transport;
    readonly #session: LiveNearcordSession;

    readonly #live: LiveCalls;
    constructor(
        id: string,
        transport: RelayV2Transport,
        session: LiveNearcordSession,
        live: LiveCalls,
        access?: AccessLevel,
    ) {
        super(id, transport, live);
        this.#live = live;
        this.#transport = transport;
        this.#session = session;
        this.#access = access;
    }

    get access(): AccessLevel | undefined {
        return this.#access;
    }

    async history(cursor?: string, signal?: AbortSignal): Promise<ChatHistoryPage> {
        const body = cursor !== undefined ? { cursor } : {};
        const res = await this.#transport.requestJson(`/v1/threads/${this.id}/history`, body, signal ? { signal } : {});
        const access = isAccessLevel(res.access) ? res.access : (this.#access ?? 'chat');
        this.#access = access;
        return {
            messages: Array.isArray(res.messages) ? (res.messages as ChatHistoryPage['messages']) : [],
            nextCursor: typeof res.nextCursor === 'string' ? res.nextCursor : null,
            access,
        };
    }

    async rename(title: string, signal?: AbortSignal): Promise<void> {
        const safeTitle = assertThreadTitle(title);
        const res = await this.#transport.requestJson(
            `/v1/threads/${this.id}/rename`,
            { title: safeTitle },
            signal ? { signal } : {},
        );
        if (res.renamed !== true) {
            throw new NearcordError('Bridge did not confirm thread rename.', { code: 'invalid_response' });
        }
    }

    async archive(signal?: AbortSignal): Promise<void> {
        this.#live.retire(this.id);
        const res = await this.#transport.requestJson(`/v1/threads/${this.id}/archive`, {}, signal ? { signal } : {});
        if (res.archived !== true) {
            throw new NearcordError('Bridge did not confirm thread archive.', { code: 'invalid_response' });
        }
    }

    async readImage(imageId: string, signal?: AbortSignal): Promise<DownloadedImage> {
        if (typeof imageId !== 'string' || !IMAGE_ID_RE.test(imageId)) {
            throw new TypeError(`Invalid imageId: "${String(imageId)}"`);
        }
        // Bridge expects `{ id }` (see bridge/src/session-router.ts `/v1/threads/:id/image`).
        const res = await this.#transport.requestJson(
            `/v1/threads/${this.id}/image`,
            { id: imageId },
            { maxResponseBytes: 12 * 1024 * 1024, ...(signal ? { signal } : {}) },
        );
        if (
            Object.keys(res).length !== 2 ||
            typeof res.mediaType !== 'string' ||
            res.mediaType !==
                (imageId.endsWith('.jpg') ? 'image/jpeg' : imageId.endsWith('.png') ? 'image/png' : 'image/webp') ||
            typeof res.data !== 'string' ||
            res.data.length < 22 ||
            res.data.length > MAX_DOWNLOADED_IMAGE_BASE64_LEN
        ) {
            throw new NearcordError('Malformed image payload from bridge.', { code: 'invalid_response' });
        }
        let bytes: Uint8Array;
        try {
            bytes = decodeBase64Url(res.data);
        } catch {
            throw new NearcordError('Malformed image payload from bridge.', { code: 'invalid_response' });
        }
        if (
            bytes.length < 16 ||
            bytes.length > MAX_DOWNLOADED_IMAGE_BYTES ||
            !matchesDownloadedImageMagic(res.mediaType, bytes)
        ) {
            throw new NearcordError('Malformed image payload from bridge.', { code: 'invalid_response' });
        }
        return { mediaType: res.mediaType, data: res.data };
    }

    async listWorkspaceFiles(options?: ListWorkspaceFilesOptions, signal?: AbortSignal): Promise<WorkspaceFileList> {
        const body = workspaceListOptions(options);
        const reply = await this.#transport.requestJson(
            `/v1/threads/${this.id}/workspace/list`,
            { ...body },
            { maxResponseBytes: 2 * 1024 * 1024, ...(signal && { signal }) },
        );
        return parseWorkspaceList(reply, body);
    }

    #workspaceRead(path: string, ifNoneMatch?: string, signal?: AbortSignal) {
        return this.#transport.requestJson(
            `/v1/threads/${this.id}/workspace/read`,
            { path: workspacePath(path), ...(ifNoneMatch !== undefined && { ifNoneMatch }) },
            { maxResponseBytes: 12 * 1024 * 1024, ...(signal && { signal }) },
        );
    }

    async readWorkspaceFile(path: string, signal?: AbortSignal): Promise<WorkspaceFile> {
        return parseWorkspaceFile(await this.#workspaceRead(path, undefined, signal), path);
    }

    async readWorkspaceFileIfChanged(
        path: string,
        ifNoneMatchSha256: string,
        signal?: AbortSignal,
    ): Promise<WorkspaceFile | null> {
        const digest = workspaceDigest(ifNoneMatchSha256);
        return parseWorkspaceFile(await this.#workspaceRead(path, digest, signal), path, digest);
    }

    async openOnComputer(signal?: AbortSignal): Promise<void> {
        const res = await this.#transport.requestJson(
            `/v1/threads/${this.id}/open-on-computer`,
            {},
            signal ? { signal } : {},
        );
        if (res.opened !== true) {
            throw new NearcordError('Bridge did not confirm opening thread on computer.', {
                code: 'invalid_response',
            });
        }
    }

    pendingInteractions(options?: AbortSignal | PendingInteractionsOptions): Promise<CodexInteraction[]> {
        return this.#session.pendingInteractions(this.id, options);
    }

    respondInteraction(id: string, response: InteractionResponse, signal?: AbortSignal): Promise<void> {
        return this.#session.respondInteraction(this.id, id, response, signal);
    }

    steer(request: SteerRequest): Promise<void> {
        return this.#session.steerTurn(this.id, request);
    }

    compact(signal?: AbortSignal): Promise<void> {
        return this.#session.compactThread(this.id, signal);
    }

    startReview(options?: ReviewOptions, signal?: AbortSignal): Promise<ReviewResult> {
        return this.#session.startReview(this.id, options, signal);
    }

    cancelReview(signal?: AbortSignal): Promise<void> {
        return this.#session.cancelReview(this.id, signal);
    }

    send(request: SendRequest): TurnHandle {
        const wantStream = request.stream ?? request.outputSchema === undefined;
        const wantEvents = request.events ?? (wantStream || Boolean(request.onEvent) || this.#session.hasTurnListeners);
        const clientTurnId = crypto.randomUUID();
        const body = buildSendBody(request, clientTurnId, wantEvents);

        const controller = new AbortController();
        let settled = false;
        let cancelPromise: Promise<void> | null = null;

        // Unified cancellation for both `turn.cancel()` and external `request.signal`:
        // strictly scoped to an active, unfinished turn so a late cancel() can NEVER interrupt a later turn.
        const triggerCancel = (): Promise<void> => {
            if (settled) return Promise.resolve();
            if (cancelPromise) return cancelPromise;
            const shouldInterrupt = !controller.signal.aborted;
            if (shouldInterrupt) controller.abort();
            cancelPromise = (async () => {
                if (!shouldInterrupt || settled) return;
                try {
                    await this.#transport.requestJson(
                        `/v1/threads/${this.id}/interrupt`,
                        { clientTurnId },
                        { timeoutMs: 5_000 },
                    );
                } catch {
                    // REQ_CANCEL already fired via AbortSignal; interrupt is best-effort.
                }
            })();
            return cancelPromise;
        };

        const externalSignal = request.signal;
        const onExternalAbort = () => {
            void triggerCancel();
        };
        if (externalSignal) {
            if (externalSignal.aborted) {
                controller.abort();
            } else {
                externalSignal.addEventListener('abort', onExternalAbort, { once: true });
            }
        }

        const channel = createTurnEventChannel();
        const previousReview = this.#session.reviewCleanup(this.id);
        const path = `/v1/threads/${this.id}/messages`;
        const reqOpts = {
            signal: controller.signal,
            ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
        };

        const handleCodexEvent = (event: CodexTurnEvent) => {
            if (settled) return;
            previousReview?.();
            channel.push(event);
            try {
                request.onEvent?.(event);
            } catch {
                // Never allow user listener errors to break stream delivery.
            }
            this.#session.emitTurnEvent(event, this.id);
        };

        const runPromise: Promise<string> = (async () => {
            try {
                const reply = await this.#transport.requestStream(
                    path,
                    body,
                    (delta) => {
                        previousReview?.();
                        if (wantStream) channel.push({ type: 'delta', text: delta });
                    },
                    reqOpts,
                    handleCodexEvent,
                );
                previousReview?.();
                settled = true;
                checkReplySize(reply);
                channel.push({ type: 'done', reply });
                return reply;
            } catch (err) {
                settled = true;
                const mapped =
                    err instanceof NearcordError
                        ? err
                        : new NearcordError(err instanceof Error ? err.message : 'Turn failed.', {
                              code: 'turn_failed',
                              cause: err,
                          });
                channel.push({ type: 'error', error: mapped });
                throw mapped;
            } finally {
                settled = true;
                externalSignal?.removeEventListener('abort', onExternalAbort);
            }
        })();

        // Prevent unhandled rejection when caller consumes `events` instead of awaiting `result()`.
        runPromise.catch(() => {});

        return {
            events: channel.iterable,
            result: () => {
                channel.resultRequested();
                return runPromise;
            },
            cancel: () => triggerCancel(),
            steer: (steerReq: SteerRequest) => {
                if (settled || controller.signal.aborted) {
                    return Promise.reject(
                        new NearcordError('This turn is no longer active.', {
                            code: 'no_active_turn',
                            status: 409,
                        }),
                    );
                }
                return this.#session.steerTurn(this.id, steerReq, clientTurnId);
            },
        };
    }

    async sendStructured<T = unknown>(request: SendStructuredRequest): Promise<T> {
        assertPlainRecord(request.outputSchema, 'outputSchema');
        const handle = this.send({
            ...(request.text !== undefined ? { text: request.text } : {}),
            ...(request.attachments !== undefined ? { attachments: request.attachments } : {}),
            ...(request.inputItems !== undefined ? { inputItems: request.inputItems } : {}),
            outputSchema: request.outputSchema,
            stream: false,
            ...(request.onEvent ? { onEvent: request.onEvent } : {}),
            ...(request.model !== undefined ? { model: request.model } : {}),
            ...(request.effort !== undefined ? { effort: request.effort } : {}),
            ...(request.signal !== undefined ? { signal: request.signal } : {}),
            ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
        });
        const raw = await handle.result();
        try {
            return JSON.parse(raw) as T;
        } catch (err) {
            throw new NearcordError('Bridge structured reply was not valid JSON.', {
                code: 'invalid_structured_output',
                cause: err,
            });
        }
    }
}

export interface LiveNearcordSessionOptions {
    readonly transport: RelayV2Transport;
    readonly deviceKind?: DeviceKind | undefined;
    readonly binding: BridgeBinding;
    readonly grantedAccess: AccessLevel | null;
    readonly canOpenOnComputer: boolean;
    readonly onDisconnect: () => Promise<void>;
    readonly onAccessUpdated?: (access: AccessLevel) => Promise<void>;
}

interface ReviewAttempt {
    readonly threadId: string;
    readonly release: () => void;
    retained: boolean;
}

// Reserve before sending so a lost reply always leaves room for the caller's cancellation handle.
const MAX_SIGNALLED_REVIEW_ATTEMPTS = 64;

export class LiveNearcordSession implements NearcordSession {
    readonly #live = new LiveCalls();
    readonly #reviewAttempts = new Set<ReviewAttempt>();
    readonly #deviceKind: DeviceKind | undefined;
    #closed = false;
    readonly #transport: RelayV2Transport;
    readonly #onDisconnect: () => Promise<void>;
    readonly #onAccessUpdated: ((access: AccessLevel) => Promise<void>) | undefined;
    readonly #turnEventListeners = new Set<(event: CodexTurnEvent, threadId: string) => void>();
    #binding: BridgeBinding;
    #grantedAccess: AccessLevel | null;
    #canOpenOnComputer: boolean;
    #changingAccess = false;
    #revoked = false;
    #grantRevision = 0;

    markRevoked(): void {
        this.#live.close();
        this.#revoked = true;
        this.#grantedAccess = null;
        this.#canOpenOnComputer = false;
    }

    constructor(options: LiveNearcordSessionOptions) {
        this.#transport = options.transport;
        this.#deviceKind = options.deviceKind;
        this.#binding = options.binding;
        this.#grantedAccess = options.grantedAccess;
        this.#canOpenOnComputer = options.canOpenOnComputer;
        this.#onDisconnect = options.onDisconnect;
        this.#onAccessUpdated = options.onAccessUpdated;
    }

    get connectionState(): ConnectionState {
        return this.#transport.connectionState;
    }

    get binding(): BridgeBinding {
        return this.#binding;
    }

    get grantedAccess(): AccessLevel | null {
        return this.#grantedAccess;
    }

    get canOpenOnComputer(): boolean {
        return this.#canOpenOnComputer;
    }

    /** Internal hook for updating route hints when the bridge notifies a new LAN/Relay address. */
    updateBinding(next: BridgeBinding): void {
        this.#binding = next;
    }

    onConnectionState(listener: (state: ConnectionState) => void): () => void {
        return this.#transport.onConnectionState(listener);
    }

    get hasTurnListeners(): boolean {
        return this.#turnEventListeners.size > 0;
    }

    /** @internal Capture ambiguous past requests. A later acknowledgement can retire only these attempts. */
    reviewCleanup(threadId: string): (() => void) | undefined {
        const previous = [...this.#reviewAttempts].filter(
            (attempt) => attempt.retained && attempt.threadId === threadId,
        );
        if (!previous.length) return;
        return () => {
            for (const attempt of previous) attempt.release();
            previous.length = 0;
        };
    }

    onTurnEvent(listener: (event: CodexTurnEvent, threadId: string) => void): () => void {
        this.#turnEventListeners.add(listener);
        return () => {
            this.#turnEventListeners.delete(listener);
        };
    }

    /** @internal */
    emitTurnEvent(event: CodexTurnEvent, threadId: string): void {
        const snapshot = Array.from(this.#turnEventListeners);
        for (const listener of snapshot) {
            try {
                listener(event, threadId);
            } catch {
                // Ignore listener errors.
            }
        }
    }

    async capabilities(signal?: AbortSignal): Promise<BridgeCapabilities> {
        const res = await this.#transport.requestJson('/v1/capabilities', undefined, {
            method: 'GET',
            ...(signal ? { signal } : {}),
        });
        return parseBridgeCapabilities(res);
    }

    async verifyPairing(signal?: AbortSignal): Promise<PairingStatus> {
        if (this.#revoked) return 'revoked';
        const revision = this.#grantRevision;
        try {
            const body = this.#deviceKind ? { deviceKind: this.#deviceKind } : {};
            const res = await this.#transport.requestJson('/v1/session', body, signal ? { signal } : {});
            if (this.#revoked) return 'revoked';
            if (res.paired === true) {
                const caps = res.capabilities as Record<string, unknown> | undefined;
                if (!caps || typeof caps.openOnComputer !== 'boolean' || !isAccessLevel(caps.access)) {
                    throw new NearcordError('Bridge returned malformed session capabilities.', {
                        code: 'invalid_response',
                    });
                }
                this.#canOpenOnComputer = caps.openOnComputer;
                if (this.#grantRevision === revision && this.#grantedAccess !== caps.access) {
                    this.#grantedAccess = caps.access;
                    void this.#onAccessUpdated?.(caps.access).catch(() => {});
                }
                this.#transport.applyRouteHint?.({
                    lastLanEndpoint: res.lanEndpoint,
                    relayUrl: res.relayUrl,
                });
                return 'connected';
            }
            return 'offline';
        } catch (err) {
            if (err instanceof PairingRevokedError) {
                this.markRevoked();
                return 'revoked';
            }
            if (
                err instanceof BridgeOfflineError ||
                err instanceof SessionExpiredError ||
                err instanceof RateLimitedError ||
                (err instanceof NearcordError && TRANSIENT_PAIRING_CODES.has(err.code))
            ) {
                return 'offline';
            }
            throw err;
        }
    }

    async requestAccess(access: AccessLevel, { signal, onSasCode }: AccessChangeOptions = {}): Promise<AccessLevel> {
        const target = parseAccessLevel(access);
        if (this.#changingAccess) {
            throw new NearcordError('An access change request is already in progress.', {
                code: 'access_changed',
                status: 409,
            });
        }
        this.#changingAccess = true;
        try {
            const isDowngradeOrSame =
                target === 'chat' || (this.#grantedAccess !== null && permitsAccess(this.#grantedAccess, target));
            let expectedSessionHandleId: bigint | undefined;
            if (!isDowngradeOrSame && onSasCode) {
                const channel = await this.#transport.connect(signal);
                expectedSessionHandleId = channel.sessionHandleId;
                await onSasCode(channel.sasCode);
            }
            const res = await this.#transport.requestJson(
                '/v1/session/access',
                { access: target },
                {
                    timeoutMs: isDowngradeOrSame ? 10_000 : 70_000,
                    ...(expectedSessionHandleId !== undefined && { expectedSessionHandleId }),
                    ...(signal && { signal }),
                },
            );
            if (this.#revoked) throw new PairingRevokedError();
            if (!isAccessLevel(res.access) || res.access !== target) {
                throw new NearcordError('Bridge did not confirm requested access level.', {
                    code: 'invalid_response',
                });
            }
            this.#grantRevision++;
            this.#grantedAccess = res.access;
            await this.#onAccessUpdated?.(res.access);
            return res.access;
        } finally {
            this.#changingAccess = false;
        }
    }

    async models(harnessId?: string, signal?: AbortSignal): Promise<ModelCatalog> {
        const body = harnessId !== undefined ? { harnessId: assertHarnessId(harnessId) } : {};
        const res = await this.#transport.requestJson('/v1/models', body, signal ? { signal } : {});
        const rawDefaults = (res.defaults as Record<string, unknown> | undefined) ?? {};
        return {
            models: Array.isArray(res.models) ? (res.models as ModelCatalog['models']) : [],
            defaults: {
                model: typeof rawDefaults.model === 'string' ? rawDefaults.model : null,
                effort: typeof rawDefaults.effort === 'string' ? rawDefaults.effort : null,
            },
        };
    }

    async voices(harnessId?: string, signal?: AbortSignal): Promise<VoiceCatalog> {
        const body = harnessId !== undefined ? { harnessId: assertHarnessId(harnessId) } : {};
        const res = await this.#transport.requestJson('/v1/voices', body, signal ? { signal } : {});
        return {
            voices: Array.isArray(res.voices) ? (res.voices as VoiceCatalog['voices']) : [],
            currentVoice: typeof res.currentVoice === 'string' ? res.currentVoice : null,
        };
    }

    async selectVoice(voice: string, harnessId?: string, signal?: AbortSignal): Promise<void> {
        if (!isValidVoiceId(voice)) {
            throw new TypeError(`Invalid voice: "${String(voice)}"`);
        }
        const body: Record<string, unknown> = { voice };
        if (harnessId !== undefined) body.harnessId = assertHarnessId(harnessId);
        const res = await this.#transport.requestJson('/v1/voices/select', body, signal ? { signal } : {});
        if (res.currentVoice !== voice) {
            throw new NearcordError('Bridge did not confirm voice selection.', { code: 'invalid_response' });
        }
    }

    async listProjects(harnessId?: string, signal?: AbortSignal): Promise<CodexProject[]> {
        const body = harnessId !== undefined ? { harnessId: assertHarnessId(harnessId) } : {};
        const res = await this.#transport.requestJson('/v1/projects', body, signal ? { signal } : {});
        if (!Array.isArray(res.projects)) return [];
        const out: CodexProject[] = [];
        for (const raw of res.projects) {
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
            const obj = raw as Record<string, unknown>;
            if (typeof obj.id !== 'string' || typeof obj.name !== 'string') continue;
            out.push({ id: obj.id, name: obj.name, roots: parseProjectRoots(obj.roots) });
        }
        return out;
    }

    async collaborationModes(harnessId?: string, signal?: AbortSignal): Promise<Record<string, unknown>[]> {
        const body = harnessId !== undefined ? { harnessId: assertHarnessId(harnessId) } : {};
        const res = await this.#transport.requestJson('/v1/collaboration-modes', body, signal ? { signal } : {});
        return Array.isArray(res.modes) ? (res.modes as Record<string, unknown>[]) : [];
    }

    async skills(harnessId?: string, signal?: AbortSignal): Promise<Record<string, unknown>[]> {
        const body = harnessId !== undefined ? { harnessId: assertHarnessId(harnessId) } : {};
        const res = await this.#transport.requestJson('/v1/skills', body, signal ? { signal } : {});
        return Array.isArray(res.skills) ? (res.skills as Record<string, unknown>[]) : [];
    }

    async listThreads(cursor?: string, harnessId?: string, signal?: AbortSignal): Promise<ThreadListPage> {
        const body: Record<string, unknown> = {};
        if (cursor !== undefined) body.cursor = cursor;
        if (harnessId !== undefined) body.harnessId = assertHarnessId(harnessId);
        const res = await this.#transport.requestJson('/v1/threads/list', body, signal ? { signal } : {});
        return {
            chats: Array.isArray(res.chats) ? (res.chats as ThreadListPage['chats']) : [],
            nextCursor: typeof res.nextCursor === 'string' ? res.nextCursor : null,
        };
    }

    async createThread(options: CreateThreadOptions = {}, signal?: AbortSignal): Promise<NearcordThread> {
        const body = buildCreateThreadBody(options);
        const res = await this.#transport.requestJson('/v1/threads', body, signal ? { signal } : {});
        const id = typeof res.threadId === 'string' ? res.threadId : null;
        if (!id) {
            throw new NearcordError('Bridge did not return a threadId.', { code: 'invalid_response' });
        }
        const confirmedAccess = isAccessLevel(res.access)
            ? res.access
            : (options.access ?? this.#grantedAccess ?? undefined);
        return new LiveNearcordThread(id, this.#transport, this, this.#live, confirmedAccess);
    }

    openThread(threadId: string, access?: AccessLevel): NearcordThread {
        return new LiveNearcordThread(threadId, this.#transport, this, this.#live, access);
    }

    async #fetchInteractionDetail(tid: string, id: string, signal?: AbortSignal): Promise<CodexInteraction[]> {
        const parts: string[] = [];
        let offset = 0;
        for (let i = 0; i < 512; i++) {
            const page = await this.#transport.requestJson(
                `/v1/threads/${tid}/interactions`,
                { id, ...(offset && { offset }) },
                { maxResponseBytes: 2 * 1024 * 1024, ...(signal && { signal }) },
            );
            if (!('chunk' in page)) {
                const result = validateInteractionRows(page.interactions, id);
                if (offset && result.length) invalidPendingInteractions();
                return result;
            }
            if (typeof page.chunk !== 'string' || !page.chunk || page.chunk.length > 128 * 1024) {
                invalidPendingInteractions();
            }
            parts.push(page.chunk);
            offset += page.chunk.length;
            if (page.nextOffset === null) {
                let row: unknown;
                try {
                    row = JSON.parse(parts.join(''));
                } catch {
                    invalidPendingInteractions();
                }
                return validateInteractionRows([row], id);
            }
            if (page.nextOffset !== offset) invalidPendingInteractions();
        }
        invalidPendingInteractions();
    }

    async pendingInteractions(
        threadId: string,
        options?: AbortSignal | PendingInteractionsOptions,
    ): Promise<CodexInteraction[]> {
        const tid = assertThreadId(threadId);
        const { signal, id } = parsePendingInteractionsOptions(options);
        if (id) return this.#fetchInteractionDetail(tid, id, signal);
        const page = await this.#transport.requestJson(
            `/v1/threads/${tid}/interactions`,
            {},
            { maxResponseBytes: 2 * 1024 * 1024, ...(signal && { signal }) },
        );
        if (!('ids' in page)) return validateInteractionRows(page.interactions);
        if (
            !Array.isArray(page.ids) ||
            page.ids.length > 16 ||
            !page.ids.every(isValidUuid) ||
            new Set(page.ids).size !== page.ids.length
        ) {
            invalidPendingInteractions();
        }
        const result: CodexInteraction[] = [];
        for (const key of page.ids) result.push(...(await this.#fetchInteractionDetail(tid, key, signal)));
        return result;
    }

    async respondInteraction(
        threadId: string,
        id: string,
        response: InteractionResponse,
        signal?: AbortSignal,
    ): Promise<void> {
        const tid = assertThreadId(threadId);
        if (!isValidUuid(id)) {
            throw new TypeError(`Invalid interaction id: "${String(id)}"`);
        }
        const payload = assertPlainRecord(response, 'response');
        if (Object.keys(payload).length === 0 || 'id' in payload) {
            throw new TypeError('Interaction response must be a non-empty object without an "id" field.');
        }
        const res = await this.#transport.requestJson(
            `/v1/threads/${tid}/interactions/respond`,
            { ...payload, id },
            { timeoutMs: 8_000, ...(signal ? { signal } : {}) },
        );
        if (res.resolved !== true) {
            throw new NearcordError('Bridge did not confirm interaction response.', {
                code: 'invalid_response',
            });
        }
    }

    async steerTurn(threadId: string, request: SteerRequest, clientTurnId?: string): Promise<void> {
        const tid = assertThreadId(threadId);
        const body = encodeTurnInput(request);
        if (clientTurnId) body.clientTurnId = clientTurnId;
        const res = await this.#transport.requestJson(
            `/v1/threads/${tid}/steer`,
            body,
            request.signal ? { signal: request.signal } : {},
        );
        if (res.steered !== true) {
            throw new NearcordError('Bridge did not confirm turn steering.', {
                code: 'invalid_response',
            });
        }
    }

    async compactThread(threadId: string, signal?: AbortSignal): Promise<void> {
        const tid = assertThreadId(threadId);
        const res = await this.#transport.requestJson(`/v1/threads/${tid}/compact`, {}, signal ? { signal } : {});
        if (res.compacted !== true) {
            throw new NearcordError('Bridge did not confirm thread compaction.', {
                code: 'invalid_response',
            });
        }
    }

    #trackReviewAttempt(
        tid: string,
        clientTurnId: string,
        delivery: RequestDelivery,
        signal?: AbortSignal,
    ): {
        readonly attempt: ReviewAttempt;
        readonly isRetired: () => boolean;
        readonly retain: () => void;
        readonly release: () => void;
    } {
        let unregisterConnection: (() => void) | undefined;
        let retired = false;
        let stopping = false;
        const release = () => {
            if (retired) return;
            retired = true;
            signal?.removeEventListener('abort', onAbort);
            unregisterConnection?.();
            this.#reviewAttempts.delete(attempt);
        };
        const attempt: ReviewAttempt = { threadId: tid, release, retained: false };
        const retain = () => {
            if (
                delivery.state !== 'queued' ||
                retired ||
                attempt.retained ||
                !signal ||
                this.#closed ||
                this.#transport.connectionState === 'disconnected'
            ) {
                return;
            }
            attempt.retained = true;
            unregisterConnection = this.#transport.onConnectionState((state) => {
                if (state === 'disconnected') release();
                if ((state === 'connected_relay' || state === 'connected_lan') && signal.aborted) void onAbort();
            });
        };
        const onAbort = async () => {
            if (delivery.state !== 'queued' || retired || stopping) return;
            stopping = true;
            try {
                const res = await this.#transport.requestJson(
                    `/v1/threads/${tid}/interrupt`,
                    { clientTurnId, reviewOnly: true },
                    { timeoutMs: 5_000 },
                );
                if (res.interrupted === true) release();
                else retain();
            } catch (error) {
                if (
                    error instanceof PairingRevokedError ||
                    (error instanceof NearcordError &&
                        ['no_active_turn', 'not_found', 'transport_closed'].includes(error.code))
                ) {
                    release();
                } else {
                    retain();
                }
            } finally {
                stopping = false;
            }
        };
        if (signal) {
            this.#reviewAttempts.add(attempt);
            signal.addEventListener('abort', onAbort, { once: true });
        }
        return { attempt, isRetired: () => retired, retain, release };
    }

    async startReview(threadId: string, options: ReviewOptions = {}, signal?: AbortSignal): Promise<ReviewResult> {
        const tid = assertThreadId(threadId);
        const wantEvents = options.events ?? (options.onEvent !== undefined || this.#turnEventListeners.size > 0);
        const clientTurnId = crypto.randomUUID();
        const body = buildReviewBody(options, clientTurnId, wantEvents);
        if (signal?.aborted) throw new TurnCancelledError();
        if (signal && this.#reviewAttempts.size >= MAX_SIGNALLED_REVIEW_ATTEMPTS) {
            throw new NearcordError(
                'Too many unresolved review requests. Stop an outstanding review before starting another.',
                { code: 'too_many_requests' },
            );
        }
        const previousReview = this.reviewCleanup(tid);
        const delivery: RequestDelivery = { state: 'unsent' };
        const tracker = this.#trackReviewAttempt(tid, clientTurnId, delivery, signal);
        try {
            const res = await this.#transport.requestJsonStream(
                `/v1/threads/${tid}/review`,
                body,
                {
                    delivery,
                    ...(signal ? { signal } : {}),
                    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
                },
                (ev) => {
                    if (tracker.isRetired()) return;
                    previousReview?.();
                    try {
                        options.onEvent?.(ev);
                    } catch {
                        // Never allow user listener errors to break stream delivery.
                    }
                    this.emitTurnEvent(ev, tid);
                },
            );
            if (res.started !== true) {
                throw new NearcordError('Bridge did not confirm code review start.', {
                    code: 'invalid_response',
                });
            }
            previousReview?.();
            if (res.type === 'done') tracker.release();
            else tracker.retain();
            return res as unknown as ReviewResult;
        } catch (error) {
            if (error instanceof PairingRevokedError || delivery.state === 'rejected') tracker.release();
            else tracker.retain();
            throw error;
        } finally {
            if (!tracker.attempt.retained) tracker.release();
        }
    }

    async cancelReview(threadId: string, signal?: AbortSignal): Promise<void> {
        const tid = assertThreadId(threadId);
        const previous = this.reviewCleanup(tid);
        try {
            const res = await this.#transport.requestJson(
                `/v1/threads/${tid}/interrupt`,
                { reviewOnly: true },
                { timeoutMs: 5_000, ...(signal ? { signal } : {}) },
            );
            if (res.interrupted !== true) {
                throw new NearcordError('Bridge did not confirm review cancellation.', {
                    code: 'invalid_response',
                });
            }
        } catch (error) {
            if (error instanceof NearcordError && error.code === 'no_active_turn') previous?.();
            throw error;
        }
        previous?.();
    }

    async disconnect(): Promise<void> {
        this.#live.close();
        try {
            await this.#transport.requestJson('/v1/disconnect', {}, { timeoutMs: 5_000 });
        } catch {
            // Best-effort remote revoke; always clear local state.
        } finally {
            this.#grantedAccess = null;
            this.#canOpenOnComputer = false;
            this.close();
            await this.#onDisconnect();
        }
    }

    close(): void {
        this.#closed = true;
        this.#live.close();
        for (const attempt of this.#reviewAttempts) attempt.release();
        this.#transport.close();
    }
}
