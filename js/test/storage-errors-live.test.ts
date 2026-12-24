import assert from 'node:assert/strict';
import test from 'node:test';
import {
    LiveNearcordSession,
    NearcordError,
    WebStorageAdapter,
    errorFromHttp,
    type RelayV2Transport,
} from '../src/index.ts';

test('encrypted storage fails explicitly without IndexedDB, never falling back to memory', async () => {
    const storage = new WebStorageAdapter();
    await assert.rejects(storage.getItem('device'), /IndexedDB/);
    await assert.rejects(storage.setItem('device', 'value'), /IndexedDB/);
    await assert.rejects(storage.removeItem('device'), /IndexedDB/);
});

test('a busy thread is distinguishable from a rate limit by code and HTTP status', () => {
    for (const [status, code] of [
        [409, 'thread_busy'],
        [409, 'desktop_chat_busy'],
        [429, 'rate_limited'],
    ] as const) {
        const error = errorFromHttp(status, { error: code }, true);
        assert.equal(error.code, code);
        assert.equal(error.status, status);
    }
});

test('voice signaling uses the thread and call ID through negotiation, appended text and retried stop', async () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const offer = 'v=0\r\nm=audio 9 RTP/AVP 0\r\n';
    const answer = 'v=0\r\nm=audio 8 RTP/AVP 0\r\n';
    const lines = [{ id: 'first', role: 'assistant', text: 'Bonjour' }];
    const requests: { path: string; body: unknown }[] = [];
    let stops = 0;
    const transport = {
        async requestJson(path: string, body: unknown) {
            requests.push({ path, body });
            if (path === '/v1/threads/owned/live') return { sdp: answer };
            if (path === '/v1/threads/owned/live/text') return { appended: true };
            assert.equal(path, '/v1/threads/owned/live/stop');
            if (++stops === 1) throw new NearcordError('Connection closed', { code: 'bridge_offline' });
            return { stopped: true, transcriptsComplete: true, transcripts: lines };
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
    await assert.rejects(thread.startLive(id, 'invalid'), TypeError);
    assert.equal(
        await thread.startLive(id, offer, { instructions: 'Translate', includeStartupContext: false }),
        answer,
    );
    await thread.appendLiveText(id, 'Hello', 'user');
    await assert.rejects(thread.stopLive(id), { code: 'bridge_offline' });
    assert.deepEqual(await thread.stopLive(id), lines);
    assert.deepEqual(
        requests.map((r) => r.body),
        [
            { sessionId: id, sdp: offer, instructions: 'Translate', includeStartupContext: false },
            { sessionId: id, role: 'user', text: 'Hello' },
            { sessionId: id },
            { sessionId: id },
        ],
    );
});

test('Live diagnostics reject incomplete, negative and extra values without returning raw data', async () => {
    const snapshot = {
        userFinals: 0,
        handoffs: 1,
        emptyHandoffs: 0,
        delegatedTurns: 1,
        toolRequests: 1,
        rejected: 0,
        issued: 1,
        succeeded: 0,
        failed: 0,
        withdrawn: 0,
        pending: 1,
    };
    let response: unknown;
    const transport = {
        async requestJson(path: string) {
            if (path.endsWith('/live')) return { sdp: 'v=0\r\nm=audio 9 RTP/AVP 0\r\n' };
            return response;
        },
    };
    const thread = new LiveNearcordSession({
        transport: transport as unknown as RelayV2Transport,
        binding: { bridgeId: 'fixture', bridgePublicKey: 'fixture', relayUrl: null, lastLanEndpoint: null },
        grantedAccess: 'chat',
        canOpenOnComputer: false,
        onDisconnect: async () => {},
    }).openThread('owned');
    const id = '11111111-2222-4333-8444-555555555555';
    await thread.startLive(id, 'v=0\r\nm=audio 9 RTP/AVP 0\r\n');
    for (response of [{}, { ...snapshot, handoffs: -1 }, { ...snapshot, text: 'private' }]) {
        await assert.rejects(thread.liveFunctionDiagnostics(id), { code: 'invalid_response' });
    }
});

test('the live smoke command propagates a failed inference', async () => {
    const { reportTurn } = await import(new URL('../scripts/live-smoke.mjs', import.meta.url).href);
    const failure = new Error('inference failed');
    const turn = {
        async *events() {
            yield { type: 'error', error: failure };
        },
        result: async () => {
            throw failure;
        },
    };
    await assert.rejects(reportTurn({ events: turn.events(), result: turn.result }), failure);
});
