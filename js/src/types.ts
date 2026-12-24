import type { Attachment } from './attachments.ts';
import type { NearcordError } from './errors.ts';
import type { LanAdapter } from './lan.ts';
import type {
    LiveFunctionCall,
    LiveFunctionDiagnostics,
    LiveStartOptions,
    LiveTextRole,
    LiveTranscriptLine,
} from './live.ts';
import type { ConnectionState, WebSocketAuthMode, WebSocketFactory } from './relay-transport.ts';
import type { AccessLevel, BridgeBinding, NearcordStorage } from './storage.ts';
import type { WasmSource } from './wasm.ts';

export type HarnessStatus = 'ready' | 'connecting' | 'unavailable' | 'auth_required' | 'coming_soon';

export interface HarnessCapabilities {
    readonly streaming: boolean;
    readonly acceptedMediaTypes: readonly string[];
    readonly structuredOutput: boolean;
    readonly voiceLive: boolean;
    readonly liveSpeech: boolean;
    readonly liveFunctions: boolean;
    readonly liveTransport: 'openai-webrtc-sdp' | 'none' | (string & {});
    readonly interactiveAgent: boolean;
    readonly turnEvents: boolean;
    readonly maxAccess: AccessLevel | null;
}

export interface HarnessDescriptor {
    readonly id: string;
    readonly name: string;
    readonly enabled: boolean;
    readonly status: HarnessStatus;
    readonly capabilities: HarnessCapabilities;
}

export interface BridgeCapabilities {
    readonly protocolVersion: number;
    readonly bridgeVersion: string;
    readonly defaultHarness: string;
    readonly harnesses: readonly HarnessDescriptor[];
}

export interface ModelServiceTier {
    readonly id: string;
    readonly name: string;
    readonly description: string;
}

export interface ModelInfo {
    readonly id: string;
    readonly displayName: string;
    readonly isDefault: boolean;
    readonly defaultReasoningEffort: string | null;
    readonly supportedReasoningEfforts: readonly string[];
    readonly inputModalities?: readonly string[];
    readonly serviceTiers?: readonly ModelServiceTier[];
    readonly defaultServiceTier?: string | null;
}

export interface ModelCatalog {
    readonly models: readonly ModelInfo[];
    readonly defaults: {
        readonly model: string | null;
        readonly effort: string | null;
    };
}

export interface VoiceInfo {
    readonly voice: string;
    readonly name: string;
}

export interface VoiceCatalog {
    readonly voices: readonly VoiceInfo[];
    readonly currentVoice: string | null;
}

export interface CodexProject {
    readonly id: string;
    readonly name: string;
    readonly roots: readonly string[];
}

export interface ThreadSummary {
    readonly id: string;
    readonly title: string;
    readonly updatedAt: number;
}

export interface ThreadListPage {
    readonly chats: readonly ThreadSummary[];
    readonly nextCursor: string | null;
}

export interface ChatMessage {
    readonly id: string;
    readonly role: 'user' | 'assistant' | (string & {});
    readonly text: string;
    readonly imageCount?: number;
    readonly audioCount?: number;
    readonly imageIds?: readonly string[];
    readonly inputItems?: readonly CodexInputItem[];
}

export interface ChatHistoryPage {
    readonly messages: readonly ChatMessage[];
    readonly nextCursor: string | null;
    readonly access: AccessLevel;
}

export type InteractionKind = 'command' | 'file_change' | 'permissions' | 'user_input' | 'mcp_elicitation';

export interface CodexInteraction {
    readonly id: string;
    readonly turnId: string;
    readonly itemId?: string;
    readonly kind: InteractionKind;
    readonly expiresAt: number;
    readonly data: Record<string, unknown>;
}

export type InteractionResolutionReason = 'answered' | 'superseded' | 'resolved_elsewhere' | 'expired' | 'cancelled';

export type InteractionResponse =
    | { readonly decision: string | Record<string, unknown> }
    | {
          readonly decision: 'accept' | 'decline' | 'cancel';
          readonly scope?: 'turn' | 'session';
          readonly permissions?: Record<string, unknown>;
          readonly strictAutoReview?: boolean | null;
      }
    | { readonly decision: 'answer'; readonly answers: Record<string, string | readonly string[]> }
    | { readonly action: 'accept' | 'decline' | 'cancel'; readonly content?: Record<string, unknown> | null }
    | Record<string, unknown>;

export type CodexTurnEvent =
    | { readonly type: 'turn_started'; readonly turnId: string }
    | { readonly type: 'message_delta'; readonly itemId: string; readonly delta: string }
    | {
          readonly type: 'reasoning_delta';
          readonly itemId: string;
          readonly delta: string;
          readonly summary: boolean;
          readonly index: number;
      }
    | { readonly type: 'plan_delta'; readonly itemId: string; readonly delta: string }
    | {
          readonly type: 'plan_updated';
          readonly explanation: string | null;
          readonly plan: readonly Record<string, unknown>[];
      }
    | { readonly type: 'item_started'; readonly item: Record<string, unknown> }
    | { readonly type: 'item_completed'; readonly item: Record<string, unknown> }
    | {
          readonly type: 'command_output_delta';
          readonly itemId: string;
          readonly delta: string;
          readonly truncated?: boolean;
      }
    | {
          readonly type: 'terminal_interaction';
          readonly itemId: string;
          readonly processId?: string;
          readonly stdin?: string;
      }
    | {
          readonly type: 'file_change_output_delta';
          readonly itemId: string;
          readonly delta: string;
          readonly truncated?: boolean;
      }
    | {
          readonly type: 'patch_updated';
          readonly itemId: string;
          readonly changes: readonly Record<string, unknown>[];
          readonly truncated?: boolean;
      }
    | { readonly type: 'diff_updated'; readonly diff: string; readonly truncated?: boolean }
    | { readonly type: 'mcp_tool_progress'; readonly itemId: string; readonly message: string }
    | { readonly type: 'token_usage'; readonly tokenUsage: Record<string, unknown> }
    | {
          readonly type: 'model_rerouted';
          readonly fromModel?: string;
          readonly toModel?: string;
          readonly reason?: string;
      }
    | {
          readonly type: 'auto_approval_review';
          readonly status: 'started' | 'completed' | 'strict_required';
          readonly payload: Record<string, unknown>;
      }
    | { readonly type: 'hook'; readonly status: 'started' | 'completed'; readonly payload: Record<string, unknown> }
    | { readonly type: 'warning'; readonly kind: string; readonly payload: Record<string, unknown> }
    | { readonly type: 'interaction_requested'; readonly interaction: CodexInteraction }
    | { readonly type: 'interaction_resolved'; readonly id: string; readonly reason: InteractionResolutionReason }
    | { readonly type: 'raw'; readonly method: string; readonly params: Record<string, unknown> };

export type TurnEvent =
    | { readonly type: 'delta'; readonly text: string }
    | { readonly type: 'done'; readonly reply: string }
    | { readonly type: 'error'; readonly error: NearcordError }
    | CodexTurnEvent;

export interface CreateThreadOptions {
    readonly liveFunctions?: LiveStartOptions['liveFunctions'];
    readonly harnessId?: string;
    readonly model?: string;
    readonly effort?: string;
    readonly instructions?: string;
    readonly title?: string;
    readonly mode?: 'voice';
    readonly access?: AccessLevel;
    readonly cwd?: string;
    readonly personality?: string;
    readonly serviceTier?: string;
}

export interface CodexInputItem {
    readonly type: 'skill' | 'mention';
    readonly name: string;
    readonly path: string;
}

export interface SendRequest {
    readonly inputItems?: readonly CodexInputItem[];
    readonly text?: string;
    readonly attachments?: readonly Attachment[];
    readonly model?: string;
    readonly effort?: string;
    readonly stream?: boolean;
    /** Enable real-time transparent Codex `TurnEvent` streaming (auto-enabled when `onEvent` or session `onTurnEvent` is set). */
    readonly events?: boolean;
    readonly onEvent?: (event: CodexTurnEvent) => void;
    readonly outputSchema?: Record<string, unknown>;
    readonly collaborationMode?: Record<string, unknown>;
    readonly personality?: string;
    readonly summary?: string;
    readonly serviceTier?: string;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
}

export interface SendStructuredRequest {
    readonly inputItems?: readonly CodexInputItem[];
    readonly onEvent?: (event: CodexTurnEvent) => void;
    readonly text?: string;
    readonly attachments?: readonly Attachment[];
    readonly outputSchema: Record<string, unknown>;
    readonly model?: string;
    readonly effort?: string;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
}

export interface SteerRequest {
    readonly inputItems?: readonly CodexInputItem[];
    readonly text?: string;
    readonly attachments?: readonly Attachment[];
    readonly signal?: AbortSignal;
}

export interface ReviewOptions {
    readonly instructions?: string;
    readonly target?: Record<string, unknown>;
    readonly events?: boolean;
    readonly onEvent?: (event: CodexTurnEvent) => void;
    readonly timeoutMs?: number;
}

export interface PendingInteractionsOptions {
    readonly id?: string;
    readonly signal?: AbortSignal;
}

export interface ReviewResult {
    readonly started: true;
    readonly reviewThreadId?: string;
    readonly turnId?: string;
    readonly [key: string]: unknown;
}

export interface TurnHandle {
    /** Single-consumer stream. Start iterating before calling result() to retain earlier events.
     * A consumer exceeding its backlog receives an event_buffer_overflow error. The result remains available. */
    readonly events: AsyncIterable<TurnEvent>;
    result(): Promise<string>;
    cancel(): Promise<void>;
    steer(request: SteerRequest): Promise<void>;
}

export type PairingStatus = 'connected' | 'offline' | 'revoked';

export interface DownloadedImage {
    readonly mediaType: 'image/jpeg' | 'image/png' | 'image/webp';
    /** Canonical unpadded base64url. */
    readonly data: string;
}

export interface WorkspaceFileEntry {
    readonly path: string;
    readonly size: number;
    readonly mtimeMs: number;
    readonly mediaType: string;
}
export interface WorkspaceFileList {
    readonly files: WorkspaceFileEntry[];
    readonly truncated: boolean;
}
export interface WorkspaceFile extends WorkspaceFileEntry {
    readonly sha256: string;
    /** A fresh copy of the downloaded content on each access. */
    readonly bytes: Uint8Array;
}
export interface ListWorkspaceFilesOptions {
    readonly prefix?: string;
    readonly limit?: number;
    readonly includeHidden?: boolean;
}

export interface NearcordThread {
    readonly id: string;
    readonly access: AccessLevel | undefined;
    history(cursor?: string, signal?: AbortSignal): Promise<ChatHistoryPage>;
    rename(title: string, signal?: AbortSignal): Promise<void>;
    archive(signal?: AbortSignal): Promise<void>;
    readImage(imageId: string, signal?: AbortSignal): Promise<DownloadedImage>;
    listWorkspaceFiles(options?: ListWorkspaceFilesOptions, signal?: AbortSignal): Promise<WorkspaceFileList>;
    readWorkspaceFile(path: string, signal?: AbortSignal): Promise<WorkspaceFile>;
    readWorkspaceFileIfChanged(
        path: string,
        ifNoneMatchSha256: string,
        signal?: AbortSignal,
    ): Promise<WorkspaceFile | null>;
    startLive(sessionId: string, offerSdp: string, options?: LiveStartOptions, signal?: AbortSignal): Promise<string>;
    appendLiveText(sessionId: string, text: string, role: LiveTextRole, signal?: AbortSignal): Promise<void>;
    /** Requests native Codex speech. Acknowledgement confirms submission only. */
    speakLive(sessionId: string, text: string, signal?: AbortSignal): Promise<void>;
    /** Poll serially. A pending call can be delivered again until its result is accepted. */
    nextLiveFunction(sessionId: string, signal?: AbortSignal): Promise<LiveFunctionCall | null>;
    /** Read counters without polling for a function or changing the active request. */
    liveFunctionDiagnostics(sessionId: string, signal?: AbortSignal): Promise<LiveFunctionDiagnostics>;
    stopLive(sessionId: string, signal?: AbortSignal): Promise<LiveTranscriptLine[] | null>;
    openOnComputer(signal?: AbortSignal): Promise<void>;
    send(request: SendRequest): TurnHandle;
    sendStructured<T = unknown>(request: SendStructuredRequest): Promise<T>;
    steer(request: SteerRequest): Promise<void>;
    pendingInteractions(options?: AbortSignal | PendingInteractionsOptions): Promise<CodexInteraction[]>;
    respondInteraction(id: string, response: InteractionResponse, signal?: AbortSignal): Promise<void>;
    compact(signal?: AbortSignal): Promise<void>;
    startReview(options?: ReviewOptions, signal?: AbortSignal): Promise<ReviewResult>;
    /** Interrupt the native review currently running on this thread, including after reconnecting. */
    cancelReview(signal?: AbortSignal): Promise<void>;
}

export interface NearcordSession {
    readonly connectionState: ConnectionState;
    readonly binding: BridgeBinding;
    readonly grantedAccess: AccessLevel | null;
    readonly canOpenOnComputer: boolean;
    onConnectionState(listener: (state: ConnectionState) => void): () => void;
    onTurnEvent(listener: (event: CodexTurnEvent, threadId: string) => void): () => void;
    capabilities(signal?: AbortSignal): Promise<BridgeCapabilities>;
    verifyPairing(signal?: AbortSignal): Promise<PairingStatus>;
    /** Change access level for this paired installation. Upgrades wait for explicit confirmation on the computer. */
    requestAccess(access: AccessLevel, options?: AccessChangeOptions): Promise<AccessLevel>;
    models(harnessId?: string, signal?: AbortSignal): Promise<ModelCatalog>;
    voices(harnessId?: string, signal?: AbortSignal): Promise<VoiceCatalog>;
    selectVoice(voice: string, harnessId?: string, signal?: AbortSignal): Promise<void>;
    listProjects(harnessId?: string, signal?: AbortSignal): Promise<CodexProject[]>;
    collaborationModes(harnessId?: string, signal?: AbortSignal): Promise<Record<string, unknown>[]>;
    skills(harnessId?: string, signal?: AbortSignal): Promise<Record<string, unknown>[]>;
    listThreads(cursor?: string, harnessId?: string, signal?: AbortSignal): Promise<ThreadListPage>;
    createThread(options?: CreateThreadOptions, signal?: AbortSignal): Promise<NearcordThread>;
    openThread(threadId: string, access?: AccessLevel): NearcordThread;
    pendingInteractions(
        threadId: string,
        options?: AbortSignal | PendingInteractionsOptions,
    ): Promise<CodexInteraction[]>;
    respondInteraction(
        threadId: string,
        id: string,
        response: InteractionResponse,
        signal?: AbortSignal,
    ): Promise<void>;
    steerTurn(threadId: string, request: SteerRequest): Promise<void>;
    compactThread(threadId: string, signal?: AbortSignal): Promise<void>;
    startReview(threadId: string, options?: ReviewOptions, signal?: AbortSignal): Promise<ReviewResult>;
    /** Interrupt the native review currently running on this thread, including after reconnecting. */
    cancelReview(threadId: string, signal?: AbortSignal): Promise<void>;
    disconnect(): Promise<void>;
    close(): void;
}

export type DeviceKind = 'tv' | 'phone' | 'tablet';

export interface NearcordConfig {
    readonly appId: string;
    readonly appName: string;
    readonly relayUrl?: string;
    /** Default access level requested when pairing (`'chat' | 'workspace' | 'full_agent'`, defaults to `'chat'`). */
    readonly defaultAccess?: AccessLevel;
    /** App bearer token bound strictly to the origin of `relayUrl` (never sent to untrusted QR relay origins). */
    readonly appBearerToken?: string;
    readonly bundleId?: string;
    readonly deviceLabel?: string;
    /** Set when the host knows its device form factor. Used for the paired device icon on the computer. */
    readonly deviceKind?: DeviceKind;
    /** Encrypted IndexedDB in browsers. Node and Bun use process memory unless given a persistent adapter. */
    readonly storage?: NearcordStorage;
    readonly storageKey?: string;
    readonly authMode?: WebSocketAuthMode;
    readonly webSocketFactory?: WebSocketFactory;
    /** Opt into native, authenticated LAN connections. Browser clients default to Relay v2. */
    readonly lan?: LanAdapter;
    readonly fetchImpl?: typeof fetch;
    readonly wasmSource?: WasmSource;
    readonly allowLoopbackWs?: boolean;
    readonly maxUnackedBytes?: number;
    readonly reviewSession?: NearcordSession;
}

export interface AccessChangeOptions {
    readonly signal?: AbortSignal;
    /** Display the current channel's SAS before requesting an upgrade. */
    readonly onSasCode?: (sasCode: string) => void | Promise<void>;
}

export interface PairByUriOptions {
    readonly deviceLabel?: string;
    readonly access?: AccessLevel;
    /** Called with the 6-digit SAS code whenever elevated access (`workspace` / `full_agent`) requires desktop confirmation. */
    readonly onSasCode?: (sasCode: string) => void;
    readonly signal?: AbortSignal;
}

export interface PairByCodeOptions {
    readonly deviceLabel?: string;
    readonly access?: AccessLevel;
    readonly relayUrl?: string;
    readonly onSasCode: (sasCode: string) => void;
    readonly signal?: AbortSignal;
}
