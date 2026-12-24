import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { LiveFunctions, MockNearcordSession, InvalidInteractionResponseError } from '../src/index.ts';

const sdp = 'v=0\r\nm=audio 9 RTP/AVP 0\r\n';
const def = { name: 'lookup', description: 'Read the fixture', parameters: { id: 'Product' } };

async function eventually(test: () => boolean) {
    for (let i = 0; i < 200; i++) {
        if (test()) return;
        await delay(10);
    }
    assert.fail('Timed out waiting for mock event');
}

test('Live mock uses the real function scheduler, speech, steering, diagnostics and thread identity', async (t) => {
    const mock = new MockNearcordSession();
    t.after(() => mock.close());
    const errors: unknown[] = [];
    const functions = new LiveFunctions({
        maxConcurrentCalls: 2,
        onError: (error) => {
            errors.push(error);
        },
    });
    const sid = crypto.randomUUID();
    let runs = 0;
    functions.register(
        def,
        async (call) => {
            runs++;
            await call.steer('corrected');
            return { success: true, structuredContent: { sku: call.arguments.id } };
        },
        { oncePerTurn: true },
    );
    const opts = {
        liveFunctions: functions,
        functionSpeech: (_call: unknown, _result: unknown, correction: string | null) => correction,
    };
    assert.equal((await mock.capabilities()).harnesses[0]?.capabilities.liveFunctions, true);
    const plain = await mock.createThread();
    await assert.rejects(plain.startLive(sid, sdp, opts), { status: 409, code: 'live_catalog_mismatch' });
    const thread = await mock.createThread({ mode: 'voice', liveFunctions: functions });
    await assert.rejects(thread.startLive(sid, sdp, { ...opts, clientManagedHandoffs: false }), TypeError);
    assert.equal(await thread.startLive(sid, sdp, opts), sdp);
    await assert.rejects(thread.nextLiveFunction(sid), { code: 'live_busy' });
    await assert.rejects(thread.startLive(crypto.randomUUID(), sdp), { code: 'thread_busy' });
    await assert.rejects(thread.send({ text: 'conflict' }).result(), { code: 'thread_busy' });
    const background = await mock.createThread();
    const seen: string[] = [];
    await background
        .send({
            text: 'parallel',
            onEvent: (event) => {
                if (event.type === 'message_delta') seen.push(event.delta);
            },
        })
        .result();
    assert.equal(seen.join(''), 'Demo reply: parallel');
    await thread.appendLiveText(sid, 'hello', 'user');
    await thread.appendLiveText(sid, 'hidden', 'developer');
    const call = (callId: string) => mock.enqueueLiveFunctionCall(thread.id, def.name, { id: 'x' }, { callId });
    const key = call('first');
    await eventually(() => mock.spokenLivePhrases(thread.id).length > 0);
    assert.deepEqual(mock.liveFunctionResult(thread.id, key), { success: true, structuredContent: { sku: 'x' } });
    assert.equal(call('first'), key);
    const again = call('again');
    await eventually(() => !!mock.liveFunctionResult(thread.id, again));
    assert.equal(mock.liveFunctionResult(thread.id, again)?.success, false);
    assert.equal(runs, 1);
    assert.deepEqual(mock.steeredLiveTexts(thread.id), ['corrected']);
    assert.deepEqual(mock.spokenLivePhrases(thread.id), ['corrected']);
    assert.deepEqual(await functions.diagnostics(), {
        userFinals: 1,
        handoffs: 1,
        emptyHandoffs: 0,
        delegatedTurns: 1,
        toolRequests: 3,
        rejected: 0,
        issued: 2,
        handlerRuns: 1,
        succeeded: 1,
        failed: 1,
        withdrawn: 0,
        pending: 0,
    });
    await thread.speakLive(sid, 'done');
    const lines = await thread.stopLive(sid);
    assert.deepEqual(
        lines?.map((r) => [r.role, r.text]),
        [
            ['user', 'hello'],
            ['assistant', 'corrected'],
            ['assistant', 'done'],
        ],
    );
    assert.deepEqual(await thread.stopLive(sid), lines);
    await assert.rejects(thread.speakLive(sid, 'late'), { code: 'live_inactive' });
    await assert.rejects(functions.diagnostics(), { code: 'live_inactive' });
    assert.deepEqual(errors, []);
});

test('manual polling, abort, replay, deadlines, voice choice, recovery and grant downgrade', async (t) => {
    const mock = new MockNearcordSession({ access: 'workspace' });
    t.after(() => mock.close());
    const other = { name: 'ping', description: 'ping', parameters: {} };
    const thread = await mock.createThread({ liveFunctions: [other, def] });
    const sid = crypto.randomUUID();
    await mock.selectVoice('juniper');
    assert.equal((await mock.voices()).currentVoice, 'juniper');
    await assert.rejects(mock.selectVoice('unknown'), { code: 'invalid_voice' });
    await assert.rejects(thread.startLive(sid, 'invalid'), TypeError);
    await thread.startLive(sid, sdp, { liveFunctions: [def, other] });
    const cancel = new AbortController();
    const pending = thread.nextLiveFunction(sid, cancel.signal);
    cancel.abort();
    await assert.rejects(pending);
    const waiting = thread.nextLiveFunction(sid);
    const id = mock.enqueueLiveFunctionCall(thread.id, def.name, { id: '17' });
    const call = await waiting;
    assert.equal(call?.id, id);
    assert.equal((await thread.nextLiveFunction(sid))?.id, id);
    await call!.steer('more');
    assert.equal(await call!.respond({ success: true, structuredContent: { ready: true } }), true);
    assert.equal(await call!.respond({ success: true, structuredContent: { ready: true } }), true);
    assert.equal(await call!.respond({ success: false, errorMessage: 'late' }), false);
    assert.equal((await thread.liveFunctionDiagnostics(sid)).succeeded, 1);
    mock.enqueueLiveFunctionCall(thread.id, 'ping', {}, { remainingMs: 0 });
    assert.equal((await thread.liveFunctionDiagnostics(sid)).withdrawn, 1);
    const poll = thread.nextLiveFunction(sid);
    await mock.requestAccess('chat');
    await assert.rejects(poll);
    mock.setConnectionState('bridge_offline');
    assert.equal(await mock.verifyPairing(), 'offline');
    mock.setConnectionState('connected_relay');
    assert.equal(await mock.verifyPairing(), 'connected');
    await mock.disconnect();
    assert.equal(await mock.verifyPairing(), 'revoked');
});

test('stop aborts concurrent native handlers and releases the catalog for a fresh call', async (t) => {
    const mock = new MockNearcordSession();
    t.after(() => mock.close());
    const functions = new LiveFunctions({ maxConcurrentCalls: 2 });
    const active: AbortSignal[] = [];
    functions.register(def, async ({ signal }) => {
        active.push(signal);
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        return { success: false, errorMessage: 'stopped' };
    });
    const thread = await mock.createThread({ liveFunctions: functions });
    const sid = crypto.randomUUID();
    await thread.startLive(sid, sdp, { liveFunctions: functions });
    for (const id of ['one', 'two', 'three']) mock.enqueueLiveFunctionCall(thread.id, def.name, { id });
    await eventually(() => active.length === 2);
    assert.equal((await functions.diagnostics()).issued, 2);
    await thread.stopLive(sid);
    assert.ok(active.every((signal) => signal.aborted));
    const next = crypto.randomUUID();
    await thread.startLive(next, sdp, { liveFunctions: functions });
    assert.equal((await functions.diagnostics()).pending, 0);
    await thread.stopLive(next);
    const disabled = new MockNearcordSession({ liveAnswerSdp: null });
    await assert.rejects(disabled.createThread({ mode: 'voice' }), { code: 'live_unavailable' });
    disabled.close();
});

test('mock policy tags require the exact proposed command or network amendment', async (t) => {
    const exec = ['git', 'status'];
    const net = { host: 'example.invalid', action: 'allow' };
    const offers = [
        {
            tag: 'acceptWithExecpolicyAmendment',
            proposed: 'proposedExecpolicyAmendment',
            arg: 'execpolicy_amendment',
            value: exec,
        },
        {
            tag: 'applyNetworkPolicyAmendment',
            proposed: 'proposedNetworkPolicyAmendments',
            arg: 'network_policy_amendment',
            value: net,
        },
    ];
    for (const offer of offers) {
        const { tag, proposed, arg, value } = offer;
        const mock = new MockNearcordSession({
            access: 'full_agent',
            responder: async ({ askInteraction }) => {
                await askInteraction({
                    turnId: 'one',
                    kind: 'command',
                    data: { availableDecisions: [tag], [proposed]: value === net ? [net] : value },
                });
                return 'received';
            },
        });
        t.after(() => mock.close());
        const thread = await mock.createThread();
        const turn = thread.send({ text: 'ask' });
        const { id } = (await thread.pendingInteractions())[0]!;
        await assert.rejects(
            thread.respondInteraction(id, { decision: { [tag]: { [arg]: ['other'] } } }),
            InvalidInteractionResponseError,
        );
        await assert.rejects(
            thread.respondInteraction(id, { decision: { [tag]: { [arg]: value, extra: true } } }),
            InvalidInteractionResponseError,
        );
        await thread.respondInteraction(id, { decision: { [tag]: { [arg]: value } } });
        assert.equal(await turn.result(), 'received');
    }
});

test('voice preview plays offline with no browser peer and keeps only accepted speech', async (t) => {
    const audio: string[] = [];
    const play = async (text: string) => {
        if (text === 'bad clip') throw new Error('Missing fixture');
        audio.push(text);
    };
    const mock = new MockNearcordSession({ liveAudio: () => ({ onSpeech: play }) });
    t.after(() => mock.close());
    const thread = await mock.createThread({ mode: 'voice' });
    const id = crypto.randomUUID();
    assert.equal(await thread.startLive(id, sdp), sdp);
    await thread.appendLiveText(id, 'user message', 'user');
    await thread.speakLive(id, 'local sound');
    await assert.rejects(thread.speakLive(id, 'bad clip'), /Missing fixture/);
    const lines = await thread.stopLive(id);
    assert.deepEqual(
        lines?.map(({ text }) => text),
        ['user message', 'local sound'],
    );
    assert.deepEqual(audio, ['local sound']);
    assert.throws(
        () => new MockNearcordSession({ liveAnswerSdp: null, liveAudio: () => ({ onSpeech: play }) }),
        TypeError,
    );
});

test('abort and stop interrupt a pending playback callback without leaking speech into another call', async (t) => {
    const active: AbortSignal[] = [];
    const mock = new MockNearcordSession({
        liveAudio: () => ({
            onSpeech(_text, signal) {
                active.push(signal);
                return new Promise<void>(() => {});
            },
        }),
    });
    t.after(() => mock.close());
    const thread = await mock.createThread({ mode: 'voice' });
    const id = crypto.randomUUID();
    await thread.startLive(id, sdp);
    const controller = new AbortController();
    const first = thread.speakLive(id, 'interrupted', controller.signal);
    await eventually(() => active.length === 1);
    controller.abort();
    await assert.rejects(first, { name: 'TurnCancelledError' });
    const second = thread.speakLive(id, 'stopped');
    await eventually(() => active.length === 2);
    const cancelled = assert.rejects(second, { name: 'TurnCancelledError' });
    assert.deepEqual(await thread.stopLive(id), []);
    await cancelled;
    assert.ok(active.every((s) => s.aborted));
    const next = crypto.randomUUID();
    await thread.startLive(next, sdp);
    assert.deepEqual(await thread.stopLive(next), []);
    assert.deepEqual(mock.spokenLivePhrases(thread.id), []);
});
