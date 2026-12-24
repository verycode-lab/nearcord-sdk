import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeBase64, encodeBase64Url, isValidLanEndpoint, utf8Encoder } from '../src/encoding.ts';
import type {
    RelayV2Transport,
    WebSocketCloseEventLike,
    WebSocketFactory,
    WebSocketLike,
    WebSocketMessageEventLike,
} from '../src/index.ts';
import {
    AppUnauthorizedError,
    BridgeOfflineError,
    FLAG_DATA,
    FLAG_END_OF_BODY,
    HandshakeFailedError,
    LiveNearcordSession,
    MSG_RESP_HEAD,
    MSG_STREAM_DELTA,
    MSG_STREAM_END,
    MSG_STREAM_START,
    MemoryStorage,
    NearcordClient,
    NearcordError,
    PairingRevokedError,
    RateLimitedError,
    RelayV2Transport as LiveTransport,
    SessionExpiredError,
    TurnCancelledError,
    loadNearcordProto,
} from '../src/index.ts';
import { encodeRequestBody } from '../src/relay-transport.ts';
import { createFreshDeviceState, saveDeviceState } from '../src/storage.ts';

test('RPC request budgets match native SDKs at the UTF-8 byte boundary', () => {
    for (const [route, kib] of [
        ['history', 96],
        ['live/text', 96],
        ['live', 1024],
        ['messages', 12288],
        ['steer', 12288],
        ['interactions/respond', 32768],
    ] as const) {
        const path = `/v1/threads/a/${route}`;
        const budget = kib * 1024;
        const x = `é${'a'.repeat(budget - utf8Encoder.encode(JSON.stringify({ x: 'é' })).length)}`;
        assert.equal(encodeRequestBody(path, { x }, false).length, budget);
        assert.throws(() => encodeRequestBody(path, { x: `${x}!` }, false), RangeError);
    }
    assert.throws(() => encodeRequestBody('/v1/signage', { x: 'a'.repeat(10 * 1024 * 1024) }, false), RangeError);
    assert.equal(encodeRequestBody('/v1/capabilities', {}, true).length, 0);
    assert.throws(() => encodeRequestBody('/v1/capabilities', { ignored: true }, true), TypeError);
});

function validCapabilitiesPayload(): Record<string, unknown> {
    return {
        protocolVersion: 2,
        bridgeVersion: '0.12.0',
        defaultHarness: 'codex',
        harnesses: [
            {
                id: 'codex',
                name: 'OpenAI Codex',
                enabled: true,
                status: 'ready',
                capabilities: {
                    streaming: true,
                    acceptedMediaTypes: ['image/jpeg', 'image/png', 'application/json'],
                    structuredOutput: true,
                    voiceLive: true,
                    liveFunctions: true,
                    liveSpeech: true,
                    liveTransport: 'openai-webrtc-sdp',
                    interactiveAgent: true,
                    turnEvents: true,
                    maxAccess: 'full_agent',
                },
            },
        ],
    };
}

function makeSession(handler: (path: string, body?: Record<string, unknown>) => unknown): LiveNearcordSession {
    const transport = {
        connectionState: 'connected_relay',
        onConnectionState: () => () => {},
        async requestJson(path: string, body?: Record<string, unknown>) {
            return handler(path, body) as Record<string, unknown>;
        },
        close() {},
    };
    return new LiveNearcordSession({
        transport: transport as unknown as RelayV2Transport,
        binding: { bridgeId: 'fixture', bridgePublicKey: 'fixture', relayUrl: null, lastLanEndpoint: null },
        grantedAccess: 'full_agent',
        canOpenOnComputer: true,
        onDisconnect: async () => {},
    });
}

test('isValidLanEndpoint strictly validates IPv4 private/loopback and RFC 4291 IPv6 addresses', () => {
    for (const valid of [
        '127.0.0.1:8443',
        '10.0.0.1:443',
        '172.16.0.1:8443',
        '172.31.255.254:65535',
        '192.168.1.42:8443',
        '[::1]:8443',
        '[0:0:0:0:0:0:0:1]:8443',
        '[fe80::1]:8443',
        '[FE80::abcd:1]:443',
        '[febf::1]:8443',
        '[fc00::1]:8443',
        '[fd12:3456:789a::1]:8443',
    ]) {
        assert.equal(isValidLanEndpoint(valid), true, `Expected valid LAN endpoint: ${valid}`);
    }

    for (const invalid of [
        '',
        '8.8.8.8:8443',
        '172.32.0.1:8443',
        '192.168.1.1:0',
        '192.168.1.1:65536',
        '010.0.0.1:8443',
        'http://192.168.1.1:8443',
        '[fe80::::::]:8443',
        '[fc:::1]:8443',
        '[fc::1]:8443',
        '[fec0::1]:8443',
        '[2001:db8::1]:8443',
        '[fe80:1:2:3:4:5:6:7:8]:8443',
        '[::ffff:192.168.1.1]:8443',
    ]) {
        assert.equal(isValidLanEndpoint(invalid), false, `Expected invalid LAN endpoint: ${invalid}`);
    }
});

test('NearcordClient.forget() deletes corrupt storage entries and preserves healthy unpaired identities', async () => {
    const proto = await loadNearcordProto();
    const key = 'device-v5:com.nearcord.forget';

    for (const corruptValue of [
        '',
        '{not-json',
        'null',
        '[]',
        JSON.stringify({ version: 2 }),
        JSON.stringify({
            version: 3,
            deviceSecret: encodeBase64Url(new Uint8Array(32).fill(1)),
            devicePublic: encodeBase64Url(new Uint8Array(32).fill(2)),
            ownerKey: encodeBase64Url(new Uint8Array(32).fill(3)),
            pairing: false,
        }),
    ]) {
        const storage = new MemoryStorage();
        storage.setItem(key, corruptValue);
        const client = new NearcordClient({
            appId: 'com.nearcord.forget',
            appName: 'Forget Test',
            storage,
        });
        await assert.rejects(() => client.restoreSession(), /stored device/i);
        assert.equal(storage.getItem(key), corruptValue);
        await client.forget();
        assert.equal(storage.getItem(key), null, `Corrupt storage entry should be removed: ${corruptValue}`);
    }

    // Corrupt lastLanEndpoint inside stored pairing also causes forget() to wipe the corrupt record.
    const badBindingStorage = new MemoryStorage();
    const fresh = createFreshDeviceState(proto);
    const bridgeIdPair = proto.generateIdentity();
    const bridgePublicKey = encodeBase64Url(bridgeIdPair.publicKey);
    const bridgeId = proto.bridgeIdFromPublicKey(bridgeIdPair.publicKey);
    await saveDeviceState(badBindingStorage, key, {
        ...fresh,
        pairing: {
            grantId: encodeBase64Url(new Uint8Array(32).fill(4)),
            bearerToken: encodeBase64Url(new Uint8Array(32).fill(5)),
            grantedAccess: 'chat',
            canOpenOnComputer: false,
            binding: {
                bridgeId,
                bridgePublicKey,
                identityPin: encodeBase64Url(proto.identityPin(bridgeIdPair.secretKey)),
                relayUrl: 'wss://relay.nearcord.com/v2/client',
                lastLanEndpoint: '[fe80::::::]:8443',
            },
        },
    });
    const badBindingClient = new NearcordClient({
        appId: 'com.nearcord.forget',
        appName: 'Forget Test',
        storage: badBindingStorage,
    });
    await badBindingClient.forget();
    assert.equal(badBindingStorage.getItem(key), null);

    // Healthy unpaired state (pairing: null) preserves durable identity and ownerKey.
    const healthyStorage = new MemoryStorage();
    await saveDeviceState(healthyStorage, key, fresh);
    const before = healthyStorage.getItem(key);
    const healthyClient = new NearcordClient({
        appId: 'com.nearcord.forget',
        appName: 'Forget Test',
        storage: healthyStorage,
    });
    await healthyClient.forget();
    assert.equal(healthyStorage.getItem(key), before);
});

test('LiveNearcordSession forwards and validates harnessId across all harness-scoped methods', async () => {
    const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
    const session = makeSession((path, body) => {
        calls.push({ path, ...(body !== undefined ? { body } : {}) });
        if (path === '/v1/projects') return { projects: [] };
        if (path === '/v1/collaboration-modes') return { modes: [] };
        if (path === '/v1/skills') return { skills: [] };
        if (path === '/v1/models') return { models: [], defaults: {} };
        if (path === '/v1/voices') return { voices: [], currentVoice: null };
        if (path === '/v1/voices/select') return { currentVoice: body?.voice };
        if (path === '/v1/threads/list') return { chats: [], nextCursor: null };
        if (path === '/v1/threads') return { threadId: 'thr_1', access: 'full_agent' };
        return {};
    });

    await session.listProjects('codex');
    await session.collaborationModes('codex');
    await session.skills('codex');
    await session.listProjects();
    await session.collaborationModes();
    await session.skills();

    assert.deepEqual(calls, [
        { path: '/v1/projects', body: { harnessId: 'codex' } },
        { path: '/v1/collaboration-modes', body: { harnessId: 'codex' } },
        { path: '/v1/skills', body: { harnessId: 'codex' } },
        { path: '/v1/projects', body: {} },
        { path: '/v1/collaboration-modes', body: {} },
        { path: '/v1/skills', body: {} },
    ]);

    for (const bad of ['', 'Codex', '1codex', '../bad', 'a'.repeat(65)]) {
        await assert.rejects(() => session.listProjects(bad), TypeError);
        await assert.rejects(() => session.collaborationModes(bad), TypeError);
        await assert.rejects(() => session.skills(bad), TypeError);
        await assert.rejects(() => session.models(bad), TypeError);
        await assert.rejects(() => session.voices(bad), TypeError);
        await assert.rejects(() => session.selectVoice('maple', bad), TypeError);
        await assert.rejects(() => session.listThreads(undefined, bad), TypeError);
        await assert.rejects(() => session.createThread({ harnessId: bad }), TypeError);
    }
});

test('LiveNearcordSession.capabilities() validates v2 Bridge capabilities strictly', async () => {
    let payload: Record<string, unknown> = validCapabilitiesPayload();
    const session = makeSession(() => payload);

    const parsed = await session.capabilities();
    assert.equal(parsed.protocolVersion, 2);
    assert.equal(parsed.defaultHarness, 'codex');
    assert.equal(parsed.harnesses.length, 1);

    const malformedCases: Array<Record<string, unknown>> = [
        { ...validCapabilitiesPayload(), protocolVersion: 1 },
        { ...validCapabilitiesPayload(), bridgeVersion: '   ' },
        { ...validCapabilitiesPayload(), harnesses: [] },
        { ...validCapabilitiesPayload(), defaultHarness: 'missing' },
        {
            ...validCapabilitiesPayload(),
            harnesses: [
                (validCapabilitiesPayload().harnesses as unknown[])[0],
                (validCapabilitiesPayload().harnesses as unknown[])[0],
            ],
        },
        {
            ...validCapabilitiesPayload(),
            harnesses: [
                {
                    ...(validCapabilitiesPayload().harnesses as Record<string, unknown>[])[0],
                    capabilities: {
                        ...((validCapabilitiesPayload().harnesses as Record<string, unknown>[])[0]!
                            .capabilities as Record<string, unknown>),
                        acceptedMediaTypes: ['image/*'],
                    },
                },
            ],
        },
        {
            ...validCapabilitiesPayload(),
            harnesses: [
                {
                    ...(validCapabilitiesPayload().harnesses as Record<string, unknown>[])[0],
                    capabilities: {
                        ...((validCapabilitiesPayload().harnesses as Record<string, unknown>[])[0]!
                            .capabilities as Record<string, unknown>),
                        maxAccess: 'root',
                    },
                },
            ],
        },
    ];

    for (const malformed of malformedCases) {
        payload = malformed;
        await assert.rejects(
            () => session.capabilities(),
            (err: unknown) => err instanceof NearcordError && err.code === 'invalid_response',
        );
    }
});

test('LiveNearcordSession validates titles, voices, and Bridge mutation confirmations', async () => {
    let confirm = true;
    const session = makeSession((path, body) => {
        if (path.endsWith('/rename')) return confirm ? { renamed: true } : {};
        if (path.endsWith('/archive')) return confirm ? { archived: true } : { archived: false };
        if (path.endsWith('/open-on-computer')) return confirm ? { opened: true } : {};
        if (path === '/v1/voices/select') return { currentVoice: confirm ? body?.voice : 'other' };
        if (path === '/v1/threads') return { threadId: 'thr_ok', access: 'chat' };
        return {};
    });

    const thread = session.openThread('thr_ok');
    await thread.rename('Valid title');
    await thread.archive();
    await thread.openOnComputer();
    await session.selectVoice('maple');

    // Title validation: blank, control chars, > 120 code points (emoji = 1 code point each)
    await assert.rejects(() => thread.rename('   '), TypeError);
    await assert.rejects(() => thread.rename('a'.repeat(121)), TypeError);
    await assert.rejects(() => session.createThread({ title: '   ' }), TypeError);
    await assert.rejects(() => session.createThread({ title: '🚀'.repeat(121) }), TypeError);
    await session.createThread({ title: '🚀'.repeat(120) });

    // Voice ID validation
    for (const badVoice of ['', '-maple', 'bad voice', 'a'.repeat(129)]) {
        await assert.rejects(() => session.selectVoice(badVoice), TypeError);
    }

    // Missing/false confirmations fail closed with invalid_response
    confirm = false;
    for (const op of [
        () => thread.rename('Next title'),
        () => thread.archive(),
        () => thread.openOnComputer(),
        () => session.selectVoice('maple'),
    ]) {
        await assert.rejects(op, (err: unknown) => err instanceof NearcordError && err.code === 'invalid_response');
    }
});

test('RelayV2Transport retries transient BridgeOfflineError after 4410 session_expired and stops on terminal errors', async () => {
    const proto = await loadNearcordProto();
    const bridgeIdPair = proto.generateIdentity();
    const deviceIdPair = proto.generateIdentity();
    const bridgePublicKey = encodeBase64Url(bridgeIdPair.publicKey);
    const bridgeId = proto.bridgeIdFromPublicKey(bridgeIdPair.publicKey);

    let connectionCount = 0;
    let activeClose!: (code: number, reason: string) => void;
    let mode: 'transient_then_ok' | 'terminal_4401' = 'transient_then_ok';

    const wsFactory: WebSocketFactory = (): WebSocketLike => {
        connectionCount++;
        const attemptNum = connectionCount;
        const listeners = {
            open: new Set<() => void>(),
            message: new Set<(ev: WebSocketMessageEventLike) => void>(),
            close: new Set<(ev: WebSocketCloseEventLike) => void>(),
            error: new Set<(ev: unknown) => void>(),
        };
        let readyState = 0;
        let closed = false;
        let serverHandle: bigint | null = null;

        const emitClose = (code: number, reason: string) => {
            if (closed) return;
            closed = true;
            readyState = 3;
            if (serverHandle !== null) {
                proto.closeSession(serverHandle);
                serverHandle = null;
            }
            queueMicrotask(() => {
                for (const fn of listeners.close) fn({ code, reason });
            });
        };
        const emitMessage = (data: string | Uint8Array) => {
            queueMicrotask(() => {
                if (closed) return;
                for (const fn of listeners.message) fn({ data });
            });
        };

        queueMicrotask(() => {
            if (closed) return;
            readyState = 1;
            for (const fn of listeners.open) fn();
        });

        return {
            binaryType: 'arraybuffer',
            get readyState() {
                return readyState;
            },
            send(data: string | Uint8Array) {
                if (closed) return;
                if (typeof data === 'string') {
                    if (mode === 'transient_then_ok' && attemptNum === 2) {
                        emitMessage(JSON.stringify({ type: 'error', code: 'bridge_offline' }));
                        emitClose(4404, 'bridge_offline');
                        return;
                    }
                    if (mode === 'terminal_4401' && attemptNum >= 4) {
                        emitMessage(JSON.stringify({ type: 'error', code: 'app_unauthorized' }));
                        emitClose(4401, 'app_unauthorized');
                        return;
                    }
                    activeClose = emitClose;
                    emitMessage(
                        JSON.stringify({
                            type: 'session_ready',
                            sessionId: crypto.randomUUID(),
                            resumeToken: encodeBase64Url(new Uint8Array(32).fill(attemptNum)),
                            resumed: false,
                            lastClientSeq: 0,
                            lastBridgeSeq: 0,
                        }),
                    );
                    return;
                }
                const frame = proto.decodeClientFrame(data);
                if (serverHandle === null) {
                    const accepted = proto.serverAccept(frame.payload, bridgeIdPair.secretKey);
                    serverHandle = accepted.handle;
                    emitMessage(proto.encodeClientFrame(frame.flags, 0n, accepted.serverHello));
                } else {
                    proto.serverFinalize(serverHandle, frame.payload);
                }
            },
            close(code = 1000, reason = '') {
                emitClose(code, reason);
            },
            addEventListener(type: string, listener: (...args: never[]) => void) {
                if (type === 'open') listeners.open.add(listener as () => void);
                if (type === 'message') listeners.message.add(listener as (ev: WebSocketMessageEventLike) => void);
                if (type === 'close') listeners.close.add(listener as (ev: WebSocketCloseEventLike) => void);
                if (type === 'error') listeners.error.add(listener as (ev: unknown) => void);
            },
        };
    };

    const transport = new LiveTransport({
        proto,
        binding: {
            bridgeId,
            bridgePublicKey,
            relayUrl: 'wss://relay.test/v2/client',
            lastLanEndpoint: null,
        },
        appId: 'com.nearcord.reconnect',
        deviceIdentity: deviceIdPair,
        webSocketFactory: wsFactory,
        reconnectWindowMs: 5_000,
    });

    const getCount = () => connectionCount;
    const getState = () => transport.connectionState;

    try {
        await transport.connect();
        assert.equal(getState(), 'connected_relay');
        assert.equal(getCount(), 1);

        // 4410 session_expired -> attempt #2 fails transiently (4404) -> attempt #3 recovers cleanly!
        activeClose(4410, 'session_expired');
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline && !(getCount() === 3 && getState() === 'connected_relay')) {
            await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(getCount(), 3);
        assert.equal(getState(), 'connected_relay');

        // 4410 -> terminal 4401 app_unauthorized stops immediately without retrying again.
        mode = 'terminal_4401';
        activeClose(4410, 'session_expired');
        const termDeadline = Date.now() + 2_000;
        while (Date.now() < termDeadline && getState() !== 'bridge_offline') {
            await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(getCount(), 4);
        assert.equal(getState(), 'bridge_offline');
        await new Promise((r) => setTimeout(r, 400));
        assert.equal(getCount(), 4, 'Terminal 4401 must not trigger further reconnect retries');
        await assert.rejects(() => transport.connect(), AppUnauthorizedError);
    } finally {
        transport.close();
    }
});

test('RelayV2Transport enforces stream state and 1 MiB cumulative text-delta cap in STREAM_DELTA', async () => {
    const proto = await loadNearcordProto();
    const bridgeIdPair = proto.generateIdentity();
    const deviceIdPair = proto.generateIdentity();
    const bridgePublicKey = encodeBase64Url(bridgeIdPair.publicKey);
    const bridgeId = proto.bridgeIdFromPublicKey(bridgeIdPair.publicKey);

    type Mode = 'delta_before_start' | 'delta_during_tail' | 'delta_over_1mib' | 'delta_exact_1mib';
    let mode: Mode = 'delta_before_start';

    const makeTransport = () => {
        const wsFactory: WebSocketFactory = (): WebSocketLike => {
            const listeners = {
                open: new Set<() => void>(),
                message: new Set<(ev: WebSocketMessageEventLike) => void>(),
                close: new Set<(ev: WebSocketCloseEventLike) => void>(),
                error: new Set<(ev: unknown) => void>(),
            };
            let readyState = 0;
            let closed = false;
            let serverHandle: bigint | null = null;
            let serverSeq = 0n;

            const emitMessage = (data: string | Uint8Array) => {
                queueMicrotask(() => {
                    if (closed) return;
                    for (const fn of listeners.message) fn({ data });
                });
            };
            const sendMux = (msgType: number, requestId: number, meta: number, body: Uint8Array) => {
                const mux = proto.encodeMuxFrame(msgType, requestId, meta, body);
                const seq = ++serverSeq;
                const sealed = proto.sealPayload(serverHandle!, FLAG_DATA, seq, mux);
                emitMessage(proto.encodeClientFrame(FLAG_DATA, seq, sealed));
            };

            queueMicrotask(() => {
                if (closed) return;
                readyState = 1;
                for (const fn of listeners.open) fn();
            });

            return {
                binaryType: 'arraybuffer',
                get readyState() {
                    return readyState;
                },
                send(data: string | Uint8Array) {
                    if (closed) return;
                    if (typeof data === 'string') {
                        emitMessage(
                            JSON.stringify({
                                type: 'session_ready',
                                sessionId: crypto.randomUUID(),
                                resumeToken: encodeBase64Url(new Uint8Array(32).fill(7)),
                                resumed: false,
                                lastClientSeq: 0,
                                lastBridgeSeq: 0,
                            }),
                        );
                        return;
                    }
                    const frame = proto.decodeClientFrame(data);
                    if (serverHandle === null) {
                        const accepted = proto.serverAccept(frame.payload, bridgeIdPair.secretKey);
                        serverHandle = accepted.handle;
                        emitMessage(proto.encodeClientFrame(frame.flags, 0n, accepted.serverHello));
                    } else if (frame.flags === 0) {
                        proto.serverFinalize(serverHandle, frame.payload);
                    } else if (frame.flags === FLAG_DATA) {
                        const plain = proto.openPayload(serverHandle, frame.flags, frame.seq, frame.payload);
                        if (!plain) return;
                        const mux = proto.decodeMuxFrame(plain);
                        const reqId = mux.requestId;
                        if (mode === 'delta_before_start') {
                            sendMux(MSG_STREAM_DELTA, reqId, 0, utf8Encoder.encode('early'));
                        } else if (mode === 'delta_during_tail') {
                            sendMux(MSG_STREAM_START, reqId, 200, new Uint8Array(0));
                            sendMux(MSG_STREAM_END, reqId, 200, utf8Encoder.encode('{"type":"done",'));
                            sendMux(MSG_STREAM_DELTA, reqId, 0, utf8Encoder.encode('late'));
                        } else if (mode === 'delta_over_1mib') {
                            sendMux(MSG_STREAM_START, reqId, 200, new Uint8Array(0));
                            const chunk = new Uint8Array(32 * 1024).fill(0x61);
                            for (let i = 0; i < 32; i++) {
                                sendMux(MSG_STREAM_DELTA, reqId, 0, chunk);
                            }
                            // 1 MiB + 1 byte -> must reject with response_too_large!
                            sendMux(MSG_STREAM_DELTA, reqId, 0, new Uint8Array([0x61]));
                        } else if (mode === 'delta_exact_1mib') {
                            sendMux(MSG_STREAM_START, reqId, 200, new Uint8Array(0));
                            const chunk = new Uint8Array(32 * 1024).fill(0x61);
                            for (let i = 0; i < 32; i++) {
                                sendMux(MSG_STREAM_DELTA, reqId, 0, chunk);
                            }
                            sendMux(
                                MSG_STREAM_END,
                                reqId,
                                0x8000 | 200,
                                utf8Encoder.encode(JSON.stringify({ type: 'done', reply: 'ok' })),
                            );
                        }
                    }
                },
                close(code = 1000, reason = '') {
                    if (closed) return;
                    closed = true;
                    readyState = 3;
                    if (serverHandle !== null) {
                        proto.closeSession(serverHandle);
                        serverHandle = null;
                    }
                    queueMicrotask(() => {
                        for (const fn of listeners.close) fn({ code, reason });
                    });
                },
                addEventListener(type: string, listener: (...args: never[]) => void) {
                    if (type === 'open') listeners.open.add(listener as () => void);
                    if (type === 'message') listeners.message.add(listener as (ev: WebSocketMessageEventLike) => void);
                    if (type === 'close') listeners.close.add(listener as (ev: WebSocketCloseEventLike) => void);
                    if (type === 'error') listeners.error.add(listener as (ev: unknown) => void);
                },
            };
        };

        return new LiveTransport({
            proto,
            binding: {
                bridgeId,
                bridgePublicKey,
                relayUrl: 'wss://relay.test/v2/client',
                lastLanEndpoint: null,
            },
            appId: 'com.nearcord.streamcap',
            deviceIdentity: deviceIdPair,
            webSocketFactory: wsFactory,
        });
    };

    for (const [testMode, expectedCode] of [
        ['delta_before_start', 'invalid_frame'],
        ['delta_during_tail', 'invalid_frame'],
        ['delta_over_1mib', 'response_too_large'],
    ] as const) {
        mode = testMode;
        const transport = makeTransport();
        try {
            await assert.rejects(
                () => transport.requestStream('/v1/threads/t1/messages', { text: 'hi' }, () => {}),
                (err: unknown) => err instanceof NearcordError && err.code === expectedCode,
            );
        } finally {
            transport.close();
        }
    }

    mode = 'delta_exact_1mib';
    const okTransport = makeTransport();
    try {
        let received = 0;
        const reply = await okTransport.requestStream('/v1/threads/t1/messages', { text: 'hi' }, (text) => {
            received += text.length;
        });
        assert.equal(reply, 'ok');
        assert.equal(received, 1024 * 1024);
    } finally {
        okTransport.close();
    }
});

test('thread.readImage requires canonical base64url, matching extension and PNG/JPEG/WebP headers up to 8 MiB', async () => {
    const imgId = '01234567-89ab-4cde-8f01-23456789abcd.png';
    let response: Record<string, unknown> = {};
    const session = makeSession(() => response);
    const thread = session.openThread('thr_img');

    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Uint8Array(16)]);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Uint8Array(16)]);
    const webp = new Uint8Array([
        0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    ]);
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00]);

    for (const [ext, mediaType, bytes] of [
        ['png', 'image/png', png],
        ['jpg', 'image/jpeg', jpeg],
        ['webp', 'image/webp', webp],
    ] as const) {
        response = { mediaType, data: encodeBase64Url(bytes) };
        const url = await thread.readImage(imgId.replace('.png', `.${ext}`));
        assert.equal(url.mediaType, mediaType);
        assert.equal(url.data, response.data);
    }

    // Reject invalid base64, mixed alphabet, wrong magic, unsupported mediaType, and > 8 MiB decoded bytes
    const oversizedPng = new Uint8Array(8 * 1024 * 1024 + 1);
    oversizedPng.set(png.subarray(0, 8), 0);
    const badPayloads: Array<Record<string, unknown>> = [
        { mediaType: 'image/gif', data: encodeBase64Url(gif) },
        { mediaType: 'image/jpeg', data: encodeBase64Url(jpeg) },
        { mediaType: 'image/png', data: encodeBase64Url(png), extra: true },
        { mediaType: 'image/png', data: encodeBase64Url(png.subarray(0, 15)) },
        { mediaType: 'image/png', data: encodeBase64(png.subarray(0, 16)) },
        { mediaType: 'image/png', data: 'not valid base64!' },
        { mediaType: 'image/png', data: 'iVBORw0K+abc-def' },
        { mediaType: 'image/png', data: 'iVBORw0K=' },
        { mediaType: 'image/jpeg', data: encodeBase64(png) },
        { mediaType: 'image/svg+xml', data: encodeBase64(utf8Encoder.encode('<svg></svg>')) },
        { mediaType: 'image/png', data: encodeBase64(new Uint8Array(16).fill(0)) },
        { mediaType: 'image/png', data: encodeBase64Url(oversizedPng) },
    ];
    for (const bad of badPayloads) {
        response = bad;
        await assert.rejects(
            () => thread.readImage(imgId),
            (err: unknown) => err instanceof NearcordError && err.code === 'invalid_response',
        );
    }
});

test('LiveNearcordSession exposes cancelReview(threadId) and verifyPairing returns offline on transient transport errors', async () => {
    const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
    let verifyError: Error | null = null;
    let interruptConfirmed = true;
    const session = makeSession((path, body) => {
        calls.push({ path, ...(body !== undefined ? { body } : {}) });
        if (path.endsWith('/interrupt')) return { interrupted: interruptConfirmed };
        if (path === '/v1/session') {
            if (verifyError) throw verifyError;
            return { paired: true, capabilities: { access: 'full_agent', openOnComputer: true } };
        }
        return {};
    });

    await session.cancelReview('thr_rev');
    assert.deepEqual(calls[0], { path: '/v1/threads/thr_rev/interrupt', body: { reviewOnly: true } });
    await assert.rejects(() => session.cancelReview('../bad'), TypeError);

    interruptConfirmed = false;
    await assert.rejects(
        () => session.cancelReview('thr_rev'),
        (err: unknown) => err instanceof NearcordError && err.code === 'invalid_response',
    );

    // Transient transport errors return 'offline' consistently
    for (const err of [
        new BridgeOfflineError(),
        new SessionExpiredError(),
        new RateLimitedError(),
        new NearcordError('closed', { code: 'relay_closed' }),
        new NearcordError('busy', { code: 'busy' }),
        new NearcordError('timeout', { code: 'timeout' }),
    ]) {
        verifyError = err;
        assert.equal(await session.verifyPairing(), 'offline', `Expected offline for ${err.code}`);
    }

    // Security / config / explicit abort errors still reject
    for (const err of [
        new HandshakeFailedError(),
        new AppUnauthorizedError(),
        new TurnCancelledError(),
        new NearcordError('bad', { code: 'invalid_response' }),
    ]) {
        verifyError = err;
        await assert.rejects(
            () => session.verifyPairing(),
            (thrown: unknown) => thrown === err,
        );
    }

    // PairingRevokedError marks revoked and returns 'revoked'
    verifyError = new PairingRevokedError();
    assert.equal(await session.verifyPairing(), 'revoked');
    assert.equal(session.grantedAccess, null);
});

test('NearcordClient passes deviceKind on replacement /v1/session confirmation in #commitPairing', async () => {
    const proto = await loadNearcordProto();
    const bridgeIdPair = proto.generateIdentity();
    const bridgePublicKey = encodeBase64Url(bridgeIdPair.publicKey);
    const bridgeId = proto.bridgeIdFromPublicKey(bridgeIdPair.publicKey);
    const pqPin = encodeBase64Url(proto.identityPin(bridgeIdPair.secretKey));
    const qrSecret = encodeBase64Url(new Uint8Array(32).fill(9));
    const bearerToken = encodeBase64Url(new Uint8Array(32).fill(8));
    const sessionBodies: Array<Record<string, unknown>> = [];

    const wsFactory: WebSocketFactory = (): WebSocketLike => {
        const listeners = {
            open: new Set<() => void>(),
            message: new Set<(ev: WebSocketMessageEventLike) => void>(),
            close: new Set<(ev: WebSocketCloseEventLike) => void>(),
            error: new Set<(ev: unknown) => void>(),
        };
        let readyState = 0;
        let closed = false;
        let serverHandle: bigint | null = null;
        let serverSeq = 0n;

        const emitMessage = (data: string | Uint8Array) => {
            queueMicrotask(() => {
                if (closed) return;
                for (const fn of listeners.message) fn({ data });
            });
        };
        const sendJsonReply = (requestId: number, status: number, body: Record<string, unknown>) => {
            const mux = proto.encodeMuxFrame(
                MSG_RESP_HEAD,
                requestId,
                0x8000 | status,
                utf8Encoder.encode(JSON.stringify(body)),
            );
            const seq = ++serverSeq;
            const sealed = proto.sealPayload(serverHandle!, FLAG_DATA, seq, mux);
            emitMessage(proto.encodeClientFrame(FLAG_DATA, seq, sealed));
        };

        queueMicrotask(() => {
            if (closed) return;
            readyState = 1;
            for (const fn of listeners.open) fn();
        });

        return {
            binaryType: 'arraybuffer',
            get readyState() {
                return readyState;
            },
            send(data: string | Uint8Array) {
                if (closed) return;
                if (typeof data === 'string') {
                    emitMessage(
                        JSON.stringify({
                            type: 'session_ready',
                            sessionId: crypto.randomUUID(),
                            resumeToken: encodeBase64Url(new Uint8Array(32).fill(3)),
                            resumed: false,
                            lastClientSeq: 0,
                            lastBridgeSeq: 0,
                        }),
                    );
                    return;
                }
                const frame = proto.decodeClientFrame(data);
                if (serverHandle === null) {
                    const accepted = proto.serverAccept(frame.payload, bridgeIdPair.secretKey);
                    serverHandle = accepted.handle;
                    emitMessage(proto.encodeClientFrame(frame.flags, 0n, accepted.serverHello));
                } else if (frame.flags === 0) {
                    proto.serverFinalize(serverHandle, frame.payload);
                } else if (frame.flags === FLAG_DATA) {
                    const plain = proto.openPayload(serverHandle, frame.flags, frame.seq, frame.payload);
                    if (!plain) return;
                    const mux = proto.decodeMuxFrame(plain);
                    if ((mux.meta & FLAG_END_OF_BODY) === 0) return;
                    const view = new DataView(mux.body.buffer, mux.body.byteOffset, mux.body.byteLength);
                    const pathLen = view.getUint16(0, false);
                    const path = new TextDecoder().decode(mux.body.subarray(2, 2 + pathLen));
                    const hdrLen = view.getUint16(2 + pathLen, false);
                    const bodyBytes = mux.body.subarray(4 + pathLen + hdrLen);
                    const body = bodyBytes.length
                        ? (JSON.parse(new TextDecoder().decode(bodyBytes)) as Record<string, unknown>)
                        : {};
                    if (path === '/v1/pair') {
                        sendJsonReply(mux.requestId, 200, {
                            token: bearerToken,
                            replacement: true,
                            capabilities: { access: 'chat', openOnComputer: false },
                        });
                    } else if (path === '/v1/session') {
                        sessionBodies.push(body);
                        sendJsonReply(mux.requestId, 200, {
                            paired: true,
                            capabilities: { access: 'chat', openOnComputer: false },
                        });
                    }
                }
            },
            close(code = 1000, reason = '') {
                if (closed) return;
                closed = true;
                readyState = 3;
                if (serverHandle !== null) {
                    proto.closeSession(serverHandle);
                    serverHandle = null;
                }
                queueMicrotask(() => {
                    for (const fn of listeners.close) fn({ code, reason });
                });
            },
            addEventListener(type: string, listener: (...args: never[]) => void) {
                if (type === 'open') listeners.open.add(listener as () => void);
                if (type === 'message') listeners.message.add(listener as (ev: WebSocketMessageEventLike) => void);
                if (type === 'close') listeners.close.add(listener as (ev: WebSocketCloseEventLike) => void);
                if (type === 'error') listeners.error.add(listener as (ev: unknown) => void);
            },
        };
    };

    const client = new NearcordClient({
        appId: 'com.nearcord.devicekind',
        appName: 'DeviceKind Test',
        deviceKind: 'tv',
        storage: new MemoryStorage(),
        webSocketFactory: wsFactory,
    });
    const qrUri = `nearcord://pair?v=4&pq=${pqPin}&bid=${bridgeId}&ik=${bridgePublicKey}&s=${qrSecret}&relay=${encodeURIComponent('wss://relay.test/v2/client')}`;
    const session = await client.pairByUri(qrUri);
    try {
        assert.deepEqual(sessionBodies, [{ deviceKind: 'tv' }]);
    } finally {
        session.close();
    }
});
