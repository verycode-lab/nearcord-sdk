import assert from 'node:assert/strict';
import test from 'node:test';
import {
    BridgeOfflineError,
    Attachment,
    LiveNearcordSession,
    MockNearcordSession,
    NearcordError,
    TurnCancelledError,
    type RelayV2Transport,
} from '../src/index.ts';

test('cancelling a mock turn settles its pending approval and removes it from polling', async () => {
    const session = new MockNearcordSession({
        access: 'full_agent',
        responder: async ({ askInteraction }) => {
            await askInteraction({ turnId: 'native-turn', kind: 'command', data: { availableDecisions: [] } });
            return 'finished';
        },
    });
    const thread = await session.createThread();
    const turn = thread.send({ text: 'review' });
    const events = turn.events[Symbol.asyncIterator]();
    while ((await events.next()).value?.type !== 'interaction_requested') {
        /* wait for request */
    }
    await turn.cancel();
    assert.deepEqual(await thread.pendingInteractions(), []);
    await assert.rejects(turn.result(), TurnCancelledError);
});

test('a slow events consumer receives an explicit overflow while result-only delivery succeeds', async () => {
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
        release = resolve;
    });
    const session = new MockNearcordSession({
        responder: async ({ emitEvent }) => {
            await started;
            for (let i = 0; i < 2048; i++) {
                emitEvent({ type: 'plan_delta', itemId: 'plan', delta: 'more' });
            }
            return 'ok';
        },
    });
    const thread = await session.createThread();
    const turn = thread.send({ text: 'work' });
    const events = turn.events[Symbol.asyncIterator]();
    const first = events.next();
    release();
    assert.equal(await turn.result(), 'ok');
    await first;
    let overflow = false;
    for (let next = await events.next(); !next.done; next = await events.next()) {
        if (next.value.type === 'error') overflow = next.value.error.code === 'event_buffer_overflow';
    }
    assert.equal(overflow, true);
});

test('a session reserves cancellation capacity before sending and reclaims it after confirmed absence', async () => {
    let sent = 0;
    let stage: 'unsent' | 'rejected' | 'queued' = 'unsent';
    const transport = {
        connectionState: 'connected_relay',
        onConnectionState: () => () => {},
        async requestJsonStream(_path: string, _body: unknown, options: { delivery: { state: string } }) {
            options.delivery.state = stage;
            if (stage !== 'unsent') sent++;
            throw new BridgeOfflineError();
        },
        async requestJson(_path: string, body: unknown) {
            assert.deepEqual(body, { reviewOnly: true });
            throw new NearcordError('No active turn', { code: 'no_active_turn', status: 409 });
        },
        close() {},
    };
    const session = new LiveNearcordSession({
        transport: transport as unknown as RelayV2Transport,
        binding: { bridgeId: 'fixture', bridgePublicKey: 'fixture', relayUrl: null, lastLanEndpoint: null },
        grantedAccess: 'full_agent',
        canOpenOnComputer: false,
        onDisconnect: async () => {},
    });
    const thread = session.openThread('owned');
    const review = () => thread.startReview({}, new AbortController().signal);
    try {
        await assert.rejects(review(), BridgeOfflineError);
        stage = 'rejected';
        await assert.rejects(review(), BridgeOfflineError);
        stage = 'queued';
        for (let i = 0; i < 64; i++) await assert.rejects(review(), BridgeOfflineError);
        await assert.rejects(review(), { code: 'too_many_requests' });
        assert.equal(sent, 65);
        await assert.rejects(thread.cancelReview(), { code: 'no_active_turn' });
        await assert.rejects(review(), BridgeOfflineError);
        assert.equal(sent, 66);
    } finally {
        session.close();
    }
});

test('review validation precedes admission on both the live and mock implementations', async () => {
    const transport = {
        connectionState: 'connected_relay',
        onConnectionState: () => () => {},
        requestJsonStream: () => {
            throw new Error('Review reached transport');
        },
    } as unknown as RelayV2Transport;
    const mock = new MockNearcordSession({ access: 'full_agent' });
    const real = new LiveNearcordSession({
        transport,
        binding: mock.binding,
        grantedAccess: 'full_agent',
        canOpenOnComputer: false,
        onDisconnect: async () => {},
    });
    for (const session of [mock, real]) {
        const thread = session.openThread('owned', 'full_agent');
        await assert.rejects(thread.startReview({}, AbortSignal.abort()), TurnCancelledError);
        await assert.rejects(thread.startReview({ target: {}, instructions: 'review' }), TypeError);
        await assert.rejects(thread.startReview({ instructions: 'x'.repeat(16_385) }), RangeError);
    }
});

test('a signalled background mock review owns only its original thread until cancelled', async () => {
    const session = new MockNearcordSession({ access: 'full_agent', backgroundReviews: true });
    const thread = await session.createThread();
    const controller = new AbortController();
    const seen: string[] = [];
    const result = await thread.startReview({ onEvent: (event) => seen.push(event.type) }, controller.signal);
    assert.equal(result.started, true);
    assert.deepEqual(seen, ['turn_started']);
    session.setConnectionState('reconnecting');
    session.setConnectionState('connected_lan');
    const sibling = await session.createThread();
    assert.match(await sibling.send({ text: 'parallel' }).result(), /parallel/);
    await assert.rejects(thread.send({ text: 'busy' }).result(), { code: 'thread_busy' });
    await assert.rejects(thread.startReview(), { code: 'thread_busy' });
    await thread.cancelReview();
    await assert.rejects(thread.cancelReview(), { code: 'no_active_turn' });
    const second = new AbortController();
    const next = await thread.startReview({}, second.signal);
    assert.equal(session.finishReview(thread.id, result.turnId!), false);
    assert.notEqual(result.turnId, next.turnId);
    controller.abort();
    await assert.rejects(thread.startReview(), { code: 'thread_busy' });
    second.abort();
    await assert.rejects(thread.cancelReview(), { code: 'no_active_turn' });
    assert.match(await thread.send({ text: 'free' }).result(), /free/);
    const completed = await thread.startReview();
    assert.equal(session.finishReview(thread.id, completed.turnId!), true);
    await thread.startReview();
    await session.requestAccess('chat');
    await session.requestAccess('full_agent');
    await assert.rejects(thread.cancelReview(), { code: 'no_active_turn' });
    session.close();
    await assert.rejects(thread.startReview(), { code: 'pairing_revoked' });
});

test('mock responses enforce the UTF-8 reply limit before deltas or assistant history', async () => {
    const exact = 'é'.repeat(524_288);
    const mock = new MockNearcordSession({
        responder: ({ request }) => (request.text === 'exact' ? exact : `${exact}!`),
    });
    const thread = await mock.createThread();
    assert.equal((await thread.send({ text: 'exact', stream: false }).result()).length, 524_288);
    const oversized = thread.send({ text: 'overflow' });
    const seen: string[] = [];
    for await (const ev of oversized.events) seen.push(ev.type);
    assert.ok(!seen.includes('delta'));
    await assert.rejects(oversized.result(), { code: 'response_too_large' });
    assert.equal((await thread.history()).messages.filter((m) => m.role === 'assistant').length, 1);
});

test('mock structured turns require an explicit fixture and receive the schema', async () => {
    const outputSchema = { type: 'object', properties: { cards: { type: 'array' } }, required: ['cards'] };
    const request = { text: 'show', outputSchema };
    const plain = await new MockNearcordSession().createThread();
    await assert.rejects(plain.sendStructured(request), { code: 'mock_fixture_required' });
    const custom = await new MockNearcordSession({
        responder: ({ request: turn }) => {
            assert.deepEqual(turn.outputSchema, outputSchema);
            return JSON.stringify({ cards: [] });
        },
    }).createThread();
    assert.deepEqual(await custom.sendStructured(request), { cards: [] });
});

test('mock image history returns canonical per-thread payloads and respects access', async () => {
    const mock = new MockNearcordSession({ access: 'workspace' });
    const thread = await mock.createThread();
    const image = Attachment.jpeg(new Uint8Array([255, 216, 255, ...new Uint8Array(13)]));
    await thread.send({ attachments: [image] }).result();
    const id = (await thread.history()).messages[0]!.imageIds![0]!;
    assert.match(id, /\.jpg$/u);
    assert.deepEqual(await thread.readImage(id), image.toWireObject());
    const other = await mock.createThread();
    await assert.rejects(other.readImage(id), { code: 'not_found' });
    await mock.requestAccess('chat');
    await assert.rejects(thread.readImage(id), { code: 'access_denied' });
});

test('queued approvals, MCP events, foreground reviews and file updates share a scoped turn', async () => {
    const bytes = new TextEncoder().encode('abc');
    const seen: string[] = [];
    let approval = '';
    let turnId = '';
    const session = new MockNearcordSession({
        access: 'full_agent',
        workspaceFiles: { 'old.txt': bytes },
        responder: ({ review, reviewOptions, interactionResponses, turnId: id }) => {
            if (review) {
                assert.equal(reviewOptions?.instructions, 'check changes');
                assert.deepEqual(interactionResponses[approval], { id: approval, decision: 'cancel' });
                assert.equal(id, turnId);
            }
            return {
                reply: review ? 'reviewed' : 'hello',
                updatedFiles: { 'file.txt': bytes },
                deletedPaths: ['old.txt'],
                events: [{ type: 'mcp_tool_progress', itemId: 'item', message: 'check' }],
            };
        },
    });
    const main = await session.createThread();
    const sibling = await session.createThread();
    approval = session.enqueueInteraction(main.id, 'command', { availableDecisions: ['cancel'] });
    assert.deepEqual(await main.pendingInteractions(), []);
    const review = main.startReview({
        instructions: 'check changes',
        onEvent: (event) => {
            seen.push(event.type);
            if (event.type === 'turn_started') ({ turnId } = event);
        },
    });
    const pending = await main.pendingInteractions({ id: approval });
    assert.equal(pending[0]?.turnId, turnId);
    assert.deepEqual(pending[0]?.data.availableDecisions, ['cancel']);
    await assert.rejects(main.respondInteraction(approval, { decision: 'decline' }), {
        code: 'invalid_interaction_response',
    });
    await main.respondInteraction(approval, { decision: 'cancel' });
    assert.deepEqual(await review, { type: 'done', turnId, started: true, reviewThreadId: main.id, reply: 'reviewed' });
    assert.deepEqual(seen, ['turn_started', 'interaction_requested', 'interaction_resolved', 'mcp_tool_progress']);
    assert.deepEqual((await main.history()).messages, []);
    assert.deepEqual(session.readMockWorkspaceFiles(sibling.id), { 'old.txt': bytes });
    bytes.fill(0);
    const snapshot = session.readMockWorkspaceFiles(main.id);
    assert.deepEqual(Object.keys(snapshot), ['file.txt']);
    snapshot['file.txt']?.fill(1);
    const original = await main.readWorkspaceFile('file.txt');
    assert.equal(new TextDecoder().decode(original.bytes), 'abc');
    assert.equal(await main.readWorkspaceFileIfChanged('file.txt', original.sha256), null);
    session.setWorkspaceFile(main.id, 'file.txt', bytes);
    assert.deepEqual((await main.readWorkspaceFileIfChanged('file.txt', original.sha256))?.bytes, bytes);
    session.setWorkspaceFile(main.id, 'file.txt', null);
    assert.deepEqual(session.readMockWorkspaceFiles(main.id), {});
    await assert.rejects(main.openOnComputer(), { code: 'open_unavailable' });
    session.close();
});

test('cancelled, invalid and denied mock turns cannot publish a file or stale history', async () => {
    const session = new MockNearcordSession({
        access: 'full_agent',
        responder: ({ request }) => ({
            reply: 'reply',
            updatedFiles: { 'draft.txt': new Uint8Array(1) },
            ...(request.text === 'bad' && { deletedPaths: ['../invalid'] }),
        }),
    });
    const thread = await session.createThread();
    const controller = new AbortController();
    await assert.rejects(
        thread
            .send({
                text: 'cancel',
                signal: controller.signal,
                onEvent: (ev) => {
                    if (ev.type === 'message_delta') controller.abort();
                },
            })
            .result(),
        TurnCancelledError,
    );
    await assert.rejects(thread.send({ text: 'bad' }).result(), { code: 'mock_error' });
    assert.deepEqual(session.readMockWorkspaceFiles(thread.id), {});
    assert.deepEqual((await thread.history()).messages, []);
    const chat = await session.createThread({ access: 'chat' });
    await assert.rejects(chat.send({ text: 'denied' }).result(), { code: 'access_denied' });
    assert.throws(() => session.setWorkspaceFile(chat.id, 'a.txt', new Uint8Array()), { code: 'access_denied' });
    assert.throws(() => session.enqueueInteraction(chat.id, 'command', {}), { code: 'access_denied' });
    const empty = session.enqueueInteraction(thread.id, 'command', { availableDecisions: [] });
    const pending = thread.startReview();
    await assert.rejects(thread.respondInteraction(empty, { decision: 'cancel' }), {
        code: 'invalid_interaction_response',
    });
    await thread.cancelReview();
    await assert.rejects(pending, TurnCancelledError);
    assert.deepEqual(await thread.pendingInteractions(), []);
    session.setConnectionState('bridge_offline');
    for (const wait of [session.capabilities(), session.listThreads(), thread.history(), session.models()]) {
        await assert.rejects(wait, BridgeOfflineError);
    }
    session.close();
});
