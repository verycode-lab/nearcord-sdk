export {
    Attachment,
    MAX_ATTACHMENTS_PER_TURN,
    MAX_BINARY_ATTACHMENT_BYTES,
    MAX_PDF_ATTACHMENT_BYTES,
    MAX_TEXT_ATTACHMENT_BYTES,
    MAX_TOTAL_ATTACHMENTS_BYTES,
    validateAttachmentFilename,
    validateAttachmentList,
    type AllowedMediaType,
    type AttachmentOptions,
    type AudioMediaType,
    type DocumentMediaType,
    type ImageDetail,
    type ImageMediaType,
    type TextMediaType,
    type WireAttachment,
} from './attachments.ts';

export { DEFAULT_RELAY_URL, NearcordClient } from './client.ts';

export {
    LiveFunctions,
    type LiveCallStatus,
    type LiveFunctionsDiagnostics,
    type LiveHandlerCall,
    type LiveFunctionHandler,
    type LiveFunctionSpeech,
} from './live-functions.ts';

export type {
    LiveStartOptions,
    LiveTextRole,
    LiveTranscriptLine,
    LiveFunctionDefinition,
    LiveFunctionCall,
    LiveFunctionDiagnostics,
    LiveFunctionResult,
} from './live.ts';

export {
    AccessChangedError,
    AccessDeniedError,
    AppUnauthorizedError,
    BridgeOfflineError,
    CodexAuthRequiredError,
    CodexRateLimitedError,
    HandshakeFailedError,
    HarnessUnavailableError,
    InteractionExpiredError,
    InvalidInteractionResponseError,
    InvalidInvitationError,
    ModelUnsupportedError,
    NearcordError,
    OriginNotAllowedError,
    PairingDeniedError,
    PairingRevokedError,
    PairingTimeoutError,
    RateLimitedError,
    RelayQuotaExceededError,
    SessionExpiredError,
    TurnCancelledError,
    UnsupportedMediaTypeError,
    errorFromHttp,
    errorFromRelayClose,
    type NearcordErrorOptions,
} from './errors.ts';

export type { LanAdapter, LanCandidate, LanSearch } from './lan.ts';
export type { MockLiveAudio } from './mock-audio.ts';
export type { MockLiveCallOptions } from './mock-live.ts';
export {
    MockNearcordSession,
    type MockNearcordSessionOptions,
    type MockTurnContext,
    type MockTurnOutcome,
} from './mock.ts';

export {
    formatPairCode,
    normalizePairCode,
    parsePairingUri,
    redeemPairCode,
    relayHttpOrigin,
    type ParsedPairingUri,
    type RedeemPairCodeOptions,
    type RedeemedPairCode,
} from './pairing.ts';

export {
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
    NearcordProtoError,
    instantiateProto,
    loadNearcordProto,
    type DecodedBridgeFrame,
    type DecodedClientFrame,
    type DecodedMuxFrame,
    type IdentityKeyPair,
    type NearcordProto,
} from './proto.ts';

export {
    RelayV2Transport,
    type ConnectInfo,
    type ConnectionState,
    type RelayV2TransportOptions,
    type RequestOptions,
    type RouteHint,
    type StreamEvent,
    type WebSocketAuthMode,
    type WebSocketCloseEventLike,
    type WebSocketFactory,
    type WebSocketLike,
    type WebSocketMessageEventLike,
} from './relay-transport.ts';

export { LiveNearcordSession, type LiveNearcordSessionOptions } from './session.ts';

export { WebStorageAdapter } from './web-storage.ts';

export {
    ACCESS_LEVELS,
    ACCESS_RANK,
    DEFAULT_ACCESS,
    MemoryStorage,
    isAccessLevel,
    parseAccessLevel,
    permitsAccess,
    validateBridgeBinding,
    type AccessLevel,
    type BridgeBinding,
    type NearcordStorage,
    type PersistedPairing,
    type StoredDeviceState,
} from './storage.ts';

export type {
    AccessChangeOptions,
    BridgeCapabilities,
    ChatHistoryPage,
    ChatMessage,
    CodexInteraction,
    CodexInputItem,
    CodexProject,
    CodexTurnEvent,
    CreateThreadOptions,
    DeviceKind,
    DownloadedImage,
    HarnessCapabilities,
    HarnessDescriptor,
    HarnessStatus,
    InteractionKind,
    InteractionResolutionReason,
    InteractionResponse,
    ModelCatalog,
    ModelInfo,
    ModelServiceTier,
    NearcordConfig,
    NearcordSession,
    NearcordThread,
    ListWorkspaceFilesOptions,
    WorkspaceFile,
    WorkspaceFileEntry,
    WorkspaceFileList,
    PairByCodeOptions,
    PairByUriOptions,
    PairingStatus,
    PendingInteractionsOptions,
    ReviewOptions,
    ReviewResult,
    SendRequest,
    SendStructuredRequest,
    SteerRequest,
    ThreadListPage,
    ThreadSummary,
    TurnEvent,
    TurnHandle,
    VoiceCatalog,
    VoiceInfo,
} from './types.ts';

export { defaultWasmUrl, loadWasmBytes, type WasmSource } from './wasm.ts';
