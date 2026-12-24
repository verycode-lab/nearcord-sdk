import { assertSafeText, utf8Encoder } from './encoding.ts';
import { BridgeOfflineError, InteractionExpiredError, NearcordError } from './errors.ts';
import type {
    LiveFunctionCall,
    LiveFunctionDefinition,
    LiveFunctionDiagnostics,
    LiveFunctionResult,
    LiveRpc,
} from './live.ts';
import { liveDiagnostics, liveFields, pollLiveFunctions, validLiveField } from './live.ts';

/** Bridge diagnostics augmented with local native handler execution count. */
export type LiveFunctionsDiagnostics = Readonly<LiveFunctionDiagnostics & { readonly handlerRuns: number }>;

interface CallIdentity {
    readonly id: string;
    readonly name: string;
    readonly sessionId: string;
    readonly origin: 'codex' | 'app';
    readonly callId: string | null;
    readonly turnId: string | null;
}

/** Metadata only. Delivery describes the Bridge acknowledgement, independently of the handler result. */
export interface LiveCallStatus extends CallIdentity {
    readonly state: 'received' | 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | 'expired';
    readonly delivery: 'pending' | 'confirmed' | 'unconfirmed' | 'not_applicable';
}

export interface LiveHandlerCall extends CallIdentity {
    readonly threadId: string;
    readonly arguments: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
    steer(text: string, signal?: AbortSignal): Promise<void>;
}
export type LiveFunctionHandler = (call: LiveHandlerCall) => LiveFunctionResult | Promise<LiveFunctionResult>;

/** Choose a trusted phrase (up to 4,000 UTF-8 bytes) from a confirmed native result, or null to skip.
 * Only use trusted developer instructions for steering in this mode. */
export type LiveFunctionSpeech = (
    call: LiveCallStatus,
    result: LiveFunctionResult,
    correction: string | null,
) => string | null | Promise<string | null>;

interface SpeechTurn {
    id: string;
    rpc: LiveRpc;
    correction: string | null;
    steering: Promise<void>;
    speech: Promise<void>;
    synced: boolean;
    claimed: boolean;
}

interface Entry {
    definition: LiveFunctionDefinition;
    enabled: boolean;
    oncePerTurn: boolean;
    handler: LiveFunctionHandler;
}

interface Catalog {
    entries: Map<string, Entry>;
    limit: number;
    publish(status: LiveCallStatus): void;
    fail(error: unknown): void;
}

export const bindLiveFunctions = Symbol('bindLiveFunctions');

function inactive(): never {
    throw new NearcordError('No matching Live session.', { code: 'live_inactive' });
}

function checkSize(value: unknown, label: string) {
    if (utf8Encoder.encode(JSON.stringify(value)).length > 32 * 1024)
        throw new RangeError(`Live ${label} exceeds 32 KiB.`);
}

/** One managed catalog per Live session. Register all handlers before creating the voice thread. */
export class LiveFunctions {
    readonly #catalog: Catalog;
    readonly #listeners = new Set<(status: LiveCallStatus) => void>();
    #current: FunctionSession | null = null;

    constructor(options: { maxConcurrentCalls?: number; onError?: (error: unknown) => void } = {}) {
        const { maxConcurrentCalls: limit = 1, onError } = options;
        if (!Number.isInteger(limit) || limit < 1 || limit > 8)
            throw new RangeError('Expected maxConcurrentCalls between 1 and 8.');
        this.#catalog = {
            limit,
            entries: new Map(),
            async fail(error) {
                try {
                    await onError?.(error);
                } catch {
                    /* A developer callback cannot choose the result. */
                }
            },
            publish: (status) => {
                for (const listener of this.#listeners)
                    queueMicrotask(async () => {
                        if (!this.#listeners.has(listener)) return;
                        try {
                            await listener(status);
                        } catch (error) {
                            this.#catalog.fail(error);
                        }
                    });
            },
        };
    }

    get maxConcurrentCalls() {
        return this.#catalog.limit;
    }
    get definitions(): readonly LiveFunctionDefinition[] {
        const definitions = Array.from(this.#catalog.entries.values(), (entry) => entry.definition);
        if (!definitions.length) throw new TypeError('Expected at least one Live function.');
        checkSize(definitions, 'catalog');
        return definitions;
    }
    /** oncePerTurn guards the first native handler start per name, including failures.
     * App actions and calls from a new turn are independent. */
    register(
        definition: LiveFunctionDefinition,
        handler: LiveFunctionHandler,
        options: { enabled?: boolean; oncePerTurn?: boolean } = {},
    ) {
        if (this.#current) throw new NearcordError('Register functions before starting Live.', { code: 'live_busy' });
        const { entries } = this.#catalog;
        const { name, description, parameters } = definition;
        assertSafeText(description, 1024);
        if (
            !validLiveField(name) ||
            !description.trim() ||
            entries.has(name) ||
            entries.size >= 32 ||
            typeof handler !== 'function'
        )
            throw new TypeError('Invalid or duplicate Live function.');
        entries.set(name, {
            definition: Object.freeze({ name, description, parameters: liveFields(parameters, true) }),
            enabled: options.enabled ?? true,
            oncePerTurn: options.oncePerTurn ?? false,
            handler,
        });
    }

    #entry(name: string) {
        const entry = this.#catalog.entries.get(name);
        if (!entry) throw new TypeError('Unknown Live function.');
        return entry;
    }
    enable(name: string) {
        this.#entry(name).enabled = true;
    }
    disable(name: string) {
        this.#entry(name).enabled = false;
    }
    isEnabled(name: string) {
        return this.#entry(name).enabled;
    }
    observeCalls(listener: (status: LiveCallStatus) => void): () => void {
        const subscription = (status: LiveCallStatus) => listener(status);
        this.#listeners.add(subscription);
        return () => {
            this.#listeners.delete(subscription);
        };
    }
    get activeCalls(): readonly LiveCallStatus[] {
        return this.#current?.activeCalls ?? [];
    }
    cancel(id: string): boolean {
        return this.#current?.cancel(id) ?? false;
    }
    /** With functionSpeech, only steer with trusted developer text. Siblings share the correction. */
    async steer(id: string, text: string, signal?: AbortSignal): Promise<void> {
        return (this.#current ?? inactive()).steer(id, text, signal);
    }
    /** Explicit app action. No Codex request, context injection or speech is synthesized. */
    invoke(
        name: string,
        args: Readonly<Record<string, string>> = {},
    ): { id: string; result: Promise<LiveFunctionResult> } {
        return (this.#current ?? inactive()).invoke(name, liveFields(args));
    }
    /** Read Bridge counters and local native handler runs for the active Live session. */
    async diagnostics(signal?: AbortSignal): Promise<LiveFunctionsDiagnostics> {
        return (this.#current ?? inactive()).diagnostics(signal);
    }

    [bindLiveFunctions](threadId: string, sessionId: string, render?: LiveFunctionSpeech) {
        if (this.#current) throw new NearcordError('This Live catalog is already in use.', { code: 'live_busy' });
        const session = new FunctionSession(this.#catalog, threadId, sessionId, render, () => {
            if (this.#current === session) this.#current = null;
        });
        this.#current = session;
        return { start: (rpc: LiveRpc) => session.start(rpc), close: () => session.close() };
    }
}

interface Operation {
    request: LiveFunctionCall | null;
    args: Readonly<Record<string, string>>;
    status: LiveCallStatus;
    controller: AbortController;
    expired: boolean;
    closed: boolean;
    deadline: number;
    timer?: ReturnType<typeof setTimeout>;
    complete?: (result: LiveFunctionResult) => void;
}

interface Completion {
    request: LiveFunctionCall;
    result: LiveFunctionResult;
    status: LiveCallStatus;
    canSpeak: boolean;
}

function validArgs(entry: Entry | undefined, args: Operation['args']): entry is Entry {
    if (!entry) return false;
    const { parameters } = entry.definition;
    return (
        Object.keys(parameters).length === Object.keys(args).length &&
        Object.keys(args).every((key) => Object.hasOwn(parameters, key))
    );
}

function sameRequest(a: LiveFunctionCall, b: LiveFunctionCall) {
    return (
        a.id === b.id &&
        a.name === b.name &&
        a.turnId === b.turnId &&
        a.callId === b.callId &&
        Object.keys(a.arguments).length === Object.keys(b.arguments).length &&
        Object.entries(a.arguments).every(([key, value]) => b.arguments[key] === value)
    );
}

function checkJson(value: unknown, depth = 1): void {
    if (value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value)) return;
    if (
        typeof value !== 'object' ||
        depth > 12 ||
        (!Array.isArray(value) &&
            Object.getPrototypeOf(value) !== Object.prototype &&
            Object.getPrototypeOf(value) !== null)
    )
        throw new TypeError('Expected JSON content up to 12 levels deep.');
    for (const child of Object.values(value)) checkJson(child, depth + 1);
}

function checkedResult(result: LiveFunctionResult): LiveFunctionResult {
    if (result?.success === false) {
        assertSafeText(result.errorMessage, 1024);
        if (result.errorMessage.trim()) return { success: false, errorMessage: result.errorMessage };
    }
    if (
        result?.success !== true ||
        !result.structuredContent ||
        typeof result.structuredContent !== 'object' ||
        Array.isArray(result.structuredContent)
    )
        throw new TypeError('Invalid Live function result.');
    const content = structuredClone(result.structuredContent);
    checkJson(content);
    checkSize(content, 'result');
    return { success: true, structuredContent: content };
}

function callOutcome(op: Operation, result: LiveFunctionResult | undefined) {
    const expired = op.expired || performance.now() >= op.deadline;
    const cancelled = (op.status.state === 'received' && !result) || op.controller.signal.aborted;
    const state = result?.success ? 'succeeded' : expired ? 'expired' : cancelled ? 'cancelled' : 'failed';
    const outcome: LiveFunctionResult =
        state === 'cancelled' || state === 'expired'
            ? { success: false, errorMessage: `Application call ${state}. Do not retry automatically.` }
            : (result ?? {
                  success: false,
                  errorMessage: 'The application could not confirm the result. Do not retry automatically.',
              });
    const canSpeak = op.status.state === 'running' && !!result && !cancelled && !expired;
    return { state, outcome, canSpeak } as const;
}

class FunctionSession {
    readonly #catalog: Catalog;
    readonly #threadId: string;
    readonly #sessionId: string;
    readonly #release: () => void;
    readonly #stop = new AbortController();
    readonly #calls = new Map<string, Operation>();
    readonly #completed = new Map<string, Completion>();
    readonly #invoked = new Set<string>();
    readonly #render: LiveFunctionSpeech | undefined;
    #turn?: SpeechTurn;
    #rpc: LiveRpc | null = null;
    #handlerRuns = 0;
    #started = false;

    constructor(
        catalog: Catalog,
        threadId: string,
        sessionId: string,
        render: LiveFunctionSpeech | undefined,
        release: () => void,
    ) {
        this.#render = render;
        this.#catalog = catalog;
        this.#threadId = threadId;
        this.#sessionId = sessionId;
        this.#release = release;
    }
    start(rpc: LiveRpc) {
        this.#rpc = rpc;
        this.#started = true;
        void this.#poll(rpc).catch((error: unknown) => {
            if (!this.#stop.signal.aborted) this.#catalog.fail(error);
            this.close();
        });
    }
    async diagnostics(signal?: AbortSignal): Promise<LiveFunctionsDiagnostics> {
        if (!this.#started || !this.#rpc || this.#stop.signal.aborted) inactive();
        const abort = signal ? AbortSignal.any([this.#stop.signal, signal]) : this.#stop.signal;
        const reply = await this.#rpc('functions/diagnostics', {}, abort);
        if (this.#stop.signal.aborted) inactive();
        return Object.freeze({ ...liveDiagnostics(reply), handlerRuns: this.#handlerRuns });
    }
    close() {
        if (this.#stop.signal.aborted) return;
        this.#stop.abort();
        for (const op of this.#calls.values()) this.#withdraw(op);
        this.#release();
    }

    get activeCalls() {
        return Array.from(this.#calls.values(), (op) => op.status);
    }

    // Retry transport delivery only. Steering and developer callbacks are never retried.
    async #retry<T>(send: () => Promise<T>): Promise<T> {
        const { signal } = this.#stop;
        for (let attempt = 0; ; attempt++) {
            signal.throwIfAborted();
            try {
                return await send();
            } catch (error) {
                if (!(error instanceof BridgeOfflineError) || attempt >= 4 || signal.aborted) throw error;
                await new Promise<void>((resolve) => {
                    const wake = () => {
                        clearTimeout(timer);
                        signal.removeEventListener('abort', wake);
                        resolve();
                    };
                    const timer = setTimeout(wake, 200 * 2 ** attempt);
                    signal.addEventListener('abort', wake, { once: true });
                });
            }
        }
    }

    async #poll(rpc: LiveRpc) {
        const { signal } = this.#stop;
        while (!signal.aborted) {
            const inFlight = Array.from(this.#calls.values())
                .filter((op) => op.request && !op.closed)
                .map((op) => op.status.id);
            const { request, closed } = await this.#retry(() =>
                pollLiveFunctions(rpc, signal, { inFlight, maxConcurrentCalls: this.#catalog.limit }),
            );
            if (signal.aborted) return;
            for (const id of closed) {
                const op = this.#calls.get(id);
                if (op) this.#withdraw(op);
            }
            if (!request) continue;
            const cached = this.#completed.get(request.callId);
            if (cached && sameRequest(cached.request, request)) {
                await this.#deliver(cached);
                continue;
            }
            if (
                cached ||
                this.#completed.size >= 256 ||
                this.#calls.has(request.id) ||
                Array.from(this.#calls.values()).some((op) => op.status.callId === request.callId) ||
                Array.from(this.#completed.values()).some((item) => item.request.id === request.id)
            )
                throw new NearcordError('Conflicting Live function ID.', { code: 'invalid_response' });
            if (this.#render && request.turnId !== this.#turn?.id)
                this.#turn = {
                    id: request.turnId,
                    rpc,
                    correction: null,
                    steering: Promise.resolve(),
                    speech: Promise.resolve(),
                    synced: true,
                    claimed: false,
                };
            this.#submit(request.id, request.name, request.arguments, request);
        }
    }

    invoke(name: string, args: Operation['args']) {
        if (!this.#started || this.#stop.signal.aborted) inactive();
        if (!validArgs(this.#catalog.entries.get(name), args))
            throw new TypeError('Unknown Live function or invalid arguments.');
        if (Array.from(this.#calls.values()).filter((op) => !op.request).length >= 8)
            throw new NearcordError('Too many app actions.', { code: 'live_busy' });
        const id = crypto.randomUUID();
        const result = new Promise<LiveFunctionResult>((complete) => this.#submit(id, name, args, null, complete));
        return { id, result };
    }

    #submit(
        id: string,
        name: string,
        args: Operation['args'],
        request: LiveFunctionCall | null,
        complete?: Operation['complete'],
    ) {
        const status: LiveCallStatus = Object.freeze({
            id,
            name,
            sessionId: this.#sessionId,
            origin: request ? 'codex' : 'app',
            turnId: request?.turnId ?? null,
            callId: request?.callId ?? null,
            state: 'received',
            delivery: request ? 'pending' : 'not_applicable',
        });
        const op: Operation = {
            request,
            args,
            status,
            controller: new AbortController(),
            closed: false,
            expired: false,
            deadline: request ? performance.now() + request.remainingMs : Infinity,
            ...(complete && { complete }),
        };
        this.#calls.set(id, op);
        this.#catalog.publish(status);
        if (request) op.timer = setTimeout(() => this.cancel(id, true), request.remainingMs);
        queueMicrotask(() => this.#pump());
    }

    #withdraw(op: Operation) {
        op.closed = true;
        this.cancel(op.status.id);
    }

    cancel(id: string, expired = false): boolean {
        const op = this.#calls.get(id);
        if (!op || (op.status.state !== 'received' && op.status.state !== 'running')) return false;
        op.expired = expired || performance.now() >= op.deadline;
        if (op.status.state === 'received') this.#finish(op);
        else {
            this.#update(op, 'cancelling');
            op.controller.abort();
        }
        return true;
    }

    async steer(id: string, text: string, signal?: AbortSignal) {
        const op = this.#calls.get(id);
        if (
            !op?.request ||
            op.status.state !== 'running' ||
            performance.now() >= op.deadline ||
            this.#stop.signal.aborted
        )
            throw new NearcordError('No active Codex turn for this call.', { code: 'no_active_turn' });
        const local = op.controller.signal;
        const abort = signal ? AbortSignal.any([local, signal]) : local;
        const { request } = op;
        const turn = this.#turn;
        if (!turn) return request.steer(text, abort);
        const steering = turn.steering.then(async () => {
            if (
                turn !== this.#turn ||
                turn.id !== request.turnId ||
                op.status.state !== 'running' ||
                performance.now() >= op.deadline ||
                this.#stop.signal.aborted
            )
                throw new NearcordError('No active Codex turn for this call.', { code: 'no_active_turn' });
            turn.synced = false;
            await request.steer(text, abort);
            turn.correction = text;
            turn.synced = true;
        });
        turn.steering = steering.catch(() => {});
        return steering;
    }

    async #speak(turn: SpeechTurn, entry: Completion) {
        const { signal } = this.#stop;
        const { steering } = turn;
        await steering;
        const eligible = () =>
            !signal.aborted && this.#turn === turn && turn.synced && turn.steering === steering && !turn.claimed;
        if (!eligible() || !this.#render) return;
        // Never expose the cached wire value to application code.
        const text = await this.#render(entry.status, structuredClone(entry.result), turn.correction);
        if (text === null || !eligible()) return;
        // Codex v3 truncates standalone speech at 1,000 estimated tokens (4 UTF-8 bytes each).
        assertSafeText(text, 4000);
        if (!text.trim()) throw new TypeError('Expected non-empty speech.');
        // A missing acknowledgement must never cause a second request.
        turn.claimed = true;
        // Live can answer a standalone instruction. Send it only with a selected result.
        if (turn.correction !== null) {
            const context = await turn.rpc('text', { role: 'developer', text: turn.correction }, signal);
            if (context.appended !== true)
                throw new NearcordError('Bridge did not confirm Live text.', { code: 'invalid_response' });
            if (signal.aborted || this.#turn !== turn || turn.steering !== steering) return;
        }
        const reply = await turn.rpc('speech', { text }, signal);
        if (reply.requested !== true)
            throw new NearcordError('Live speech request was not acknowledged.', { code: 'invalid_response' });
    }

    #update(op: Operation, state: LiveCallStatus['state'], delivery = op.status.delivery) {
        op.status = Object.freeze({ ...op.status, state, delivery });
        this.#catalog.publish(op.status);
    }

    #pump() {
        if (this.#stop.signal.aborted) return;
        let slots = this.#catalog.limit;
        for (const { status } of this.#calls.values())
            if (status.state === 'running' || status.state === 'cancelling') slots--;
        for (const op of this.#calls.values()) {
            if (!slots || this.#stop.signal.aborted) break;
            if (op.status.state !== 'received') continue;
            if (performance.now() >= op.deadline) {
                this.cancel(op.status.id, true);
                continue;
            }
            const entry = this.#catalog.entries.get(op.status.name);
            if (!validArgs(entry, op.args) || !entry.enabled) {
                this.#finish(op, { success: false, errorMessage: 'Function disabled or arguments invalid' });
                continue;
            }
            if (op.request && entry.oncePerTurn) {
                const key = `${op.request.turnId}/${op.status.name}`;
                if (this.#invoked.has(key)) {
                    this.#finish(op, { success: false, errorMessage: 'Already invoked in this turn. Do not retry.' });
                    continue;
                }
                this.#invoked.add(key);
            }
            slots--;
            if (op.request) this.#handlerRuns++;
            this.#update(op, 'running');
            void this.#run(op, entry.handler);
        }
    }

    async #run(op: Operation, handler: LiveFunctionHandler) {
        const { id, sessionId, callId, turnId, name, origin } = op.status;
        const { signal } = op.controller;
        let result: LiveFunctionResult | undefined;
        try {
            const value = await handler(
                Object.freeze({
                    id,
                    sessionId,
                    callId,
                    turnId,
                    name,
                    origin,
                    threadId: this.#threadId,
                    arguments: op.args,
                    signal,
                    steer: (text: string, abort?: AbortSignal) => this.steer(id, text, abort),
                }),
            );
            result = checkedResult(value);
        } catch (error) {
            if (!signal.aborted) this.#catalog.fail(error);
        }
        this.#finish(op, result);
    }

    #finish(op: Operation, result?: LiveFunctionResult) {
        clearTimeout(op.timer);
        const { state, outcome, canSpeak } = callOutcome(op, result);
        const deliver = op.request && !op.closed && !this.#stop.signal.aborted;
        this.#update(op, state, op.request && !deliver ? 'unconfirmed' : op.status.delivery);
        if (!deliver) this.#calls.delete(op.status.id);
        if (op.request) {
            const entry = { request: op.request, result: outcome, status: op.status, canSpeak: !!deliver && canSpeak };
            this.#completed.set(op.request.callId, entry);
            if (deliver) void this.#deliver(entry);
        } else op.complete?.(outcome);
        queueMicrotask(() => this.#pump());
    }

    async #deliver(entry: Completion) {
        const { signal } = this.#stop;
        let confirmed = false;
        try {
            confirmed = await this.#retry(() => entry.request.respond(entry.result, signal));
            if (!confirmed && !signal.aborted) this.#catalog.fail(new InteractionExpiredError());
        } catch (error) {
            if (!signal.aborted) this.#catalog.fail(error);
        }
        const delivery = confirmed ? 'confirmed' : 'unconfirmed';
        if (entry.status.delivery !== 'confirmed' && entry.status.delivery !== delivery) {
            entry.status = Object.freeze({ ...entry.status, delivery });
            this.#catalog.publish(entry.status);
            const turn = this.#turn;
            if (confirmed && entry.canSpeak && turn?.id === entry.request.turnId) {
                turn.speech = turn.speech
                    .then(() => this.#speak(turn, entry))
                    .catch((error: unknown) => {
                        if (!signal.aborted) this.#catalog.fail(error);
                    });
            }
        }
        this.#calls.delete(entry.request.id);
    }
}
