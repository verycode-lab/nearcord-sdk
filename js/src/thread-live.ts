import { assertSafeText } from './encoding.ts';
import { NearcordError, PairingRevokedError } from './errors.ts';
import { bindLiveFunctions, LiveFunctions } from './live-functions.ts';
import type {
    LiveFunctionCall,
    LiveFunctionDiagnostics,
    LiveStartOptions,
    LiveTextRole,
    LiveTranscriptLine,
} from './live.ts';
import { assertAudioSdp, liveDiagnostics, liveSessionId, liveTranscripts, pollLiveFunctions } from './live.ts';
import type { RelayV2Transport, RequestDelivery } from './relay-transport.ts';
import { assertThreadId } from './turn-requests.ts';

function prepareLiveStart(threadId: string, sessionId: string, offerSdp: string, options: LiveStartOptions) {
    const { liveFunctions, functionSpeech, ...voice } = options;
    const body: Record<string, unknown> = { ...voice, sessionId, sdp: offerSdp };
    if (functionSpeech !== undefined) {
        if (
            !(liveFunctions instanceof LiveFunctions) ||
            typeof functionSpeech !== 'function' ||
            voice.clientManagedHandoffs === false
        )
            throw new TypeError('Function speech requires LiveFunctions and client-managed handoffs.');
        body.clientManagedHandoffs = true;
        body.delegationAckFiller ??= false;
    }
    if (liveFunctions !== undefined)
        body.liveFunctions = liveFunctions instanceof LiveFunctions ? liveFunctions.definitions : liveFunctions;
    const functions =
        liveFunctions instanceof LiveFunctions
            ? liveFunctions[bindLiveFunctions](threadId, sessionId, functionSpeech)
            : undefined;
    return { body, functions };
}

interface LiveOwner {
    sessionId: string;
    functions?: { close(): void };
}

export class LiveCalls {
    readonly calls = new Map<string, LiveOwner>();
    readonly starting = new Map<string, LiveOwner>();
    closed = false;
    retire(thread: string, sessionId?: string) {
        for (const owners of [this.starting, this.calls]) {
            const call = owners.get(thread);
            if (!call || (sessionId && call.sessionId !== sessionId)) continue;
            owners.delete(thread);
            call.functions?.close();
        }
    }
    close() {
        this.closed = true;
        for (const thread of this.starting.keys()) this.retire(thread);
        for (const thread of this.calls.keys()) this.retire(thread);
    }
}

/** The same Live lifecycle and function channel serve real and fixture transports. */
export class ThreadLive {
    readonly id: string;
    readonly #transport: Pick<RelayV2Transport, 'requestJson'>;
    readonly #live: LiveCalls;

    constructor(id: string, transport: Pick<RelayV2Transport, 'requestJson'>, live: LiveCalls) {
        this.id = assertThreadId(id);
        this.#transport = transport;
        this.#live = live;
    }

    async startLive(
        sessionId: string,
        offerSdp: string,
        options: LiveStartOptions = {},
        signal?: AbortSignal,
    ): Promise<string> {
        assertAudioSdp(offerSdp);
        liveSessionId(sessionId);
        if (this.#live.closed) throw new PairingRevokedError();
        if (this.#live.starting.has(this.id))
            throw new NearcordError('A Live call is already starting.', { code: 'live_busy' });
        const { body, functions } = prepareLiveStart(this.id, sessionId, offerSdp, options);
        const owner = { sessionId, ...(functions && { functions }) };
        this.#live.starting.set(this.id, owner);
        const delivery: RequestDelivery = { state: 'unsent' };
        let reply: Record<string, unknown>;
        try {
            reply = await this.#transport.requestJson(`/v1/threads/${this.id}/live`, body, {
                timeoutMs: 70_000,
                delivery,
                ...(signal && { signal }),
            });
        } catch (error) {
            if (this.#live.starting.get(this.id) === owner) {
                this.#live.starting.delete(this.id);
                functions?.close();
                if (delivery.state === 'queued' && !(error instanceof PairingRevokedError)) {
                    await this.stopLive(sessionId).catch(() => {});
                }
            }
            throw error;
        }
        if (this.#live.closed) throw new PairingRevokedError();
        if (this.#live.starting.get(this.id) !== owner)
            throw new NearcordError('Live stopped before connection.', { code: 'live_inactive' });
        this.#live.starting.delete(this.id);
        try {
            if (typeof reply.sdp !== 'string') throw new TypeError('Missing SDP answer.');
            assertAudioSdp(reply.sdp);
            this.#live.retire(this.id);
            this.#live.calls.set(this.id, owner);
            functions?.start(this.#functionChannel(sessionId).rpc);
            return reply.sdp;
        } catch (cause) {
            functions?.close();
            await this.stopLive(sessionId).catch(() => {});
            throw new NearcordError('Bridge returned an invalid Live SDP answer.', { code: 'invalid_response', cause });
        }
    }

    async appendLiveText(sessionId: string, text: string, role: LiveTextRole, signal?: AbortSignal): Promise<void> {
        assertSafeText(text, 8192);
        if (!text.trim() || (role !== 'user' && role !== 'developer')) {
            throw new TypeError('Invalid Live text or role.');
        }
        const reply = await this.#transport.requestJson(
            `/v1/threads/${this.id}/live/text`,
            { sessionId: liveSessionId(sessionId), role, text },
            { timeoutMs: 30_000, ...(signal && { signal }) },
        );
        if (reply.appended !== true) {
            throw new NearcordError('Bridge did not confirm Live text.', { code: 'invalid_response' });
        }
    }

    async speakLive(sessionId: string, text: string, signal?: AbortSignal): Promise<void> {
        assertSafeText(text, 8192);
        if (!text.trim()) throw new TypeError('Expected non-empty speech.');
        const reply = await this.#transport.requestJson(
            `/v1/threads/${this.id}/live/speech`,
            { sessionId: liveSessionId(sessionId), text },
            { timeoutMs: 30_000, ...(signal && { signal }) },
        );
        if (reply.requested !== true)
            throw new NearcordError('Live speech request was not acknowledged.', { code: 'invalid_response' });
    }

    #functionChannel(sessionId: string) {
        const owner = this.#live.calls.get(this.id);
        liveSessionId(sessionId);
        const active = () => {
            if (!owner || owner.sessionId !== sessionId || this.#live.calls.get(this.id) !== owner)
                throw new NearcordError('No matching Live session.', { code: 'live_inactive' });
        };
        const rpc = (path: string, fields: Record<string, unknown>, abort?: AbortSignal) => {
            active();
            return this.#transport.requestJson(
                `/v1/threads/${this.id}/live/${path}`,
                { sessionId, ...fields },
                { timeoutMs: 20_000, maxResponseBytes: 48 * 1024, ...(abort && { signal: abort }) },
            );
        };
        return { active, rpc, managed: !!owner?.functions };
    }

    async liveFunctionDiagnostics(sessionId: string, signal?: AbortSignal): Promise<LiveFunctionDiagnostics> {
        const { active, rpc } = this.#functionChannel(sessionId);
        const reply = await rpc('functions/diagnostics', {}, signal);
        active();
        return liveDiagnostics(reply);
    }

    async nextLiveFunction(sessionId: string, signal?: AbortSignal): Promise<LiveFunctionCall | null> {
        const { active, rpc, managed } = this.#functionChannel(sessionId);
        active();
        if (managed)
            throw new NearcordError('This Live catalog already consumes function requests.', { code: 'live_busy' });
        const { request } = await pollLiveFunctions(rpc, signal);
        active();
        return request;
    }

    async stopLive(sessionId: string, signal?: AbortSignal): Promise<LiveTranscriptLine[] | null> {
        this.#live.retire(this.id, liveSessionId(sessionId));
        const reply = await this.#transport.requestJson(
            `/v1/threads/${this.id}/live/stop`,
            { sessionId: liveSessionId(sessionId) },
            { timeoutMs: 30_000, ...(signal && { signal }) },
        );
        return liveTranscripts(reply);
    }
}
