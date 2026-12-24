import type { Attachment } from './attachments.ts';
import { validateAttachmentList } from './attachments.ts';
import { assertHarnessId, assertSafeText, checkedCodexInputItems, isValidVoiceId, utf8Encoder } from './encoding.ts';
import {
    AccessDeniedError,
    BridgeOfflineError,
    HarnessUnavailableError,
    InteractionExpiredError,
    InvalidInteractionResponseError,
    NearcordError,
    PairingRevokedError,
    TurnCancelledError,
    UnsupportedMediaTypeError,
} from './errors.ts';
import { assertAudioSdp, type LiveFunctionDefinition, type LiveFunctionResult } from './live.ts';
import type { MockLiveAudio } from './mock-audio.ts';
import { MockFiles, workspaceSeed, type MockWorkspaceFile, type MockWorkspaceFixture } from './mock-files.ts';
import { acceptsInteraction, canonicalEqual, mockInteraction } from './mock-interactions.ts';
import { MockLive, liveInactive, mockCatalog, voiceUnavailable, type MockLiveCallOptions } from './mock-live.ts';
import type { ConnectionState } from './relay-transport.ts';
import { buildCreateThreadBody, encodeTurnInput } from './session.ts';
import type { AccessLevel, BridgeBinding } from './storage.ts';
import { DEFAULT_ACCESS, parseAccessLevel, permitsAccess } from './storage.ts';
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
    ChatMessage,
    CodexInputItem,
    CodexInteraction,
    CodexProject,
    CodexTurnEvent,
    CreateThreadOptions,
    DownloadedImage,
    InteractionKind,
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
    WorkspaceFileEntry,
    WorkspaceFileList,
} from './types.ts';
import { sha256Hex, workspaceDigest, workspaceFile, workspaceListOptions, workspacePath } from './workspace-files.ts';

function mockTurnError(err: unknown) {
    return err instanceof NearcordError
        ? err
        : new NearcordError(err instanceof Error ? err.message : 'Mock turn failed.', {
              code: 'mock_error',
              cause: err,
          });
}

function assertMockHarness(harnessId: string | undefined): void {
    if (harnessId === undefined) return;
    if (assertHarnessId(harnessId) !== 'codex') {
        throw new HarnessUnavailableError();
    }
}

export interface MockTurnOutcome {
    readonly reply: string;
    readonly updatedFiles?: Readonly<Record<string, Uint8Array>>;
    readonly deletedPaths?: readonly string[];
    readonly events?: readonly CodexTurnEvent[];
}

export interface MockTurnContext {
    readonly turnId: string;
    readonly review: boolean;
    readonly reviewOptions?: ReviewOptions;
    readonly interactionResponses: Readonly<Record<string, InteractionResponse>>;
    readonly threadId: string;
    readonly threadAccess: AccessLevel;
    readonly request: SendRequest;
    readonly signal: AbortSignal;
    readonly steers: readonly SteerRequest[];
    readonly history: readonly ChatMessage[];
    readonly emitEvent: (event: CodexTurnEvent) => void;
    readonly askInteraction: (interaction: Omit<CodexInteraction, 'id' | 'expiresAt'>) => Promise<InteractionResponse>;
}

type MockReply = string | MockTurnOutcome;
type MockResponder = (ctx: MockTurnContext) => MockReply | Promise<MockReply>;
interface MockReview {
    readonly turnId: string;
    readonly options: ReviewOptions;
}

const workspaceMime = new Map(
    Object.entries({
        html: 'text/html',
        js: 'application/javascript',
        mjs: 'application/javascript',
        css: 'text/css',
        json: 'application/json',
        svg: 'image/svg+xml',
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        webp: 'image/webp',
        wav: 'audio/wav',
        mp3: 'audio/mpeg',
        ogg: 'audio/ogg',
        glb: 'model/gltf-binary',
        gltf: 'model/gltf+json',
        woff2: 'font/woff2',
        gif: 'image/gif',
        mp4: 'video/mp4',
        wasm: 'application/wasm',
        pdf: 'application/pdf',
        csv: 'text/csv',
        txt: 'text/plain',
        md: 'text/markdown',
    }),
);

function fileEntry(file: MockWorkspaceFile): WorkspaceFileEntry {
    const name = file.path.slice(file.path.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.');
    const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
    return {
        path: workspacePath(file.path),
        size: file.bytes.length,
        mtimeMs: file.mtimeMs ?? 0,
        mediaType: workspaceMime.get(extension) ?? 'application/octet-stream',
    };
}

function workspaceNotFound() {
    return new NearcordError('Workspace entry not found.', { code: 'not_found', status: 404 });
}

export interface MockNearcordSessionOptions {
    /** Audio-only fixture SDP. Pass null to simulate a runtime without Live. */
    readonly liveAnswerSdp?: string | null;
    /** Local speech handler or browser WebRTC responder for previews. Mutually exclusive with liveAnswerSdp. */
    readonly liveAudio?: (threadId: string, sessionId: string) => MockLiveAudio;
    /** Supplies the artifacts currently visible in this mock thread. Omitted mtimeMs defaults to zero. */
    readonly workspaceFiles?: MockWorkspaceFixture | Readonly<Record<string, Uint8Array>>;
    /** Acknowledge native reviews immediately and keep the thread busy until cancelled or finished. */
    readonly backgroundReviews?: boolean;
    readonly reply?: string;
    readonly acceptedMediaTypes?: readonly string[];
    readonly access?: AccessLevel;
    readonly deltaDelayMs?: number;
    readonly responder?: MockResponder;
}

interface MockThreadData {
    catalog?: readonly LiveFunctionDefinition[] | undefined;
    call?: MockLive;
    stopped?: MockLive;
    steers?: SteerRequest[];
    workspaceFiles?: MockFiles;
    queued: CodexInteraction[];
    id: string;
    title: string;
    access: AccessLevel;
    updatedAt: number;
    messages: ChatMessage[];
    images: Map<string, DownloadedImage>;
    pendingInteractions: Map<
        string,
        { interaction: CodexInteraction; resolve: (response: InteractionResponse) => void }
    >;
}

/**
 * In-memory mock session for UI development, automated tests, and App Store / Google Play Review Mode.
 */
export class MockNearcordSession implements NearcordSession {
    readonly binding: BridgeBinding = {
        bridgeId: '7EIfnxBKVAhY40-6cq-3y6N-tB5A7HcGzhD_geiUgf4',
        bridgePublicKey: 'ERERERERERERERERERERERERERERERERERERERERERE',
        relayUrl: 'wss://relay.nearcord.com/v2/client',
        lastLanEndpoint: null,
    };
    readonly canOpenOnComputer = false;

    readonly #live = new LiveCalls();
    readonly #answer: string | null;
    readonly #liveAudio: MockNearcordSessionOptions['liveAudio'];
    readonly #workspaceFiles: MockWorkspaceFixture;
    readonly #workspaceReads = new Set<{ access: AccessLevel; denied: boolean }>();
    readonly #acceptedMediaTypes: readonly string[];
    readonly #deltaDelayMs: number;
    readonly #responder: MockResponder;
    readonly #backgroundReviews: boolean;
    readonly #reviewTurns = new Set<string>();
    readonly #threads = new Map<string, MockThreadData>();
    readonly #activeTurns = new Map<string, AbortController>();
    readonly #reviews = new Map<string, { turnId: string; release: () => void }>();
    readonly #listeners = new Set<(state: ConnectionState) => void>();
    readonly #turnEventListeners = new Set<(event: CodexTurnEvent, threadId: string) => void>();
    #grantedAccess: AccessLevel | null;
    #state: ConnectionState = 'connected_relay';
    #nextThread = 1;
    #nextMsg = 1;
    #nextInteraction = 1;
    #currentVoice: string | null = 'maple';

    constructor(options: MockNearcordSessionOptions = {}) {
        if (options.liveAudio && options.liveAnswerSdp !== undefined)
            throw new TypeError('Choose liveAudio or liveAnswerSdp.');
        this.#liveAudio = options.liveAudio;
        this.#answer = options.liveAnswerSdp === undefined ? 'v=0\r\nm=audio 9 RTP/AVP 0\r\n' : options.liveAnswerSdp;
        if (this.#answer !== null) assertAudioSdp(this.#answer);
        this.#workspaceFiles =
            typeof options.workspaceFiles === 'function'
                ? options.workspaceFiles
                : workspaceSeed(options.workspaceFiles ?? {});
        this.#backgroundReviews = options.backgroundReviews ?? false;
        this.#grantedAccess = options.access ? parseAccessLevel(options.access) : DEFAULT_ACCESS;
        this.#acceptedMediaTypes = options.acceptedMediaTypes ?? [
            'image/jpeg',
            'image/png',
            'image/webp',
            'audio/wav',
            'audio/mpeg',
            'audio/ogg',
            'audio/mp4',
            'audio/m4a',
            'application/pdf',
            'text/plain',
            'text/csv',
            'application/json',
        ];
        this.#deltaDelayMs = options.deltaDelayMs ?? 0;
        this.#responder =
            options.responder ??
            (({ request, review }) => {
                if (request.outputSchema) {
                    throw new NearcordError('Set a mock responder for outputSchema.', {
                        code: 'mock_fixture_required',
                    });
                }
                if (options.reply !== undefined || review) return options.reply ?? 'Hello from Nearcord!';
                const attachNote = request.attachments?.length
                    ? ` [${request.attachments.map((a) => a.mediaType).join(', ')}]`
                    : '';
                return `Demo reply: ${request.text ?? ''}${attachNote}`.trim();
            });
    }

    get connectionState(): ConnectionState {
        return this.#state;
    }

    get grantedAccess(): AccessLevel | null {
        return this.#grantedAccess;
    }

    onConnectionState(listener: (state: ConnectionState) => void): () => void {
        this.#listeners.add(listener);
        listener(this.#state);
        return () => {
            this.#listeners.delete(listener);
        };
    }

    onTurnEvent(listener: (event: CodexTurnEvent, threadId: string) => void): () => void {
        this.#turnEventListeners.add(listener);
        return () => {
            this.#turnEventListeners.delete(listener);
        };
    }

    #setState(next: ConnectionState): void {
        if (this.#state === next) return;
        this.#state = next;
        for (const listener of Array.from(this.#listeners)) {
            try {
                listener(next);
            } catch {
                /* An observer cannot stop cleanup. */
            }
        }
    }

    #requireAccess(required: AccessLevel): void {
        if (this.#state === 'disconnected') throw new PairingRevokedError();
        if (this.#state !== 'connected_relay' && this.#state !== 'connected_lan') throw new BridgeOfflineError();
        if (!this.#grantedAccess || !permitsAccess(this.#grantedAccess, required)) {
            throw new AccessDeniedError();
        }
    }

    async capabilities(): Promise<BridgeCapabilities> {
        this.#requireAccess('chat');
        return {
            protocolVersion: 2,
            bridgeVersion: '0.11.2-mock',
            defaultHarness: 'codex',
            harnesses: [
                {
                    id: 'codex',
                    name: 'Codex (Mock)',
                    enabled: true,
                    status: 'ready',
                    capabilities: {
                        streaming: true,
                        acceptedMediaTypes: [...this.#acceptedMediaTypes],
                        structuredOutput: true,
                        voiceLive: this.#answer !== null,
                        liveFunctions: this.#answer !== null,
                        liveSpeech: this.#answer !== null,
                        liveTransport: this.#answer === null ? 'none' : 'openai-webrtc-sdp',
                        interactiveAgent: true,
                        turnEvents: true,
                        maxAccess: 'full_agent',
                    },
                },
                {
                    id: 'antigravity',
                    name: 'Antigravity',
                    enabled: false,
                    status: 'coming_soon',
                    capabilities: {
                        streaming: false,
                        acceptedMediaTypes: [],
                        structuredOutput: false,
                        voiceLive: false,
                        liveFunctions: false,
                        liveSpeech: false,
                        liveTransport: 'none',
                        interactiveAgent: false,
                        turnEvents: false,
                        maxAccess: null,
                    },
                },
            ],
        };
    }

    async verifyPairing(): Promise<PairingStatus> {
        return this.#state === 'disconnected'
            ? 'revoked'
            : this.#state === 'connected_relay' || this.#state === 'connected_lan'
              ? 'connected'
              : 'offline';
    }

    async requestAccess(access: AccessLevel, options: AccessChangeOptions = {}): Promise<AccessLevel> {
        if (options.signal?.aborted) throw new TurnCancelledError();
        if (this.#state === 'disconnected') throw new PairingRevokedError();
        const next = parseAccessLevel(access);
        this.#requireAccess('chat');
        if (this.#grantedAccess && !permitsAccess(this.#grantedAccess, next)) await options.onSasCode?.('123-456');
        if (options.signal?.aborted) throw new TurnCancelledError();
        this.#requireAccess('chat');
        this.#grantedAccess = next;
        for (const data of this.#threads.values()) {
            if (!permitsAccess(next, data.access)) {
                this.#retireCall(data);
                data.queued.length = 0;
            }
        }
        if (this.#grantedAccess !== 'full_agent') {
            for (const review of this.#reviews.values()) review.release();
        }
        for (const [id, controller] of this.#activeTurns) {
            const thread = this.#threads.get(id);
            if (thread && !permitsAccess(this.#grantedAccess, thread.access)) controller.abort();
        }
        for (const read of this.#workspaceReads) {
            if (!permitsAccess(this.#grantedAccess, read.access)) read.denied = true;
        }
        return this.#grantedAccess;
    }

    async models(harnessId?: string): Promise<ModelCatalog> {
        assertMockHarness(harnessId);
        this.#requireAccess('chat');
        return {
            models: [
                {
                    id: 'gpt-5-codex',
                    displayName: 'GPT-5 Codex (Mock)',
                    isDefault: true,
                    defaultReasoningEffort: 'medium',
                    supportedReasoningEfforts: ['low', 'medium', 'high'],
                    inputModalities: ['text', 'image', 'audio'],
                },
            ],
            defaults: { model: 'gpt-5-codex', effort: 'medium' },
        };
    }

    async voices(harnessId?: string): Promise<VoiceCatalog> {
        assertMockHarness(harnessId);
        this.#requireAccess('chat');
        return {
            voices: [
                { voice: 'maple', name: 'Maple' },
                { voice: 'juniper', name: 'Juniper' },
            ],
            currentVoice: this.#currentVoice,
        };
    }

    async selectVoice(voice: string, harnessId?: string): Promise<void> {
        if (!isValidVoiceId(voice)) throw new TypeError(`Invalid voice: "${String(voice)}"`);
        assertMockHarness(harnessId);
        this.#requireAccess('chat');
        if (voice !== 'maple' && voice !== 'juniper')
            throw new NearcordError('Unknown voice.', { code: 'invalid_voice', status: 400 });
        this.#currentVoice = voice;
    }

    async listProjects(harnessId?: string): Promise<CodexProject[]> {
        assertMockHarness(harnessId);
        this.#requireAccess('full_agent');
        return [{ id: 'mock-project', name: 'Mock Project', roots: ['/mock/workspace'] }];
    }

    async collaborationModes(harnessId?: string): Promise<Record<string, unknown>[]> {
        assertMockHarness(harnessId);
        this.#requireAccess('chat');
        return [{ name: 'plan', mode: 'plan' }];
    }

    async skills(harnessId?: string): Promise<Record<string, unknown>[]> {
        assertMockHarness(harnessId);
        this.#requireAccess('full_agent');
        return [];
    }

    async listThreads(_cursor?: string, harnessId?: string): Promise<ThreadListPage> {
        assertMockHarness(harnessId);
        this.#requireAccess('chat');
        return {
            chats: [...this.#threads.values()].map((t) => ({
                id: t.id,
                title: t.title,
                updatedAt: t.updatedAt,
            })),
            nextCursor: null,
        };
    }

    async createThread(options: CreateThreadOptions = {}): Promise<NearcordThread> {
        assertMockHarness(options.harnessId);
        const catalog = mockCatalog(buildCreateThreadBody(options).liveFunctions);
        if (this.#answer === null && (catalog || options.mode === 'voice')) voiceUnavailable();
        const title = options.title !== undefined ? assertThreadTitle(options.title) : 'Demo conversation';
        const requested = options.access ? parseAccessLevel(options.access) : (this.#grantedAccess ?? 'chat');
        this.#requireAccess(requested);
        if (options.cwd !== undefined && requested !== 'full_agent') {
            throw new AccessDeniedError();
        }
        const id = `mock-thread-${this.#nextThread++}`;
        this.#threads.set(id, {
            workspaceFiles: new MockFiles(this.#workspaceFiles),
            catalog,
            id,
            title,
            access: requested,
            updatedAt: Date.now(),
            messages: [],
            images: new Map(),
            queued: [],
            pendingInteractions: new Map(),
        });
        return this.openThread(id, requested);
    }

    #getOrCreateThread(threadId: string, access?: AccessLevel): MockThreadData {
        let data = this.#threads.get(threadId);
        if (!data) {
            data = {
                id: threadId,
                title: 'Demo conversation',
                access: access ?? this.#grantedAccess ?? 'chat',
                updatedAt: Date.now(),
                messages: [],
                images: new Map(),
                queued: [],
                pendingInteractions: new Map(),
            };
            this.#threads.set(threadId, data);
        }
        return data;
    }

    /** Queue a native approval on the next full-agent turn. No decision is fabricated. */
    enqueueInteraction(threadId: string, kind: InteractionKind, data: Record<string, unknown>): string {
        const thread = this.#threads.get(assertThreadId(threadId));
        if (!thread?.workspaceFiles) throw workspaceNotFound();
        this.#requireAccess('full_agent');
        if (thread.access !== 'full_agent') throw new AccessDeniedError();
        this.#checkIdle(threadId);
        if (thread.queued.length >= 16)
            throw new NearcordError('Approval queue full.', { code: 'thread_busy', status: 409 });
        const id = crypto.randomUUID();
        thread.queued.push(mockInteraction({ id, kind, data, turnId: '', expiresAt: 0 }));
        return id;
    }

    async pendingInteractions(
        threadId: string,
        options?: AbortSignal | PendingInteractionsOptions,
    ): Promise<CodexInteraction[]> {
        const signal = options && 'aborted' in options ? options : options?.signal;
        if (signal?.aborted) throw new TurnCancelledError();
        const data = this.#getOrCreateThread(threadId);
        if (data.access !== 'full_agent') throw new AccessDeniedError();
        this.#requireAccess('full_agent');
        const id =
            options && typeof options === 'object' && !('aborted' in options)
                ? (options as PendingInteractionsOptions).id
                : undefined;
        if (id !== undefined) {
            const match = data.pendingInteractions.get(id);
            return match ? [structuredClone(match.interaction)] : [];
        }
        return [...data.pendingInteractions.values()].map((e) => structuredClone(e.interaction));
    }

    async respondInteraction(threadId: string, id: string, response: InteractionResponse): Promise<void> {
        const data = this.#getOrCreateThread(threadId);
        if (data.access !== 'full_agent') throw new AccessDeniedError();
        this.#requireAccess('full_agent');
        const payload = assertPlainRecord(response, 'response');
        if (Object.keys(payload).length === 0 || 'id' in payload) {
            throw new TypeError('Interaction response must be a non-empty object without an "id" field.');
        }
        const entry = data.pendingInteractions.get(id);
        if (!entry || entry.interaction.expiresAt <= Date.now()) throw new InteractionExpiredError();
        if (!acceptsInteraction(entry.interaction, payload)) throw new InvalidInteractionResponseError();
        data.pendingInteractions.delete(id);
        entry.resolve(structuredClone(response));
    }

    async steerTurn(threadId: string, request: SteerRequest): Promise<void> {
        const data = this.#getOrCreateThread(threadId);
        this.#requireAccess(data.access);
        if (checkedCodexInputItems(request.inputItems).length && data.access !== 'full_agent') {
            throw new AccessDeniedError();
        }
        if (!this.#activeTurns.has(threadId) || !data.steers) {
            throw new NearcordError('No active turn.', { code: 'no_active_turn', status: 409 });
        }
        encodeTurnInput(request);
        for (const att of request.attachments ?? []) {
            if (!this.#acceptedMediaTypes.includes(att.mediaType)) throw new UnsupportedMediaTypeError(att.mediaType);
        }
        data.steers.push({ ...request });
    }

    async compactThread(threadId: string): Promise<void> {
        this.#requireAccess(this.#getOrCreateThread(threadId).access);
    }

    async startReview(threadId: string, options: ReviewOptions = {}, signal?: AbortSignal): Promise<ReviewResult> {
        assertThreadId(threadId);
        const turnId = crypto.randomUUID();
        const events = options.events ?? (options.onEvent !== undefined || this.#turnEventListeners.size > 0);
        buildReviewBody(options, turnId, events);
        if (signal?.aborted) throw new TurnCancelledError();
        this.#requireAccess('full_agent');
        const data = this.#getOrCreateThread(threadId);
        if (data.access !== 'full_agent') throw new AccessDeniedError();
        const request: SendRequest = {
            stream: false,
            events,
            ...(signal && { signal }),
            ...(options.onEvent && { onEvent: options.onEvent }),
        };
        const reply = await this.#sendOnThread(threadId, data.access, request, { turnId, options }).result();
        return {
            started: true,
            reviewThreadId: threadId,
            turnId,
            ...(!this.#backgroundReviews && { type: 'done', reply }),
        };
    }

    #holdReview(threadId: string, turnId: string, signal?: AbortSignal) {
        const release = () => {
            if (this.#reviews.get(threadId)?.turnId !== turnId) return;
            this.#reviews.delete(threadId);
            signal?.removeEventListener('abort', release);
        };
        this.#reviews.set(threadId, { turnId, release });
        signal?.addEventListener('abort', release, { once: true });
    }

    /** Simulate the native terminal event. A late completion cannot release a newer review. */
    finishReview(threadId: string, turnId: string): boolean {
        const review = this.#reviews.get(threadId);
        if (!review || review.turnId !== turnId) return false;
        review.release();
        return true;
    }

    async cancelReview(threadId: string, signal?: AbortSignal): Promise<void> {
        assertThreadId(threadId);
        if (signal?.aborted) throw new TurnCancelledError();
        this.#requireAccess('full_agent');
        if (this.#reviewTurns.has(threadId)) {
            this.#activeTurns.get(threadId)?.abort();
            return;
        }
        const review = this.#reviews.get(threadId);
        if (!review) throw new NearcordError('No active review.', { code: 'no_active_turn', status: 409 });
        review.release();
    }

    #checkIdle(threadId: string) {
        if (this.#activeTurns.has(threadId) || this.#reviews.has(threadId) || this.#threads.get(threadId)?.call) {
            throw new NearcordError('Thread busy.', { code: 'thread_busy', status: 409 });
        }
    }

    #workspaceThread(threadId: string, signal?: AbortSignal) {
        if (signal?.aborted) throw new TurnCancelledError();
        if (this.#state === 'disconnected') throw new PairingRevokedError();
        const data = this.#threads.get(threadId);
        // openThread() can create placeholders for demo history. Only a created thread owns a workspace.
        if (!data?.workspaceFiles) throw workspaceNotFound();
        if (data.access === 'chat') throw new AccessDeniedError();
        this.#requireAccess(data.access);
        return { access: data.access, files: data.workspaceFiles };
    }

    setWorkspaceFile(threadId: string, path: string, bytes: Uint8Array | null): void {
        const { files } = this.#workspaceThread(threadId);
        const commit = bytes === null ? files.prepare({}, [path]) : files.prepare({ [path]: bytes }, []);
        commit();
    }

    readMockWorkspaceFiles(threadId: string): Readonly<Record<string, Uint8Array>> {
        const { files } = this.#workspaceThread(threadId);
        return Object.fromEntries(files.entries(threadId).map(({ path, bytes }) => [path, new Uint8Array(bytes)]));
    }

    #prepareFiles(threadId: string, outcome: MockTurnOutcome) {
        const { updatedFiles = {}, deletedPaths = [] } = outcome;
        if (!Object.keys(updatedFiles).length && !deletedPaths.length) return undefined;
        return this.#workspaceThread(threadId).files.prepare(updatedFiles, deletedPaths);
    }

    #checkWorkspaceCapacity(): void {
        if (this.#workspaceReads.size >= 4) {
            throw new NearcordError('Workspace file reads are busy.', { code: 'busy', status: 429 });
        }
    }

    #listFiles(id: string, options?: ListWorkspaceFilesOptions, signal?: AbortSignal): WorkspaceFileList {
        const { prefix = '', includeHidden = false, limit = 500 } = workspaceListOptions(options);
        const thread = this.#workspaceThread(id, signal);
        this.#checkWorkspaceCapacity();
        const directory = prefix ? `${prefix}/` : '';
        const entries = thread.files.entries(id).filter((file) => file.path.startsWith(directory));
        if (prefix && !entries.length) throw workspaceNotFound();
        entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        const files: WorkspaceFileEntry[] = [];
        let truncated = false;
        let size = utf8Encoder.encode('{"files":[],"truncated":false}').length;
        for (const file of entries) {
            const parts = file.path.slice(directory.length).split('/');
            if (!includeHidden && parts.some((name) => name.startsWith('.'))) continue;
            if (parts.slice(0, -1).some((name) => name === '.git' || name === 'node_modules')) continue;
            if (parts.length > 16) {
                truncated = true;
                continue;
            }
            const entry = fileEntry(file);
            size += utf8Encoder.encode(JSON.stringify(entry)).length + (files.length ? 1 : 0);
            if (files.length === limit || size > 2 * 1024 * 1024) {
                truncated = true;
                break;
            }
            files.push(entry);
        }
        return { files, truncated };
    }

    #readFile(id: string, path: string, digest: undefined, signal?: AbortSignal): Promise<WorkspaceFile>;
    #readFile(id: string, path: string, digest: string, signal?: AbortSignal): Promise<WorkspaceFile | null>;
    async #readFile(
        id: string,
        path: string,
        digest: string | undefined,
        signal?: AbortSignal,
    ): Promise<WorkspaceFile | null> {
        workspacePath(path);
        const thread = this.#workspaceThread(id, signal);
        this.#checkWorkspaceCapacity();
        const file = thread.files.entries(id).find((item) => item.path === path);
        if (!file) throw workspaceNotFound();
        const entry = fileEntry(file);
        if (entry.size > 8 * 1024 * 1024) {
            throw new NearcordError('Workspace file exceeds 8 MiB.', { code: 'file_too_large', status: 413 });
        }
        const bytes = new Uint8Array(file.bytes);
        const read = { access: thread.access, denied: false };
        this.#workspaceReads.add(read);
        try {
            const sha256 = await sha256Hex(bytes);
            this.#workspaceThread(id, signal);
            if (read.denied) throw new AccessDeniedError();
            return sha256 === digest ? null : workspaceFile(entry, sha256, bytes);
        } finally {
            this.#workspaceReads.delete(read);
        }
    }

    #createInteractionAsker(
        data: MockThreadData,
        controller: AbortController,
        isSettled: () => boolean,
        cleanupOffers: Set<() => void>,
        emitEvent: (ev: CodexTurnEvent) => void,
    ) {
        return (offer: Omit<CodexInteraction, 'id' | 'expiresAt'>, queuedId?: string) => {
            if (isSettled() || controller.signal.aborted) return Promise.reject(new TurnCancelledError());
            if (data.access !== 'full_agent') return Promise.reject(new AccessDeniedError());
            const id = queuedId ?? `00000000-0000-4000-8000-${String(this.#nextInteraction++).padStart(12, '0')}`;
            const interaction = mockInteraction({ ...offer, id, expiresAt: Date.now() + 300_000 });
            return new Promise<InteractionResponse>((resolve, reject) => {
                const finish = (reason: 'answered' | 'expired' | 'cancelled', response?: InteractionResponse) => {
                    clearTimeout(timer);
                    cleanupOffers.delete(cancel);
                    data.pendingInteractions.delete(id);
                    emitEvent({ type: 'interaction_resolved', id, reason });
                    if (response !== undefined) resolve(response);
                    else reject(reason === 'expired' ? new InteractionExpiredError() : new TurnCancelledError());
                };
                const cancel = () => finish('cancelled');
                const timer = setTimeout(() => finish('expired'), 300_000);
                cleanupOffers.add(cancel);
                data.pendingInteractions.set(id, { interaction, resolve: (resp) => finish('answered', resp) });
                emitEvent({ type: 'interaction_requested', interaction: structuredClone(interaction) });
            });
        };
    }

    #validateMockInput(
        data: MockThreadData,
        request: SendRequest,
        inputItems: readonly CodexInputItem[],
        attachments: readonly Attachment[],
    ) {
        if ((request.collaborationMode !== undefined || inputItems.length) && data.access !== 'full_agent') {
            throw new AccessDeniedError();
        }
        for (const att of attachments) {
            if (!this.#acceptedMediaTypes.includes(att.mediaType)) {
                throw new UnsupportedMediaTypeError(att.mediaType);
            }
        }
    }

    #prepareInput(text: string, inputItems: CodexInputItem[], attachments: readonly Attachment[]) {
        const images = new Map<string, DownloadedImage>();
        const imageIds: string[] = [];
        let audioCount = 0;
        for (const attachment of attachments) {
            const { mediaType } = attachment;
            if (mediaType === 'image/jpeg' || mediaType === 'image/png' || mediaType === 'image/webp') {
                const extension = mediaType === 'image/jpeg' ? 'jpg' : mediaType.slice(6);
                const key = `${crypto.randomUUID()}.${extension}`;
                images.set(key, { mediaType, data: attachment.toWireObject().data });
                imageIds.push(key);
            } else if (mediaType.startsWith('audio/')) audioCount++;
        }
        const message: ChatMessage = {
            id: `m-${this.#nextMsg++}`,
            role: 'user',
            text,
            ...(inputItems.length && { inputItems }),
            ...(imageIds.length && { imageIds, imageCount: imageIds.length }),
            ...(audioCount && { audioCount }),
        };
        return { message, images };
    }

    async #deliverMockReply(
        reply: string,
        request: SendRequest,
        controller: AbortController,
        cancellation: Promise<never>,
        push: (ev: { readonly type: 'delta'; readonly text: string }) => void,
        onMessage: (text: string) => void,
    ): Promise<void> {
        const words = reply.split(/(\s+)/);
        for (const chunk of words) {
            if (controller.signal.aborted) throw new TurnCancelledError();
            if (this.#deltaDelayMs > 0) {
                await Promise.race([cancellation, new Promise((r) => setTimeout(r, this.#deltaDelayMs))]);
            }
            if (chunk.length > 0 && (request.stream ?? request.outputSchema === undefined)) {
                push({ type: 'delta', text: chunk });
                onMessage(chunk);
            }
        }
    }

    #sendOnThread(
        threadId: string,
        access: AccessLevel | undefined,
        request: SendRequest,
        review?: MockReview,
    ): TurnHandle {
        const text = request.text ?? '';
        assertSafeText(text, 16_384, true);
        if (request.outputSchema !== undefined) assertPlainRecord(request.outputSchema, 'outputSchema');
        const inputItems: CodexInputItem[] = checkedCodexInputItems(request.inputItems);
        const attachments: Attachment[] = request.attachments ? validateAttachmentList(request.attachments) : [];
        if (!review && !text.trim() && attachments.length === 0 && inputItems.length === 0) {
            throw new TypeError('Turn must include text, attachments, or input items.');
        }

        const controller = new AbortController();
        let settled = false;
        const onAbort = () => {
            if (!settled) controller.abort();
        };
        request.signal?.addEventListener('abort', onAbort, { once: true });
        if (request.signal?.aborted) controller.abort();
        const channel = createTurnEventChannel();
        const { push } = channel;

        const emitEvent = (ev: CodexTurnEvent) => {
            if (settled) return;
            const lifecycle = ev.type === 'interaction_requested' || ev.type === 'interaction_resolved';
            const wantsEvents =
                request.events ??
                ((request.stream ?? request.outputSchema === undefined) ||
                    Boolean(request.onEvent) ||
                    this.#turnEventListeners.size > 0);
            if (!lifecycle && !wantsEvents) return;
            push(ev);
            try {
                request.onEvent?.(ev);
            } catch {
                // Listener failure does not interrupt the turn.
            }
            const snapshot = Array.from(this.#turnEventListeners);
            for (const listener of snapshot) {
                try {
                    listener(ev, threadId);
                } catch {
                    // Ignore.
                }
            }
        };

        const cleanupOffers = new Set<() => void>();
        let rejectCancellation!: (reason: Error) => void;
        const cancellation = new Promise<never>((_, reject) => {
            rejectCancellation = reject;
        });
        const stop = () => {
            for (const cancel of cleanupOffers) cancel();
            rejectCancellation(new TurnCancelledError());
        };
        cancellation.catch(() => {});
        controller.signal.addEventListener('abort', stop, { once: true });

        const finish = async (
            data: MockThreadData,
            input: { message: ChatMessage; images: Map<string, DownloadedImage> } | undefined,
            value: MockReply,
        ) => {
            const outcome: MockTurnOutcome = typeof value === 'string' ? { reply: value } : value;
            const { reply } = outcome;
            checkReplySize(reply);
            if (request.outputSchema !== undefined) {
                try {
                    JSON.parse(reply);
                } catch (cause) {
                    throw new NearcordError('Mock structured reply was not valid JSON.', {
                        code: 'invalid_structured_output',
                        cause,
                    });
                }
            }
            const commit = this.#prepareFiles(threadId, outcome);
            for (const event of outcome.events ?? []) {
                if (controller.signal.aborted) throw new TurnCancelledError();
                emitEvent(structuredClone(event));
            }
            const itemId = `m-${this.#nextMsg++}`;
            if (input)
                await this.#deliverMockReply(reply, request, controller, cancellation, push, (delta) =>
                    emitEvent({ type: 'message_delta', itemId, delta }),
                );
            if (controller.signal.aborted) throw new TurnCancelledError();
            this.#requireAccess(data.access);
            commit?.();
            if (input) {
                for (const [key, image] of input.images) data.images.set(key, image);
                data.messages.push(input.message, { id: itemId, role: 'assistant', text: reply });
                data.updatedAt = Date.now();
            }
            return reply;
        };

        const run = (async (): Promise<string> => {
            try {
                const data = this.#getOrCreateThread(threadId, access);
                this.#requireAccess(data.access);
                this.#checkIdle(threadId);
                this.#activeTurns.set(threadId, controller);
                if (review) this.#reviewTurns.add(threadId);
                data.steers = [];
                this.#validateMockInput(data, request, inputItems, attachments);
                if (controller.signal.aborted) throw new TurnCancelledError();

                const turnId = review?.turnId ?? crypto.randomUUID();
                emitEvent({ type: 'turn_started', turnId });
                const input = review ? undefined : this.#prepareInput(text, inputItems, attachments);
                const askInteraction = this.#createInteractionAsker(
                    data,
                    controller,
                    () => settled,
                    cleanupOffers,
                    emitEvent,
                );
                const queued = data.queued.splice(0);
                const interactionResponses: Record<string, InteractionResponse> = {};
                if (queued.length) {
                    const responses = await Promise.all(
                        queued.map((offer) => askInteraction({ ...offer, turnId }, offer.id)),
                    );
                    queued.forEach(({ id }, index) => {
                        interactionResponses[id] = { ...responses[index], id };
                    });
                }
                if (controller.signal.aborted) throw new TurnCancelledError();
                if (review && this.#backgroundReviews) {
                    this.#holdReview(threadId, turnId, request.signal);
                    settled = true;
                    push({ type: 'done', reply: '' });
                    return '';
                }
                const value = await Promise.race([
                    cancellation,
                    this.#responder({
                        threadId,
                        threadAccess: data.access,
                        turnId,
                        review: !!review,
                        ...(review && { reviewOptions: review.options }),
                        interactionResponses,
                        request,
                        signal: controller.signal,
                        steers: data.steers,
                        history: structuredClone(input ? [...data.messages, input.message] : data.messages),
                        emitEvent,
                        askInteraction,
                    }),
                ]);
                if (controller.signal.aborted) throw new TurnCancelledError();
                const reply = await finish(data, input, value);
                settled = true;
                push({ type: 'done', reply });
                return reply;
            } catch (err) {
                settled = true;
                const mapped = mockTurnError(err);
                push({ type: 'error', error: mapped });
                throw mapped;
            } finally {
                settled = true;
                if (this.#activeTurns.get(threadId) === controller) {
                    this.#activeTurns.delete(threadId);
                    this.#reviewTurns.delete(threadId);
                    const thread = this.#threads.get(threadId);
                    if (thread) delete thread.steers;
                }
                for (const cancel of cleanupOffers) cancel();
                controller.signal.removeEventListener('abort', stop);
                request.signal?.removeEventListener('abort', onAbort);
            }
        })();
        run.catch(() => {});

        return {
            events: channel.iterable,
            result: () => {
                channel.resultRequested();
                return run;
            },
            cancel: async () => onAbort(),
            steer: async (req) => {
                if (controller.signal.aborted || this.#activeTurns.get(threadId) !== controller) {
                    throw new NearcordError('This turn is no longer active.', { code: 'no_active_turn', status: 409 });
                }
                await this.steerTurn(threadId, req);
            },
        };
    }

    #retireCall(data: MockThreadData) {
        this.#live.retire(data.id);
        if (data.call) {
            data.call.stop();
            data.stopped = data.call;
            delete data.call;
        }
    }

    /** Exercise an offline peer and recovery without a real WebSocket. Disconnect is terminal. */
    setConnectionState(state: ConnectionState) {
        if (this.#state === 'disconnected') throw new PairingRevokedError();
        if (state === 'disconnected') return this.close();
        if (state !== 'connected_relay' && state !== 'connected_lan') {
            for (const data of this.#threads.values()) this.#retireCall(data);
            for (const controller of this.#activeTurns.values()) controller.abort();
        }
        this.#setState(state);
    }

    /** Submit a native function request to the active mock call and return its request id. */
    enqueueLiveFunctionCall(
        threadId: string,
        name: string,
        args: Readonly<Record<string, string>> = {},
        options: MockLiveCallOptions = {},
    ): string {
        const data = this.#threads.get(threadId);
        if (!data?.call) liveInactive();
        this.#requireAccess(data.access);
        return data.call.enqueue(name, args, options);
    }

    #observedLive(threadId: string): MockLive | undefined {
        const data = this.#threads.get(threadId);
        if (!data) return undefined;
        this.#requireAccess(data.access);
        return data.call ?? data.stopped;
    }

    spokenLivePhrases(threadId: string): string[] {
        return (
            this.#observedLive(threadId)
                ?.lines.filter((line) => line.role === 'assistant')
                .map((line) => line.text) ?? []
        );
    }

    steeredLiveTexts(threadId: string): string[] {
        return this.#observedLive(threadId)?.corrections.slice() ?? [];
    }

    liveFunctionResult(threadId: string, requestId: string): LiveFunctionResult | undefined {
        return this.#observedLive(threadId)?.result(requestId);
    }

    async #startMockVoice(data: MockThreadData, body: Record<string, unknown>, signal?: AbortSignal) {
        this.#checkIdle(data.id);
        const catalog = mockCatalog(body.liveFunctions);
        if (catalog && !canonicalEqual(catalog, data.catalog)) {
            throw new NearcordError('Live function catalog differs from the thread.', {
                code: 'live_catalog_mismatch',
                status: 409,
            });
        }
        const call = new MockLive(String(body.sessionId), catalog);
        data.call = call;
        delete data.stopped;
        try {
            if (!this.#liveAudio) return { sdp: this.#answer };
            const fixture = this.#liveAudio(data.id, call.id);
            const sdp = (await call.connectAudio(fixture, String(body.sdp), signal)) ?? this.#answer;
            if (signal?.aborted) throw new TurnCancelledError();
            if (data.call !== call) liveInactive();
            return { sdp };
        } catch (error) {
            call.stop();
            if (data.call === call) delete data.call;
            throw error;
        }
    }

    #voiceThread(id: string) {
        return new ThreadLive(
            id,
            {
                requestJson: async (path, body = {}, options = {}) => {
                    if (options.signal?.aborted) throw new TurnCancelledError();
                    if (this.#answer === null) voiceUnavailable();
                    const data = this.#threads.get(id);
                    if (!data?.workspaceFiles)
                        throw new NearcordError('Thread not found.', { code: 'not_found', status: 404 });
                    this.#requireAccess(data.access);
                    const action = path.slice(`/v1/threads/${id}/live/`.length);
                    if (!action) return this.#startMockVoice(data, body, options.signal);
                    if (action === 'stop') {
                        const call = data.call ?? data.stopped;
                        if (!call || call.id !== body.sessionId) liveInactive();
                        data.stopped = call;
                        delete data.call;
                        return call.stop();
                    }
                    if (!data.call) liveInactive();
                    return data.call.rpc(action, body, options.signal);
                },
            },
            this.#live,
        );
    }

    openThread(threadId: string, access?: AccessLevel): NearcordThread {
        assertThreadId(threadId);
        const voice = this.#voiceThread(threadId);
        const getAccess = () => this.#threads.get(threadId)?.access ?? access;
        return {
            id: threadId,
            get access(): AccessLevel | undefined {
                return getAccess();
            },
            history: async (): Promise<ChatHistoryPage> => {
                this.#requireAccess('chat');
                const data = this.#getOrCreateThread(threadId, access);
                return {
                    messages: structuredClone(data.messages),
                    nextCursor: null,
                    access: data.access,
                };
            },
            rename: async (title: string): Promise<void> => {
                this.#requireAccess('chat');
                this.#getOrCreateThread(threadId, access).title = assertThreadTitle(title);
            },
            archive: async (): Promise<void> => {
                this.#requireAccess('chat');
                const data = this.#threads.get(threadId);
                if (data) this.#retireCall(data);
                this.#activeTurns.get(threadId)?.abort();
                this.#reviews.get(threadId)?.release();
                this.#threads.delete(threadId);
            },
            listWorkspaceFiles: async (options, signal) => this.#listFiles(threadId, options, signal),
            readWorkspaceFile: (path, signal) => this.#readFile(threadId, path, undefined, signal),
            readWorkspaceFileIfChanged: async (path, digest, signal) =>
                this.#readFile(threadId, path, workspaceDigest(digest), signal),
            readImage: async (imageId, signal): Promise<DownloadedImage> => {
                if (signal?.aborted) throw new TurnCancelledError();
                const data = this.#getOrCreateThread(threadId, access);
                this.#requireAccess(data.access);
                const image = data.images.get(imageId);
                if (!image) throw new NearcordError('Image not found.', { code: 'not_found', status: 404 });
                return { ...image };
            },
            openOnComputer: async (): Promise<void> => {
                this.#requireAccess('chat');
                throw new NearcordError('No paired computer.', { code: 'open_unavailable', status: 501 });
            },
            startLive: voice.startLive.bind(voice),
            appendLiveText: voice.appendLiveText.bind(voice),
            speakLive: voice.speakLive.bind(voice),
            nextLiveFunction: voice.nextLiveFunction.bind(voice),
            liveFunctionDiagnostics: voice.liveFunctionDiagnostics.bind(voice),
            stopLive: voice.stopLive.bind(voice),
            pendingInteractions: (opts) => this.pendingInteractions(threadId, opts),
            respondInteraction: (id, response) => this.respondInteraction(threadId, id, response),
            steer: (req) => this.steerTurn(threadId, req),
            compact: () => this.compactThread(threadId),
            startReview: (opts, signal) => this.startReview(threadId, opts, signal),
            cancelReview: (signal) => this.cancelReview(threadId, signal),
            send: (request: SendRequest): TurnHandle => this.#sendOnThread(threadId, access, request),
            sendStructured: async <T = unknown>(request: SendStructuredRequest): Promise<T> => {
                assertPlainRecord(request.outputSchema, 'outputSchema');
                const handle = this.#sendOnThread(threadId, access, {
                    ...request,
                    stream: false,
                });
                const raw = await handle.result();
                try {
                    return JSON.parse(raw) as T;
                } catch (cause) {
                    throw new NearcordError('Bridge structured reply was not valid JSON.', {
                        code: 'invalid_structured_output',
                        cause,
                    });
                }
            },
        };
    }

    async disconnect(): Promise<void> {
        this.#grantedAccess = null;
        this.close();
    }

    close(): void {
        this.#live.close();
        for (const data of this.#threads.values()) this.#retireCall(data);
        for (const review of this.#reviews.values()) review.release();
        for (const controller of this.#activeTurns.values()) controller.abort();
        this.#setState('disconnected');
    }
}
