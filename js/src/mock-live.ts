import { assertSafeText, utf8Encoder } from './encoding.ts';
import { NearcordError, TurnCancelledError } from './errors.ts';
import {
    liveFields,
    validLiveField,
    type LiveFunctionDefinition,
    type LiveFunctionResult,
    type LiveTranscriptLine,
} from './live.ts';
import { MockAudioLink, type MockLiveAudio, playMockSpeech } from './mock-audio.ts';
import { canonicalEqual } from './mock-interactions.ts';

export interface MockLiveCallOptions {
    readonly turnId?: string;
    readonly callId?: string;
    readonly remainingMs?: number;
}

export function mockCatalog(value: unknown): LiveFunctionDefinition[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.length || value.length > 32) throw new TypeError('Invalid Live catalog.');
    const seen = new Set<string>();
    const definitions = value
        .map((row: LiveFunctionDefinition) => {
            if (!row || Object.keys(row).length !== 3 || !validLiveField(row.name) || seen.has(row.name))
                throw new TypeError('Invalid Live function.');
            seen.add(row.name);
            assertSafeText(row.description, 1024);
            if (!row.description.trim()) throw new TypeError('Expected a Live function description.');
            return { name: row.name, description: row.description, parameters: liveFields(row.parameters, true) };
        })
        .sort((a, b) => (a.name < b.name ? -1 : 1));
    if (utf8Encoder.encode(JSON.stringify(definitions)).length > 32 * 1024)
        throw new RangeError('Catalog exceeds 32 KiB.');
    return definitions;
}

export function liveInactive(): never {
    throw new NearcordError('No matching Live session.', { code: 'live_inactive', status: 409 });
}

export function voiceUnavailable(): never {
    throw new NearcordError('Mock voice is disabled.', { code: 'live_unavailable', status: 501 });
}

interface Entry {
    request: { id: string; turnId: string; callId: string; name: string; arguments: Readonly<Record<string, string>> };
    expires: number;
    issued: boolean;
    withdrawn: boolean;
    result?: LiveFunctionResult;
}

function checkResult(result: unknown): LiveFunctionResult {
    if (!result || typeof result !== 'object' || Object.keys(result).length !== 2)
        throw new TypeError('Invalid Live result.');
    const value = result as LiveFunctionResult;
    if (value.success === false) {
        assertSafeText(value.errorMessage, 1024);
        if (value.errorMessage.trim()) return { success: false, errorMessage: value.errorMessage };
    } else if (
        value.success === true &&
        value.structuredContent &&
        typeof value.structuredContent === 'object' &&
        !Array.isArray(value.structuredContent)
    ) {
        const json = JSON.stringify(value.structuredContent);
        if (utf8Encoder.encode(json).length > 32 * 1024) throw new RangeError('Live result exceeds 32 KiB.');
        return { success: true, structuredContent: JSON.parse(json) };
    }
    throw new TypeError('Invalid Live result.');
}

/** Simulate the Bridge end of the Live RPC channel. The SDK owns scheduling and speech. */
export class MockLive {
    readonly id: string;
    readonly lines: LiveTranscriptLine[] = [];
    readonly corrections: string[] = [];
    readonly #catalog: readonly LiveFunctionDefinition[];
    readonly #calls = new Map<string, Entry>();
    #wake: (() => void) | undefined;
    #ended = false;
    #audio: MockAudioLink | undefined;
    #play: MockLiveAudio['onSpeech'];
    readonly #stopped = new AbortController();
    #attempts = 0;
    #rejected = 0;

    constructor(id: string, catalog: readonly LiveFunctionDefinition[] | undefined) {
        this.id = id;
        this.#catalog = catalog ?? [];
    }

    async connectAudio(fixture: MockLiveAudio, offer: string, signal?: AbortSignal) {
        if (this.#ended) liveInactive();
        this.#play = fixture.onSpeech;
        if (fixture.peer === undefined) {
            if (fixture.track !== undefined || typeof this.#play !== 'function') {
                throw new TypeError('Provide onSpeech for local playback or both peer and track for WebRTC.');
            }
            return;
        }
        this.#audio = new MockAudioLink(fixture, offer);
        return this.#audio.answer(signal);
    }

    #pending() {
        const now = performance.now();
        const all = [...this.#calls.values()];
        for (const entry of all) if (!entry.result && entry.expires <= now) entry.withdrawn = true;
        return all.filter((entry) => !entry.result && !entry.withdrawn);
    }

    enqueue(name: string, fields: Readonly<Record<string, string>>, options: MockLiveCallOptions): string {
        if (this.#ended) liveInactive();
        this.#attempts++;
        try {
            const { turnId = 'mock-live-turn', callId = crypto.randomUUID(), remainingMs = 30_000 } = options;
            assertSafeText(turnId, 256);
            assertSafeText(callId, 256);
            if (
                !turnId.trim() ||
                !callId.trim() ||
                !Number.isInteger(remainingMs) ||
                remainingMs < 0 ||
                remainingMs > 45_000
            )
                throw new TypeError('Invalid Live call identity or deadline.');
            const definition = this.#catalog.find((item) => item.name === name);
            const args = liveFields(fields);
            if (!definition || !canonicalEqual(Object.keys(definition.parameters).sort(), Object.keys(args).sort()))
                throw new TypeError('Unknown Live function or invalid arguments.');
            const prior = this.#calls.get(callId);
            if (prior) {
                if (
                    prior.request.name !== name ||
                    prior.request.turnId !== turnId ||
                    !canonicalEqual(args, prior.request.arguments)
                )
                    throw new TypeError('Conflicting Live call ID.');
                return prior.request.id;
            }
            if (this.#pending().length >= 8 || this.#calls.size >= 256)
                throw new RangeError('Live function limit reached.');
            const id = crypto.randomUUID();
            this.#calls.set(callId, {
                request: { id, name, turnId, callId, arguments: args },
                expires: performance.now() + remainingMs,
                issued: false,
                withdrawn: false,
            });
            this.#wake?.();
            return id;
        } catch (error) {
            this.#rejected++;
            throw error;
        }
    }

    result(id: string): LiveFunctionResult | undefined {
        const value = [...this.#calls.values()].find((c) => c.request.id === id)?.result;
        return value && structuredClone(value);
    }

    async #poll(body: Record<string, unknown>, signal?: AbortSignal) {
        const inFlight = (body.inFlight ?? []) as string[];
        const limit = (body.maxConcurrentCalls ?? 1) as number;
        const next = () => {
            const pending = this.#pending();
            return {
                call: inFlight.length < limit ? pending.find((x) => !inFlight.includes(x.request.id)) : undefined,
                closed: inFlight.filter((id) => !pending.some((x) => x.issued && x.request.id === id)),
                timeout: Math.max(1, Math.min(10_000, ...pending.map((x) => Math.ceil(x.expires - performance.now())))),
            };
        };
        const before = next();
        if (!before.call && !before.closed.length) {
            this.#wake?.();
            await new Promise<void>((resolve) => {
                const finish = () => {
                    if (this.#wake === finish) this.#wake = undefined;
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', finish);
                    resolve();
                };
                const timer = setTimeout(finish, before.timeout);
                if (typeof timer === 'object') timer.unref?.();
                this.#wake = finish;
                signal?.addEventListener('abort', finish, { once: true });
            });
        }
        if (signal?.aborted) throw new TurnCancelledError();
        if (this.#ended) liveInactive();
        const { call, closed } = next();
        if (call) call.issued = true;
        const request = call
            ? { ...call.request, remainingMs: Math.max(0, Math.floor(call.expires - performance.now())) }
            : null;
        return { request, closed };
    }

    stop() {
        this.#ended = true;
        this.#stopped.abort();
        this.#play = undefined;
        this.#audio?.close();
        this.#audio = undefined;
        for (const call of this.#pending()) call.withdrawn = true;
        this.#wake?.();
        return { stopped: true, transcriptsComplete: true, transcripts: structuredClone(this.lines) };
    }

    #diagnostics(calls: Entry[], pending: number) {
        const turns = new Set(calls.map((x) => x.request.turnId)).size;
        return {
            userFinals: this.lines.filter((x) => x.role === 'user').length,
            handoffs: turns,
            emptyHandoffs: 0,
            delegatedTurns: turns,
            toolRequests: this.#attempts,
            rejected: this.#rejected,
            issued: calls.filter((x) => x.issued).length,
            succeeded: calls.filter((x) => x.result?.success === true).length,
            failed: calls.filter((x) => x.result?.success === false).length,
            withdrawn: calls.filter((x) => x.withdrawn).length,
            pending,
        };
    }

    async #append(action: 'speech' | 'text', body: Record<string, unknown>, signal?: AbortSignal) {
        const speech = action === 'speech';
        const text = String(body.text);
        if (speech && this.#play) {
            await playMockSpeech(this.#play, text, this.#stopped.signal, signal);
            if (signal?.aborted || this.#ended) throw new TurnCancelledError();
        }
        if (speech || body.role === 'user')
            this.lines.push({
                id: crypto.randomUUID(),
                role: speech ? 'assistant' : 'user',
                text,
            });
        return speech ? { requested: true } : { appended: true };
    }

    async rpc(action: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
        if (signal?.aborted) throw new TurnCancelledError();
        if (body.sessionId !== this.id || this.#ended) liveInactive();
        if (action === 'functions') return this.#poll(body, signal);
        const pending = this.#pending();
        const calls = [...this.#calls.values()];
        if (action === 'functions/diagnostics') {
            return this.#diagnostics(calls, pending.length);
        }
        if (action === 'functions/respond') {
            const call = calls.find((x) => x.request.id === body.id && x.issued && !x.withdrawn);
            const result = checkResult(body.result);
            if (!call || (call.result && !canonicalEqual(call.result, result))) return { resolved: false };
            call.result = result;
            this.#wake?.();
            return { resolved: true };
        }
        if (action === 'steer') {
            if (!pending.some((x) => x.issued && x.request.id === body.id && x.request.turnId === body.expectedTurnId))
                throw new NearcordError('No matching turn.', { code: 'no_active_turn', status: 409 });
            this.corrections.push(String(body.text));
            return { steered: true };
        }
        if (action === 'speech' || action === 'text') return this.#append(action, body, signal);
        throw new NearcordError('Unknown mock Live action.', { code: 'not_found', status: 404 });
    }
}
