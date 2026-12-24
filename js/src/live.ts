import { assertSafeText, isValidUuid, utf8Encoder } from './encoding.ts';
import { NearcordError } from './errors.ts';
import type { LiveFunctions, LiveFunctionSpeech } from './live-functions.ts';

export type LiveTextRole = 'user' | 'developer';

export interface LiveFunctionDefinition {
    readonly name: string;
    readonly description: string;
    readonly parameters: Readonly<Record<string, string>>;
}

export type LiveFunctionResult =
    | { readonly success: true; readonly structuredContent: Readonly<Record<string, unknown>> }
    | { readonly success: false; readonly errorMessage: string };

export interface LiveFunctionCall {
    readonly id: string;
    readonly turnId: string;
    readonly callId: string;
    readonly name: string;
    readonly arguments: Readonly<Record<string, string>>;
    readonly remainingMs: number;
    steer(text: string, signal?: AbortSignal): Promise<void>;
    respond(result: LiveFunctionResult, signal?: AbortSignal): Promise<boolean>;
}

const counters = [
    'userFinals',
    'handoffs',
    'emptyHandoffs',
    'delegatedTurns',
    'toolRequests',
    'rejected',
    'issued',
    'succeeded',
    'failed',
    'withdrawn',
    'pending',
] as const;

/** Counts for one active Live call. Only the application knows which handlers actually ran. */
export type LiveFunctionDiagnostics = Readonly<Record<(typeof counters)[number], number>>;

export function liveDiagnostics(data: Record<string, unknown>): LiveFunctionDiagnostics {
    if (
        Object.keys(data).length !== counters.length ||
        !counters.every((key) => {
            const value = data[key];
            return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
        })
    ) {
        throw new NearcordError('Malformed Live function diagnostics.', { code: 'invalid_response' });
    }
    return data as LiveFunctionDiagnostics;
}

export function validLiveField(value: unknown): value is string {
    return typeof value === 'string' && /^[a-z][a-z0-9_]{0,47}$/.test(value) && value !== 'constructor';
}

export function liveFields(
    value: Readonly<Record<string, string>>,
    parameters = false,
): Readonly<Record<string, string>> {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 16)
        throw new TypeError('Expected up to 16 Live fields.');
    const copy = { ...value };
    for (const [key, text] of Object.entries(copy)) {
        assertSafeText(text, parameters ? 512 : 4096);
        if (!validLiveField(key) || (parameters && !text.trim())) throw new TypeError('Invalid Live field.');
    }
    if (utf8Encoder.encode(JSON.stringify(copy)).length > 24 * 1024) throw new RangeError('Live fields too large.');
    return Object.freeze(copy);
}

function liveRequest(value: unknown): Omit<LiveFunctionCall, 'steer' | 'respond'> | null {
    if (value === null) return null;
    try {
        const request = value as LiveFunctionCall;
        const { id, name, turnId, callId, remainingMs } = request;
        assertSafeText(turnId, 256);
        assertSafeText(callId, 256);
        if (
            !isValidUuid(id) ||
            !validLiveField(name) ||
            !turnId.trim() ||
            !callId.trim() ||
            !Number.isInteger(remainingMs) ||
            remainingMs < 0 ||
            remainingMs > 45000 ||
            Object.keys(request).length !== 6
        )
            throw new TypeError('Invalid Live request fields.');
        return { id, name, turnId, callId, remainingMs, arguments: liveFields(request.arguments) };
    } catch (cause) {
        throw new NearcordError('Malformed Live function request.', { code: 'invalid_response', cause });
    }
}

export type LiveRpc = (
    path: string,
    fields: Record<string, unknown>,
    signal?: AbortSignal,
) => Promise<Record<string, unknown>>;

/** Manual and managed consumers use the same validated request, steering and acknowledgement. */
export async function pollLiveFunctions(
    rpc: LiveRpc,
    signal?: AbortSignal,
    batch?: { inFlight: string[]; maxConcurrentCalls: number },
): Promise<{ request: LiveFunctionCall | null; closed: string[] }> {
    const start = performance.now();
    const reply = await rpc('functions', batch ?? {}, signal);
    const { closed = [] } = reply;
    if (
        Object.keys(reply).some((key) => key !== 'request' && key !== 'closed') ||
        !Array.isArray(closed) ||
        !closed.every((id) => batch?.inFlight.includes(id)) ||
        new Set(closed).size !== closed.length
    )
        throw new NearcordError('Invalid Live poll response.', { code: 'invalid_response' });
    const request = liveRequest(reply.request);
    if (!request) return { request: null, closed };
    const { id, turnId } = request;
    if (batch && (batch.inFlight.includes(id) || batch.inFlight.length >= batch.maxConcurrentCalls))
        throw new NearcordError('Unexpected Live request.', { code: 'invalid_response' });
    return {
        closed,
        request: {
            ...request,
            remainingMs: Math.max(0, request.remainingMs - Math.ceil(performance.now() - start)),
            async steer(text, signal) {
                assertSafeText(text, 8192);
                if (!text.trim()) throw new TypeError('Expected non-empty steering text.');
                const res = await rpc('steer', { id, expectedTurnId: turnId, text }, signal);
                if (res.steered !== true) throw new NearcordError('Turn was not steered.', { code: 'no_active_turn' });
            },
            async respond(result, signal) {
                const res = await rpc('functions/respond', { id, result }, signal);
                if (typeof res.resolved !== 'boolean')
                    throw new NearcordError('Invalid Live function acknowledgement.', { code: 'invalid_response' });
                return res.resolved;
            },
        },
    };
}

export interface LiveStartOptions {
    readonly liveFunctions?: readonly LiveFunctionDefinition[] | LiveFunctions;
    /** Manage all handoffs for the call. Requires liveSpeech and a LiveFunctions catalog. */
    readonly functionSpeech?: LiveFunctionSpeech;
    readonly prompt?: string;
    readonly instructions?: string;
    readonly endInstructions?: string;
    readonly model?: string;
    readonly includeStartupContext?: boolean;
    readonly clientManagedHandoffs?: boolean;
    readonly delegationAckFiller?: boolean;
    readonly initialItems?: readonly { role: LiveTextRole | 'assistant'; text: string }[];
}

export interface LiveTranscriptLine {
    readonly id: string;
    readonly role: 'user' | 'assistant';
    readonly text: string;
}

export function liveSessionId(id: string): string {
    if (!isValidUuid(id)) throw new TypeError('Expected a Live session UUID.');
    return id;
}

export function assertAudioSdp(sdp: string): void {
    assertSafeText(sdp, 64 * 1024);
    if (!/^v=0\r?\n/.test(sdp) || !/^m=audio /m.test(sdp) || /^m=video /m.test(sdp)) {
        throw new TypeError('Expected audio-only WebRTC SDP.');
    }
}

export function liveTranscripts(response: Record<string, unknown>): LiveTranscriptLine[] | null {
    if (response.stopped !== true)
        throw new NearcordError('Bridge did not confirm Live stop.', { code: 'invalid_response' });
    if (response.transcriptsComplete !== true) return null;
    const lines = response.transcripts;
    const ids = new Set<string>();
    const valid =
        Array.isArray(lines) &&
        lines.length <= 4096 &&
        lines.every((line) => {
            if (
                !line ||
                typeof line.id !== 'string' ||
                !line.id ||
                line.id.length > 256 ||
                ids.has(line.id) ||
                (line.role !== 'assistant' && line.role !== 'user') ||
                typeof line.text !== 'string' ||
                !line.text.trim()
            )
                return false;
            ids.add(line.id);
            return true;
        });
    if (!valid) throw new NearcordError('Bridge returned invalid Live transcripts.', { code: 'invalid_response' });
    return lines;
}
