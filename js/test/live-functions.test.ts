import assert from 'node:assert/strict';
import test from 'node:test';
import type { LiveFunctionSpeech, LiveCallStatus, LiveHandlerCall, RelayV2Transport } from '../src/index.ts';
import { BridgeOfflineError, LiveFunctions, NearcordError } from '../src/index.ts';
import { LiveNearcordSession } from '../src/session.ts';

const sessionId = crypto.randomUUID();
const sdp = 'v=0\r\nm=audio 9 RTP/AVP 0\r\n';
const definition = { name: 'read', description: 'Read from the app.', parameters: { key: 'Lookup' } };
const success = { success: true, structuredContent: { value: 12 } } as const;
const request = () => ({
    id: crypto.randomUUID(),
    turnId: 'one',
    callId: crypto.randomUUID(),
    name: 'read',
    arguments: { key: 'x' },
    remainingMs: 45000,
});

type Json = Record<string, unknown>;

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { resolve, reject, promise };
}

function fixture() {
    const starts: Json[] = [];
    const steers: Json[] = [];
    const contexts: Json[] = [];
    const speeches: Json[] = [];
    const polls: Json[] = [];
    const replies: Json[] = [];
    const requests: Json[] = [];
    let next: ReturnType<typeof deferred<Json>> | undefined;
    const behavior = {
        start: async () => ({ sdp }),
        steer: async () => ({ steered: true }),
        text: async () => ({ appended: true }),
        speech: async () => ({ requested: true }),
        reply: async () => ({ resolved: true }),
    };
    const transport = {
        async requestJson(path: string, body: Json, { signal }: { signal?: AbortSignal } = {}) {
            if (path.endsWith('/live')) {
                starts.push(body);
                return behavior.start();
            }
            if (path.endsWith('/live/steer')) {
                steers.push(body);
                return behavior.steer();
            }
            if (path.endsWith('/live/text')) {
                contexts.push(body);
                return behavior.text();
            }
            if (path.endsWith('/live/speech')) {
                speeches.push(body);
                return behavior.speech();
            }
            if (path.endsWith('/live/stop')) return { stopped: true };
            if (path.endsWith('/live/functions/respond')) {
                replies.push(body);
                return behavior.reply();
            }
            if (path.endsWith('/live/functions/diagnostics')) {
                return {
                    userFinals: 2,
                    handoffs: 2,
                    emptyHandoffs: 0,
                    delegatedTurns: 1,
                    toolRequests: 2,
                    rejected: 1,
                    issued: 2,
                    succeeded: 1,
                    failed: 1,
                    withdrawn: 0,
                    pending: 0,
                };
            }
            if (!path.endsWith('/live/functions')) throw new Error('Unexpected Live RPC');
            polls.push(body);
            if (requests.length) return requests.shift();
            const waiter = deferred<Json>();
            next = waiter;
            const abort = () => waiter.reject(new Error('Stopped'));
            signal?.addEventListener('abort', abort, { once: true });
            try {
                return await waiter.promise;
            } finally {
                signal?.removeEventListener('abort', abort);
                if (next === waiter) next = undefined;
            }
        },
    };
    const session = new LiveNearcordSession({
        transport: transport as unknown as RelayV2Transport,
        binding: { bridgeId: 'fixture', bridgePublicKey: 'fixture', relayUrl: null, lastLanEndpoint: null },
        grantedAccess: 'chat',
        canOpenOnComputer: false,
        onDisconnect: async () => {},
    });
    const thread = session.openThread('owned');
    return {
        session,
        thread,
        polls,
        starts,
        steers,
        contexts,
        speeches,
        replies,
        behavior,
        start: (liveFunctions: LiveFunctions) => thread.startLive(sessionId, sdp, { liveFunctions }),
        stop: () => thread.stopLive(sessionId),
        push: (response: Json) => {
            if (next) {
                next.resolve(response);
                next = undefined;
            } else requests.push(response);
        },
    };
}

test(
    'direct Live actions share slots, honour permissions and never produce a Codex reply',
    { timeout: 3000 },
    async (t) => {
        const f = fixture();
        t.after(async () => {
            await f.stop();
        });
        for (const maxConcurrentCalls of [0, 1.5, 9]) assert.throws(() => new LiveFunctions({ maxConcurrentCalls }));
        const errors: unknown[] = [];
        const functions = new LiveFunctions({ onError: (error) => errors.push(error) });
        const entered = deferred<LiveHandlerCall>();
        const gate = deferred<void>();
        let runs = 0;
        functions.register(definition, async (call) => {
            runs++;
            entered.resolve(call);
            await gate.promise;
            return { success: true, structuredContent: { value: call.arguments.key } };
        });
        const updates: LiveCallStatus[] = [];
        const unsubscribe = functions.observeCalls((status) => updates.push(status));
        assert.throws(() => functions.invoke('read', { key: 'x' }), { code: 'live_inactive' });
        await f.start(functions);
        assert.throws(() => functions.register(definition, () => success), { code: 'live_busy' });
        await assert.rejects(f.start(functions), { code: 'live_busy' });
        assert.throws(() => functions.invoke('read', {}));
        assert.throws(() => functions.invoke('read', { key: 'x'.repeat(4097) }));
        const args = { key: 'a' };
        const a = functions.invoke('read', args);
        args.key = 'b';
        const current = await entered.promise;
        assert.equal(current.origin, 'app');
        assert.equal(current.turnId, null);
        assert.equal(current.callId, null);
        await assert.rejects(current.steer('Late'), { code: 'no_active_turn' });
        const b = functions.invoke('read', args);
        assert.ok(functions.cancel(b.id));
        assert.equal((await b.result).success, false);
        assert.deepEqual(
            functions.activeCalls.map((call) => call.id),
            [a.id],
        );
        assert.ok(functions.cancel(a.id));
        assert.ok(current.signal.aborted);
        gate.resolve();
        assert.deepEqual(await a.result, { success: true, structuredContent: { value: 'a' } });
        assert.equal(functions.cancel(a.id), false);
        functions.disable('read');
        assert.equal(functions.isEnabled('read'), false);
        const c = functions.invoke('read', args);
        assert.equal((await c.result).success, false);
        assert.deepEqual(
            updates.filter((status) => status.id === c.id).map((status) => status.state),
            ['received', 'failed'],
        );
        assert.ok(
            updates.every((row) => row.delivery === 'not_applicable' && Object.isFrozen(row) && !('arguments' in row)),
        );
        assert.equal(runs, 1);
        unsubscribe();
        const before = updates.length;
        functions.enable('read');
        assert.equal((await functions.invoke('read', args).result).success, true);
        assert.equal(updates.length, before);
        assert.equal(f.replies.length, 0);
        assert.deepEqual(errors, []);
    },
);

test(
    'native calls retry delivery without rerunning handlers and recover an uncertain acknowledgement',
    { timeout: 3000 },
    async (t) => {
        const f = fixture();
        t.after(async () => {
            await f.stop();
        });
        const errors: unknown[] = [];
        const functions = new LiveFunctions({ onError: (error) => errors.push(error) });
        const first = request();
        let runs = 0;
        const data = { value: 12 };
        functions.register(definition, () => {
            runs++;
            return { success: true, structuredContent: data };
        });
        const uncertain = deferred<void>();
        const confirmed = deferred<void>();
        const updates: LiveCallStatus[] = [];
        functions.observeCalls((status) => {
            updates.push(status);
            if (status.delivery === 'unconfirmed') uncertain.resolve();
            if (status.delivery === 'confirmed') confirmed.resolve();
        });
        f.behavior.reply = async () => {
            if (f.replies.length === 1) {
                data.value = 99;
                throw new BridgeOfflineError();
            }
            if (f.replies.length === 2) throw new NearcordError('unknown', { code: 'invalid_response' });
            return { resolved: true };
        };
        await f.start(functions);
        f.push({ request: first });
        await uncertain.promise;
        // End the outstanding full poll. Only the next poll can omit the unacknowledged ID.
        assert.deepEqual(f.polls.at(-1)?.inFlight, [first.id]);
        f.push({ request: null });
        f.push({ request: first });
        await confirmed.promise;
        assert.equal(runs, 1);
        assert.equal(errors.length, 1);
        assert.deepEqual(
            f.replies.map((r) => r.result),
            [success, success, success],
        );
        assert.deepEqual(
            updates.map((status) => status.delivery),
            ['pending', 'pending', 'pending', 'unconfirmed', 'confirmed'],
        );
        assert.equal(functions.activeCalls.length, 0);
    },
);

test('a rejected observer cannot break the app result or stall the next action', { timeout: 3000 }, async (t) => {
    const f = fixture();
    t.after(async () => {
        await f.stop();
    });
    const error = new Error('Observer failed');
    const reported = deferred<unknown>();
    const functions = new LiveFunctions({ onError: (e) => reported.resolve(e) });
    functions.register(definition, () => success);
    const remove = functions.observeCalls(async (status) => {
        if (status.state === 'running') throw error;
    });
    await f.start(functions);
    assert.deepEqual(await functions.invoke('read', { key: 'a' }).result, success);
    assert.equal(await reported.promise, error);
    remove();
    assert.deepEqual(await functions.invoke('read', { key: 'b' }).result, success);
});

test('withdrawal cancels only its own call and stop releases the catalog', { timeout: 3000 }, async (t) => {
    const f = fixture();
    t.after(async () => {
        await f.stop();
    });
    const functions = new LiveFunctions({ maxConcurrentCalls: 2 });
    const a = request(),
        b = request();
    const first = deferred<LiveHandlerCall>(),
        second = deferred<LiveHandlerCall>();
    const cancelled = deferred<void>();
    const updates: LiveCallStatus[] = [];
    functions.observeCalls((status) => {
        updates.push(status);
        if (status.id === a.id && status.state === 'cancelled') cancelled.resolve();
    });
    functions.register(definition, async (call) => {
        (call.id === a.id ? first : second).resolve(call);
        await new Promise<void>((resolve) => call.signal.addEventListener('abort', () => resolve(), { once: true }));
        return { success: false, errorMessage: 'Cancelled' };
    });
    await f.start(functions);
    f.push({ request: a });
    f.push({ request: b });
    const [left, right] = await Promise.all([first.promise, second.promise]);
    assert.deepEqual(f.polls.at(-1), { sessionId, maxConcurrentCalls: 2, inFlight: [a.id, b.id] });
    f.push({ request: null, closed: [a.id] });
    await cancelled.promise;
    assert.equal(left.signal.aborted, true);
    assert.equal(right.signal.aborted, false);
    assert.equal(updates.find((row) => row.id === a.id && row.state === 'cancelled')?.delivery, 'unconfirmed');
    await f.stop();
    assert.equal(right.signal.aborted, true);
    assert.deepEqual(f.replies, []);
    await f.start(functions);
    assert.deepEqual(functions.activeCalls, []);
    f.session.markRevoked();
    assert.throws(() => functions.invoke('read', { key: 'a' }), { code: 'live_inactive' });
});

test('queued native deadline includes time waiting for an app action', { timeout: 3000 }, async (t) => {
    const f = fixture();
    t.after(async () => {
        await f.stop();
    });
    const functions = new LiveFunctions();
    const gate = deferred<void>();
    const done = deferred<LiveCallStatus>();
    const runs: string[] = [];
    functions.register(definition, async (call) => {
        runs.push(call.id);
        await gate.promise;
        return success;
    });
    functions.observeCalls((status) => {
        if (status.delivery === 'confirmed') done.resolve(status);
    });
    await f.start(functions);
    const action = functions.invoke('read', { key: 'app' });
    const queued = { ...request(), remainingMs: 50 };
    const received = deferred<void>();
    functions.observeCalls((status) => {
        if (status.id === queued.id && status.state === 'received') received.resolve();
    });
    f.push({ request: queued });
    await received.promise;
    await assert.rejects(functions.steer(queued.id, 'Only the second value'), { code: 'no_active_turn' });
    assert.equal((await done.promise).state, 'expired');
    assert.deepEqual(runs, [action.id]);
    gate.resolve();
    assert.deepEqual(await action.result, success);
});

test('stop before the SDP answer prevents a late start from attaching the catalog', { timeout: 3000 }, async (t) => {
    const f = fixture();
    t.after(async () => {
        await f.stop();
    });
    const answer = deferred<{ sdp: string }>();
    f.behavior.start = () => answer.promise;
    const functions = new LiveFunctions();
    functions.register(definition, () => success);
    const starting = f.start(functions);
    await f.stop();
    answer.resolve({ sdp });
    await assert.rejects(starting, { code: 'live_inactive' });
    assert.throws(() => functions.invoke('read', { key: 'x' }), { code: 'live_inactive' });
    assert.equal(f.polls.length, 0);
    await f.start(functions);
});

test(
    'confirmed tool speech waits for accepted steering and never alters the cached result',
    { timeout: 3000 },
    async (t) => {
        const f = fixture();
        t.after(async () => {
            await f.stop();
        });
        const first = request();
        const entered = deferred<void>();
        const gate = deferred<void>();
        const steerAck = deferred<{ steered: boolean }>();
        const steerSent = deferred<void>();
        f.behavior.steer = () => {
            steerSent.resolve();
            return steerAck.promise;
        };
        const context = deferred<{ appended: boolean }>();
        const contextSent = deferred<void>();
        const confirmed = deferred<void>();
        const next = deferred<void>();
        f.behavior.text = async () => {
            contextSent.resolve();
            return context.promise;
        };
        const functions = new LiveFunctions();
        functions.observeCalls((status) => {
            if (status.id === first.id && status.delivery === 'confirmed') confirmed.resolve();
        });
        functions.register(definition, async (call) => {
            if (call.id === first.id) {
                entered.resolve();
                await gate.promise;
            }
            return success;
        });
        const selected: (string | null)[] = [];
        const functionSpeech: LiveFunctionSpeech = (status, result, correction) => {
            selected.push(correction);
            assert.equal(status.delivery, 'confirmed');
            assert.ok(result.success);
            const text = correction ?? String(result.structuredContent.value);
            Object.assign(result.structuredContent, { value: 99 });
            return text;
        };
        await assert.rejects(f.thread.startLive(sessionId, sdp, { functionSpeech }), TypeError);
        await assert.rejects(
            f.thread.startLive(sessionId, sdp, {
                liveFunctions: functions.definitions,
                functionSpeech,
            }),
            TypeError,
        );
        await assert.rejects(
            f.thread.startLive(sessionId, sdp, {
                liveFunctions: functions,
                functionSpeech,
                clientManagedHandoffs: false,
            }),
            TypeError,
        );
        await f.thread.startLive(sessionId, sdp, { liveFunctions: functions, functionSpeech });
        assert.deepEqual(f.starts, [
            { sessionId, sdp, liveFunctions: [definition], clientManagedHandoffs: true, delegationAckFiller: false },
        ]);
        f.push({ request: first });
        await entered.promise;
        const correction = 'Only code';
        const steering = functions.steer(first.id, correction);
        await steerSent.promise;
        gate.resolve();
        await confirmed.promise;
        assert.deepEqual(selected, []);
        assert.deepEqual(f.contexts, []);
        steerAck.resolve({ steered: true });
        await contextSent.promise;
        assert.deepEqual(selected, [correction]);
        assert.deepEqual(f.speeches, []);
        assert.deepEqual(f.steers, [{ sessionId, id: first.id, expectedTurnId: first.turnId, text: correction }]);
        assert.deepEqual(f.contexts, [{ sessionId, role: 'developer', text: correction }]);
        const spoken = deferred<void>();
        f.behavior.speech = async () => {
            (f.speeches.length === 1 ? spoken : next).resolve();
            return { requested: true };
        };
        context.resolve({ appended: true });
        await steering;
        await spoken.promise;
        f.push({ request: null });
        f.push({ request: first });
        // A sibling may still run. Its turn already has a spoken answer.
        const sibling = request();
        const siblingDone = deferred<void>();
        functions.observeCalls((status) => {
            if (status.id === sibling.id && status.delivery === 'confirmed') siblingDone.resolve();
        });
        f.push({ request: sibling });
        await siblingDone.promise;
        // Release the poll that still lists the sibling as in flight.
        f.push({ request: null });
        f.push({ request: { ...request(), turnId: 'two' } });
        await next.promise;
        assert.deepEqual(
            f.replies.map((r) => r.result),
            [success, success, success, success],
        );
        assert.deepEqual(f.speeches, [
            { sessionId, text: correction },
            { sessionId, text: '12' },
        ]);
        assert.deepEqual(selected, [correction, null]);
    },
);

test('oncePerTurn consumes one handler start per name, including explicit failures', { timeout: 3000 }, async (t) => {
    const f = fixture();
    t.after(async () => {
        await f.stop();
    });
    const functions = new LiveFunctions({ maxConcurrentCalls: 2 });
    const ids: string[] = [];
    const a = request(),
        b = request(),
        c = { ...request(), turnId: 'two' };
    const done = deferred<void>();
    functions.register(
        definition,
        (call) => {
            ids.push(call.id);
            return { success: false, errorMessage: 'Not available' };
        },
        { oncePerTurn: true },
    );
    const rendered: string[] = [];
    await f.thread.startLive(sessionId, sdp, {
        liveFunctions: functions,
        functionSpeech(status, result) {
            rendered.push(status.id);
            return result.success ? null : result.errorMessage;
        },
    });
    f.behavior.speech = async () => {
        if (f.speeches.length === 2) done.resolve();
        return { requested: true };
    };
    const both = deferred<void>();
    let replies = 0;
    functions.observeCalls((s) => {
        if (s.delivery === 'confirmed' && ++replies === 2) both.resolve();
    });
    f.push({ request: a });
    f.push({ request: b });
    await both.promise;
    assert.deepEqual(ids, [a.id]);
    assert.deepEqual(f.replies.find((r) => r.id === b.id)?.result, {
        success: false,
        errorMessage: 'Already invoked in this turn. Do not retry.',
    });
    const tap = functions.invoke('read', { key: 'x' });
    await tap.result;
    f.push({ request: null });
    f.push({ request: c });
    await done.promise;
    assert.deepEqual(ids, [a.id, tap.id, c.id]);
    assert.deepEqual(rendered, [a.id, c.id]);
    assert.deepEqual(f.starts[0]?.liveFunctions, [definition]);
});

test(
    'unconfirmed and internal outcomes never reach speech, a lost speech ack is not retried',
    { timeout: 3000 },
    async (t) => {
        const f = fixture();
        t.after(async () => {
            await f.stop();
        });
        const lost = new BridgeOfflineError();
        const errors: unknown[] = [];
        const functions = new LiveFunctions({ onError: (error) => errors.push(error) });
        const events: string[] = [];
        const thrown = new Error('private');
        const rendererError = new Error('bad phrase');
        functions.register(definition, (call) => {
            const { key } = call.arguments;
            if (key === 'throw') throw thrown;
            return { success: false, errorMessage: String(key) };
        });
        await f.thread.startLive(sessionId, sdp, {
            liveFunctions: functions,
            delegationAckFiller: true,
            functionSpeech: (_, result) => {
                assert.ok(!result.success);
                events.push(result.errorMessage);
                if (result.errorMessage === 'skip') return null;
                if (result.errorMessage === 'invalid') throw rendererError;
                if (result.errorMessage === 'long') return `${'é'.repeat(2000)}x`;
                if (result.errorMessage === 'limit') return 'é'.repeat(2000);
                return result.errorMessage;
            },
        });
        assert.equal(f.starts[0]?.delegationAckFiller, true);
        const send = async (key: string, turnId = 'one') => {
            const item = { ...request(), arguments: { key }, turnId };
            const done = deferred<void>();
            const stop = functions.observeCalls((s) => {
                if (s.id === item.id && (s.delivery === 'confirmed' || s.delivery === 'unconfirmed')) done.resolve();
            });
            f.push({ request: null });
            f.push({ request: item });
            await done.promise;
            stop();
            await new Promise<void>((resolve) => setImmediate(resolve));
        };
        functions.disable('read');
        await send('disabled');
        functions.enable('read');
        await send('throw');
        f.behavior.reply = async () => ({ resolved: false });
        await send('stale');
        f.behavior.reply = async () => ({ resolved: true });
        await send('skip');
        f.behavior.speech = async () => {
            throw lost;
        };
        await send('No clock');
        await send('Do not repeat');
        f.behavior.speech = async () => ({ requested: true });
        await send('invalid', 'two');
        await send('long', 'three');
        await send('limit', 'three');
        await send('Unavailable', 'four');
        assert.deepEqual(events, ['skip', 'No clock', 'invalid', 'long', 'limit', 'Unavailable']);
        assert.deepEqual(
            f.speeches.map((s) => s.text),
            ['No clock', 'é'.repeat(2000), 'Unavailable'],
        );
        assert.equal(errors.length, 5);
        assert.ok(errors[4] instanceof RangeError);
        assert.equal(errors[0], thrown);
        assert.equal((errors[1] as NearcordError).code, 'interaction_expired');
        assert.equal(errors[2], lost);
        assert.equal(errors[3], rendererError);
    },
);

test(
    'failed steering suppresses speech and a Live context error preserves accepted steering',
    { timeout: 3000 },
    async (t) => {
        const f = fixture();
        t.after(async () => {
            await f.stop();
        });
        const errors: unknown[] = [];
        const functions = new LiveFunctions({ onError: (error) => errors.push(error) });
        functions.register(definition, async (call) => {
            if (call.turnId === 'rejected') await assert.rejects(call.steer('Only code'), { code: 'no_active_turn' });
            if (call.turnId === 'missing' || call.turnId === 'skip') await call.steer('Only code');
            return success;
        });
        await f.thread.startLive(sessionId, sdp, {
            liveFunctions: functions,
            functionSpeech: (call) => (call.turnId === 'skip' ? null : call.turnId),
        });
        for (const turnId of ['rejected', 'skip', 'missing', 'ok']) {
            const done = deferred<void>();
            const remove = functions.observeCalls((status) => {
                if (status.delivery === 'confirmed') done.resolve();
            });
            f.behavior.steer = async () => ({ steered: turnId !== 'rejected' });
            f.behavior.text = async () => ({ appended: false });
            f.push({ request: null });
            f.push({ request: { ...request(), turnId } });
            await done.promise;
            remove();
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        assert.deepEqual(
            f.replies.map((r) => r.result),
            [success, success, success, success],
        );
        assert.deepEqual(f.contexts, [{ sessionId, role: 'developer', text: 'Only code' }]);
        assert.deepEqual(f.speeches, [{ sessionId, text: 'ok' }]);
        assert.deepEqual(
            errors.map((e) => (e as NearcordError).code),
            ['invalid_response'],
        );
    },
);

test(
    'stop invalidates a delayed speech selection even after the session ID is reused',
    { timeout: 3000 },
    async (t) => {
        const f = fixture();
        t.after(async () => {
            await f.stop();
        });
        const functions = new LiveFunctions();
        functions.register(definition, () => success);
        const started = deferred<void>();
        const gate = deferred<string>();
        await f.thread.startLive(sessionId, sdp, {
            liveFunctions: functions,
            functionSpeech: () => {
                started.resolve();
                return gate.promise;
            },
        });
        f.push({ request: request() });
        await started.promise;
        await f.stop();
        const done = deferred<void>();
        await f.thread.startLive(sessionId, sdp, { liveFunctions: functions, functionSpeech: () => 'New' });
        f.behavior.speech = async () => {
            done.resolve();
            return { requested: true };
        };
        gate.resolve('Old');
        f.push({ request: request() });
        await done.promise;
        assert.deepEqual(f.speeches, [{ sessionId, text: 'New' }]);
    },
);

test(
    'LiveFunctions.diagnostics() returns Bridge counters plus local native handlerRuns',
    { timeout: 3000 },
    async (t) => {
        const f = fixture();
        t.after(async () => {
            await f.stop();
        });
        const functions = new LiveFunctions({ maxConcurrentCalls: 2 });
        functions.register(definition, () => success, { oncePerTurn: true });
        await assert.rejects(() => functions.diagnostics(), { code: 'live_inactive' });

        await f.start(functions);
        const first = request();
        const duplicate = request();
        const bothDone = deferred<void>();
        let confirmed = 0;
        functions.observeCalls((status) => {
            if (status.origin === 'codex' && status.delivery === 'confirmed' && ++confirmed === 2) bothDone.resolve();
        });
        f.push({ request: first });
        f.push({ request: duplicate });
        await bothDone.promise;

        // App-origin invoke must NOT increment native handlerRuns
        await functions.invoke('read', { key: 'local' }).result;

        const diag = await functions.diagnostics();
        assert.equal(diag.issued, 2);
        assert.equal(diag.handlerRuns, 1);
        assert.equal(diag.succeeded, 1);
        assert.equal(diag.failed, 1);
        assert.ok(Object.isFrozen(diag));
    },
);
