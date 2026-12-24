import type { Socket } from 'node:net';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import test from 'node:test';
import { encodeBase64Url } from '../src/encoding.ts';
import {
    AppUnauthorizedError,
    Attachment,
    BridgeOfflineError,
    HandshakeFailedError,
    MemoryStorage,
    ModelUnsupportedError,
    NearcordClient,
    OriginNotAllowedError,
    PairingDeniedError,
    PairingRevokedError,
    RateLimitedError,
    RelayQuotaExceededError,
    TurnCancelledError,
    UnsupportedMediaTypeError,
    loadNearcordProto,
    type TurnEvent,
    type WebSocketCloseEventLike,
    type WebSocketFactory,
    type WebSocketLike,
    type WebSocketMessageEventLike,
} from '../src/index.ts';
import { MockRelayServer, type MockClientAuthInfo } from './mock-relay.ts';

function fakeJpeg(size: number, seed = 0x42): Uint8Array {
    const b = new Uint8Array(size);
    b[0] = 0xff;
    b[1] = 0xd8;
    b[2] = 0xff;
    b[3] = 0xe0;
    for (let i = 4; i < size; i++) {
        b[i] = (seed + i * 31) & 0xff;
    }
    return b;
}

function fakeWav(size: number, seed = 0x17): Uint8Array {
    const b = new Uint8Array(size);
    b.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    b.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
    for (let i = 12; i < size; i++) {
        b[i] = (seed + i * 19) & 0xff;
    }
    return b;
}

function randomToken43(): string {
    return encodeBase64Url(randomBytes(32));
}

function makeQrUri(mock: MockRelayServer, secret: string): string {
    return (
        `nearcord://pair?v=4&bid=${mock.bridgeId}&pq=${mock.identityPin}` +
        `&ik=${mock.bridgePublicKey}` +
        `&s=${secret}` +
        `&relay=${encodeURIComponent(mock.wsUrl)}`
    );
}

test('QR and stored hybrid pins reject a substituted key before ClientFinish and reject unpinned storage', async () => {
    const proto = await loadNearcordProto();
    const storage = new MemoryStorage();
    const key = 'device-v5:com.nearcord.test';
    const caps = { access: 'chat', openOnComputer: false };
    const relay: MockRelayServer = new MockRelayServer(proto, {
        handleRpc: ({ path }) => {
            if (path === '/v1/pair') return { status: 200, body: { token: randomToken43(), capabilities: caps } };
            assert.equal(path, '/v1/session');
            assert.equal(JSON.parse(storage.getItem(key)!).pairing.binding.identityPin, relay.identityPin);
            return { status: 200, body: { paired: true, capabilities: caps } };
        },
    });
    await relay.start();
    try {
        const config = {
            appId: 'com.nearcord.test',
            appName: 'Test',
            relayUrl: relay.wsUrl,
            allowLoopbackWs: true,
            storage,
        };
        const client = new NearcordClient(config);
        const uri = makeQrUri(relay, randomToken43());
        await assert.rejects(client.pairByUri(uri.replace(relay.identityPin, randomToken43())), HandshakeFailedError);
        assert.equal(relay.completedHandshakes, 0);
        const session = await client.pairByUri(uri);
        assert.equal(session.binding.identityPin, relay.identityPin);
        session.close();
        const original = JSON.parse(storage.getItem(key)!);
        assert.equal(original.version, 5);
        assert.equal(Buffer.from(original.deviceSecret, 'base64url').length, 64);
        const changedDevice = structuredClone(original);
        const seeds = Buffer.from(changedDevice.deviceSecret, 'base64url');
        seeds[45] = seeds[45]! ^ 1;
        changedDevice.deviceSecret = seeds.toString('base64url');
        storage.setItem(key, JSON.stringify(changedDevice));
        await assert.rejects(client.restoreSession(), /invalid/);
        const old = structuredClone(original);
        old.version = 3;
        delete old.pairing.binding.identityPin;
        storage.setItem(key, JSON.stringify(old));
        await assert.rejects(client.restoreSession(), /invalid/);
        assert.equal(relay.completedHandshakes, 1);
        assert.deepEqual(JSON.parse(storage.getItem(key)!), old);
        storage.setItem(key, JSON.stringify(original));
        const restored = await client.restoreSession();
        assert.ok(restored);
        assert.equal(await restored.verifyPairing(), 'connected');
        assert.equal(restored.binding.identityPin, relay.identityPin);
        restored.close();
        assert.deepEqual(JSON.parse(storage.getItem(key)!), original);
        original.pairing.binding.identityPin = randomToken43();
        storage.setItem(key, JSON.stringify(original));
        const changed = await client.restoreSession();
        assert.ok(changed);
        await assert.rejects(changed.verifyPairing(), HandshakeFailedError);
        changed.close();
        assert.equal(relay.completedHandshakes, 2);
        delete original.pairing.binding.identityPin;
        storage.setItem(key, JSON.stringify(original));
        await assert.rejects(client.restoreSession(), /invalid/);
    } finally {
        await relay.stop();
    }
});

test('concurrent first pairings share the installation identity and chat owner', async () => {
    const proto = await loadNearcordProto();
    const devices = new Set<string>();
    const owners = new Set<string>();
    const relay = new MockRelayServer(proto, {
        onClientAuth: ({ device }) => {
            devices.add(device);
        },
        handleRpc: ({ path, body }) => {
            assert.equal(path, '/v1/pair');
            assert.equal(typeof body.ownerKey, 'string');
            owners.add(body.ownerKey as string);
            return { status: 200, body: { token: randomToken43(), capabilities: { access: 'chat' } } };
        },
    });
    await relay.start();
    try {
        const backing = new MemoryStorage();
        const storage = {
            async getItem(key: string) {
                const value = backing.getItem(key);
                await new Promise((resolve) => setTimeout(resolve, 25));
                return value;
            },
            setItem: backing.setItem.bind(backing),
            removeItem: backing.removeItem.bind(backing),
        };
        const options = {
            appId: 'com.nearcord.test',
            appName: 'Test',
            relayUrl: relay.wsUrl,
            allowLoopbackWs: true,
            storage,
        };
        const client = new NearcordClient(options);
        const other = new NearcordClient(options);
        const sessions = await Promise.allSettled([
            client.pairByUri(makeQrUri(relay, randomToken43())),
            client.pairByUri(makeQrUri(relay, randomToken43())),
            other.pairByUri(makeQrUri(relay, randomToken43())),
        ]);
        const opened = sessions.filter((result) => result.status === 'fulfilled');
        const rejected = sessions.filter((result) => result.status === 'rejected');
        opened.forEach((result) => result.value.close());
        assert.equal(opened.length, 1);
        assert.ok(rejected.every((result) => result.reason instanceof HandshakeFailedError));
        assert.equal(devices.size, 1);
        assert.equal(owners.size, 1);
    } finally {
        await relay.stop();
    }
});

/**
 * Minimal zero-dependency RFC 6455 WebSocket client adapter over `node:http`
 * used to verify `authMode: 'headers'` + custom `webSocketFactory` (Node/Electron/Bun).
 */
function createHeaderCapableWsFactory(): WebSocketFactory {
    return (url: string, headers?: Readonly<Record<string, string>>): WebSocketLike => {
        const parsed = new URL(url);
        const key = randomBytes(16).toString('base64');
        const listeners = {
            open: new Set<() => void>(),
            message: new Set<(ev: WebSocketMessageEventLike) => void>(),
            close: new Set<(ev: WebSocketCloseEventLike) => void>(),
            error: new Set<(ev: unknown) => void>(),
        };
        let sock: Socket | null = null;
        let readyState = 0; // CONNECTING
        let rxBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
        let closedEmitted = false;

        const emitClose = (code: number, reason: string) => {
            if (closedEmitted) return;
            closedEmitted = true;
            readyState = 3;
            for (const fn of listeners.close) fn({ code, reason });
        };

        const sendClientFrame = (opcode: number, payload: Buffer) => {
            if (!sock || sock.destroyed) return;
            const mask = randomBytes(4);
            const len = payload.length;
            let hdr: Buffer;
            if (len < 126) {
                hdr = Buffer.allocUnsafe(2);
                hdr[0] = 0x80 | opcode;
                hdr[1] = 0x80 | len;
            } else if (len < 65_536) {
                hdr = Buffer.allocUnsafe(4);
                hdr[0] = 0x80 | opcode;
                hdr[1] = 0x80 | 126;
                hdr.writeUInt16BE(len, 2);
            } else {
                hdr = Buffer.allocUnsafe(10);
                hdr[0] = 0x80 | opcode;
                hdr[1] = 0x80 | 127;
                hdr.writeBigUInt64BE(BigInt(len), 2);
            }
            const masked = Buffer.allocUnsafe(len);
            for (let i = 0; i < len; i++) masked[i] = payload[i]! ^ mask[i & 3]!;
            sock.write(Buffer.concat([hdr, mask, masked]));
        };

        const drainFrames = (chunk: Buffer) => {
            rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk]);
            while (rxBuf.length >= 2) {
                const b0 = rxBuf[0]!;
                const b1 = rxBuf[1]!;
                const opcode = b0 & 0x0f;
                let len = b1 & 0x7f;
                let off = 2;
                if (len === 126) {
                    if (rxBuf.length < 4) break;
                    len = rxBuf.readUInt16BE(2);
                    off = 4;
                } else if (len === 127) {
                    if (rxBuf.length < 10) break;
                    len = Number(rxBuf.readBigUInt64BE(2));
                    off = 10;
                }
                if (rxBuf.length < off + len) break;
                const payload = rxBuf.subarray(off, off + len);
                rxBuf = rxBuf.subarray(off + len);
                if (opcode === 0x1) {
                    const text = payload.toString('utf8');
                    for (const fn of listeners.message) fn({ data: text });
                } else if (opcode === 0x2) {
                    const copy = new Uint8Array(payload.length);
                    copy.set(payload);
                    for (const fn of listeners.message) fn({ data: copy });
                } else if (opcode === 0x8) {
                    const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
                    const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
                    emitClose(code, reason);
                    sock?.end();
                } else if (opcode === 0x9) {
                    sendClientFrame(0xa, payload);
                }
            }
        };

        const req = httpRequest({
            hostname: parsed.hostname,
            port: Number(parsed.port),
            path: parsed.pathname + parsed.search,
            method: 'GET',
            headers: {
                ...headers,
                Connection: 'Upgrade',
                Upgrade: 'websocket',
                'Sec-WebSocket-Key': key,
                'Sec-WebSocket-Version': '13',
            },
        });
        req.on('upgrade', (_res, socket, head) => {
            sock = socket;
            readyState = 1;
            for (const fn of listeners.open) fn();
            if (head.length > 0) drainFrames(head);
            socket.on('data', drainFrames);
            socket.on('close', () => emitClose(1006, ''));
            socket.on('error', (err) => {
                for (const fn of listeners.error) fn(err);
            });
        });
        req.on('error', (err) => {
            for (const fn of listeners.error) fn(err);
            emitClose(1006, 'connect_error');
        });
        req.end();

        return {
            binaryType: 'arraybuffer',
            get readyState() {
                return readyState;
            },
            send(data: string | Uint8Array) {
                if (typeof data === 'string') {
                    sendClientFrame(0x1, Buffer.from(data, 'utf8'));
                } else {
                    sendClientFrame(0x2, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
                }
            },
            close(code = 1000, reason = '') {
                if (readyState >= 2) return;
                readyState = 2;
                const r = Buffer.from(reason, 'utf8');
                const p = Buffer.allocUnsafe(2 + r.length);
                p.writeUInt16BE(code, 0);
                r.copy(p, 2);
                sendClientFrame(0x8, p);
                sock?.end();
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
}

test('E2E QR v4 + first-frame client_auth + full PQ session, UTF-8 streaming, >64KiB STREAM_END, structured output, restoreSession, disconnect', async () => {
    const proto = await loadNearcordProto();
    const bearerToken = randomToken43();
    const qrSecret = randomToken43();
    const authEvents: MockClientAuthInfo[] = [];
    let disconnectedCalled = false;

    // Build an oversized > 72 KiB reply so STREAM_END spans multiple RESP_BODY chunks (> 65_529 B).
    const hugeReply = `UTF-8 reply with accents and emoji 🚀🔧 — ${'café-bearing-'.repeat(6000)}`;
    assert.ok(new TextEncoder().encode(hugeReply).length > 72_000);

    const mock = new MockRelayServer(proto, {
        onClientAuth: (info) => authEvents.push(info),
        handleRpc: (ctx) => {
            if (ctx.path === '/v1/pair') {
                assert.equal(ctx.body.secret, qrSecret);
                assert.equal(ctx.body.appId, 'com.nearcord.livetranslate');
                assert.equal(ctx.body.access, 'chat');
                return {
                    status: 200,
                    body: {
                        token: bearerToken,
                        capabilities: {
                            access: 'chat',
                            openOnComputer: true,
                        },
                    },
                };
            }
            assert.equal(ctx.headers.authorization, `Bearer ${bearerToken}`);
            if (ctx.path === '/v1/capabilities') {
                return {
                    status: 200,
                    body: {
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
                                    acceptedMediaTypes: [
                                        'image/jpeg',
                                        'image/png',
                                        'audio/wav',
                                        'application/pdf',
                                        'application/json',
                                        'text/plain',
                                    ],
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
                    },
                };
            }
            if (ctx.path === '/v1/session') {
                return { status: 200, body: { paired: true, capabilities: { openOnComputer: true, access: 'chat' } } };
            }
            if (ctx.path === '/v1/models') {
                return {
                    status: 200,
                    body: {
                        defaults: { model: 'gpt-5.4', effort: 'medium' },
                        models: [
                            {
                                id: 'gpt-5.4',
                                displayName: 'GPT-5.4',
                                isDefault: true,
                                defaultReasoningEffort: 'medium',
                                supportedReasoningEfforts: ['low', 'medium', 'high'],
                                inputModalities: ['text', 'image'],
                            },
                        ],
                    },
                };
            }
            if (ctx.path === '/v1/voices') {
                return {
                    status: 200,
                    body: { voices: [{ id: 'marin', name: 'Marin' }], currentVoice: 'marin' },
                };
            }
            if (ctx.path === '/v1/threads') {
                return { status: 201, body: { threadId: 'thr_pq_01', access: 'chat' } };
            }
            if (ctx.path === '/v1/threads/thr_pq_01/messages') {
                if (!ctx.body.outputSchema) {
                    ctx.sendDelta('Bonjour, ');
                    ctx.sendDelta('café 🌍! ');
                    return { status: 200, streamReply: hugeReply };
                }
                assert.ok(ctx.body.outputSchema);
                return {
                    status: 200,
                    body: { reply: JSON.stringify({ fault: 'front_wheel_bearing', confidence: 0.94 }) },
                };
            }
            if (ctx.path === '/v1/disconnect') {
                disconnectedCalled = true;
                return { status: 200, body: { ok: true } };
            }
            return { status: 404, body: { error: 'not_found' } };
        },
    });

    await mock.start();
    try {
        const storage = new MemoryStorage();
        const client = new NearcordClient({
            appId: 'com.nearcord.livetranslate',
            appName: 'Live Translate Web',
            relayUrl: mock.wsUrl,
            storage,
            allowLoopbackWs: true,
        });

        const session = await client.pairByUri(makeQrUri(mock, qrSecret));
        assert.equal(authEvents.length, 1);
        assert.equal(authEvents[0]?.mode, 'first-frame');
        assert.equal(authEvents[0]?.app, 'com.nearcord.livetranslate');
        assert.equal(authEvents[0]?.target, mock.bridgeId);
        assert.equal(session.connectionState, 'connected_relay');
        assert.equal(session.canOpenOnComputer, true);
        assert.equal(session.grantedAccess, 'chat');

        const caps = await session.capabilities();
        assert.equal(caps.defaultHarness, 'codex');
        assert.ok(caps.harnesses[0]?.capabilities.acceptedMediaTypes.includes('audio/wav'));

        assert.equal(await session.verifyPairing(), 'connected');
        assert.equal(session.grantedAccess, 'chat');

        const models = await session.models();
        assert.equal(models.defaults?.model, 'gpt-5.4');
        assert.equal(models.models[0]?.displayName, 'GPT-5.4');
        assert.deepEqual(models.models[0]?.supportedReasoningEfforts, ['low', 'medium', 'high']);

        const voices = await session.voices();
        assert.equal(voices.currentVoice, 'marin');

        const thread = await session.createThread({ title: 'PQ Chat' });
        assert.equal(thread.id, 'thr_pq_01');
        assert.equal(thread.access, 'chat');

        // Streaming with UTF-8 multi-byte/emoji deltas + > 64 KiB chunked STREAM_END
        const turn = thread.send({ text: 'Wheel bearing diagnostics' });
        const deltas: string[] = [];
        let streamDone = '';
        for await (const ev of turn.events) {
            if (ev.type === 'delta') deltas.push(ev.text);
            if (ev.type === 'done') streamDone = ev.reply;
        }
        assert.deepEqual(deltas, ['Bonjour, ', 'café 🌍! ']);
        assert.equal(streamDone, hugeReply);
        assert.equal(await turn.result(), hugeReply);

        // Structured JSON output
        const diagnosis = await thread.sendStructured<{ fault: string; confidence: number }>({
            text: 'Return diagnosis JSON',
            outputSchema: {
                type: 'object',
                properties: { fault: { type: 'string' }, confidence: { type: 'number' } },
                required: ['fault', 'confidence'],
            },
        });
        assert.equal(diagnosis.fault, 'front_wheel_bearing');
        assert.equal(diagnosis.confidence, 0.94);

        // Close socket cleanly and restore session from storage on a fresh NearcordClient
        session.close();
        const client2 = new NearcordClient({
            appId: 'com.nearcord.livetranslate',
            appName: 'Live Translate Web',
            relayUrl: mock.wsUrl,
            storage,
            allowLoopbackWs: true,
        });
        const restored = await client2.restoreSession();
        assert.ok(restored !== null);
        assert.equal(await restored.verifyPairing(), 'connected');
        assert.equal(restored.grantedAccess, 'chat');

        // Disconnect wipes storage and notifies bridge
        await restored.disconnect();
        assert.equal(disconnectedCalled, true);
        assert.equal(await client2.restoreSession(), null);
    } finally {
        await mock.stop();
    }
});

test('E2E headers authMode works via custom webSocketFactory (Node/Electron/Bun)', async () => {
    const proto = await loadNearcordProto();
    const bearerToken = randomToken43();
    const qrSecret = randomToken43();
    const authEvents: MockClientAuthInfo[] = [];

    const mock = new MockRelayServer(proto, {
        onClientAuth: (info) => authEvents.push(info),
        handleRpc: (ctx) => {
            if (ctx.path === '/v1/pair') {
                return {
                    status: 200,
                    body: { token: bearerToken, capabilities: { access: 'chat', openOnComputer: false } },
                };
            }
            return { status: 200, body: { paired: true, capabilities: { access: 'chat', openOnComputer: false } } };
        },
    });

    await mock.start();
    try {
        const client = new NearcordClient({
            appId: 'com.nearcord.decky',
            appName: 'Decky Helper',
            bundleId: 'com.nearcord.decky',
            relayUrl: mock.wsUrl,
            authMode: 'headers',
            webSocketFactory: createHeaderCapableWsFactory(),
            allowLoopbackWs: true,
        });

        const session = await client.pairByUri(makeQrUri(mock, qrSecret));
        assert.equal(authEvents.length, 1);
        assert.equal(authEvents[0]?.mode, 'headers');
        assert.equal(authEvents[0]?.app, 'com.nearcord.decky');
        assert.equal(authEvents[0]?.target, mock.bridgeId);
        assert.equal(await session.verifyPairing(), 'connected');
        session.close();
    } finally {
        await mock.stop();
    }
});

test('E2E 9-digit code pairing with CORS preflight, SAS match (approve & deny)', async () => {
    const proto = await loadNearcordProto();
    const pairCode = '482917305';
    const pairTicket = randomToken43();
    const bearerToken = randomToken43();
    let bridgeSasSeen = '';
    let preflightOriginSeen: string | undefined;
    let shouldApprove = true;

    const mock = new MockRelayServer(proto, {
        allowedOrigins: ['https://app.nearcord.com'],
        pairCode: { code: pairCode, ticket: pairTicket },
        onCorsPreflight: (origin) => {
            preflightOriginSeen = origin;
        },
        handleRpc: (ctx) => {
            if (ctx.path === '/v1/pair') {
                assert.equal(ctx.body.mode, 'code');
                assert.equal(ctx.body.pairTicket, pairTicket);
                assert.equal(ctx.body.codeHash, proto.pairCodeHash(pairCode));
                assert.equal(ctx.body.deviceKind, shouldApprove ? 'tv' : undefined);
                assert.equal(ctx.body.access, 'workspace');
                bridgeSasSeen = ctx.sasCode;
                if (!shouldApprove) {
                    return { status: 403, body: { error: 'pairing_denied', message: 'User rejected SAS' } };
                }
                return {
                    status: 200,
                    body: { token: bearerToken, capabilities: { access: 'workspace', openOnComputer: false } },
                };
            }
            return {
                status: 200,
                body: { paired: true, capabilities: { access: 'workspace', openOnComputer: false } },
            };
        },
    });

    await mock.start();
    try {
        const optRes = await fetch(`${mock.httpOrigin}/v2/pair-codes/redeem?appId=com.nearcord.cardiag`, {
            method: 'OPTIONS',
            headers: {
                Origin: 'https://app.nearcord.com',
                'Access-Control-Request-Method': 'POST',
                'Access-Control-Request-Headers': 'content-type,x-nearcord-app',
            },
        });
        assert.equal(optRes.status, 204);
        assert.equal(preflightOriginSeen, 'https://app.nearcord.com');
        assert.equal(optRes.headers.get('access-control-allow-origin'), 'https://app.nearcord.com');

        const browserFetch = (input: RequestInfo | URL, init?: RequestInit) => {
            assert.equal(new URL(String(input)).search, '?appId=com.nearcord.cardiag');
            const headers = new Headers(init?.headers);
            headers.set('Origin', 'https://app.nearcord.com');
            return fetch(input, { ...init, headers });
        };

        // 1. Deny case -> PairingDeniedError and storage remains unpaired
        shouldApprove = false;
        const denyStorage = new MemoryStorage();
        const denyClient = new NearcordClient({
            appId: 'com.nearcord.cardiag',
            appName: 'Car Diag Web',
            relayUrl: mock.wsUrl,
            storage: denyStorage,
            fetchImpl: browserFetch,
            allowLoopbackWs: true,
        });
        let clientSasDeny = '';
        await assert.rejects(
            () =>
                denyClient.pairByCode('482-917-305', {
                    access: 'workspace',
                    onSasCode: (sas) => {
                        clientSasDeny = sas;
                    },
                }),
            PairingDeniedError,
        );
        assert.match(clientSasDeny, /^\d{3}-\d{3}$/);
        assert.equal(clientSasDeny, bridgeSasSeen);
        assert.equal(await denyClient.restoreSession(), null);

        // 2. Approve case -> exact 6-digit SAS match & binding persisted
        shouldApprove = true;
        const okStorage = new MemoryStorage();
        const okClient = new NearcordClient({
            appId: 'com.nearcord.cardiag',
            appName: 'Car Diag Web',
            relayUrl: mock.wsUrl,
            storage: okStorage,
            deviceKind: 'tv',
            fetchImpl: browserFetch,
            allowLoopbackWs: true,
        });
        let clientSasOk = '';
        const session = await okClient.pairByCode('482 917 305', {
            access: 'workspace',
            onSasCode: (sas) => {
                clientSasOk = sas;
            },
        });
        assert.match(clientSasOk, /^\d{3}-\d{3}$/);
        assert.equal(clientSasOk, bridgeSasSeen);
        assert.equal(session.grantedAccess, 'workspace');
        assert.equal(await session.verifyPairing(), 'connected');
        session.close();
        assert.ok((await okClient.restoreSession()) !== null);
    } finally {
        await mock.stop();
    }
});

test('E2E MITM protection rejects spoofed bridge signing identity with HandshakeFailedError', async () => {
    const proto = await loadNearcordProto();
    const attackerId = proto.generateIdentity();
    const qrSecret = randomToken43();

    const mock = new MockRelayServer(proto, {
        spoofBridgeIdentity: attackerId,
    });

    await mock.start();
    try {
        const client = new NearcordClient({
            appId: 'com.nearcord.mitm',
            appName: 'MITM Check',
            relayUrl: mock.wsUrl,
            allowLoopbackWs: true,
        });

        await assert.rejects(() => client.pairByUri(makeQrUri(mock, qrSecret)), HandshakeFailedError);
    } finally {
        await mock.stop();
    }
});

test('E2E concurrent multiplexed RPCs + REQ_CANCEL cancels slow stream while sibling succeeds', async () => {
    const proto = await loadNearcordProto();
    const bearerToken = randomToken43();
    const qrSecret = randomToken43();
    const cancelledIds: number[] = [];
    let slowStreamStarted!: () => void;
    const slowStartedPromise = new Promise<void>((r) => {
        slowStreamStarted = r;
    });

    const mock = new MockRelayServer(proto, {
        onCancelled: (reqId) => cancelledIds.push(reqId),
        handleRpc: async (ctx) => {
            if (ctx.path === '/v1/pair') {
                return { status: 200, body: { token: bearerToken, capabilities: { access: 'chat' } } };
            }
            if (ctx.path === '/v1/threads') {
                return { status: 201, body: { threadId: 'thr_mux', access: 'chat' } };
            }
            if (ctx.path === '/v1/threads/thr_mux/messages') {
                ctx.sendDelta('Thinking...');
                slowStreamStarted();
                await new Promise<void>((resolve) => {
                    ctx.signal.addEventListener('abort', () => resolve(), { once: true });
                });
                return { status: 200, streamReply: 'never' };
            }
            if (ctx.path === '/v1/threads/thr_mux/interrupt') {
                return { status: 200, body: { ok: true } };
            }
            if (ctx.path === '/v1/models') {
                return { status: 200, body: { defaults: { model: 'gpt-5.4' }, models: [] } };
            }
            return { status: 200, body: { ok: true } };
        },
    });

    await mock.start();
    try {
        const client = new NearcordClient({
            appId: 'com.nearcord.mux',
            appName: 'Mux App',
            relayUrl: mock.wsUrl,
            allowLoopbackWs: true,
        });
        const session = await client.pairByUri(makeQrUri(mock, qrSecret));
        const thread = await session.createThread();

        const slowTurn = thread.send({ text: 'Long analysis' });
        await slowStartedPromise;

        const models = await session.models();
        assert.equal(models.defaults?.model, 'gpt-5.4');

        await slowTurn.cancel();
        await assert.rejects(() => slowTurn.result(), TurnCancelledError);

        await new Promise((r) => setTimeout(r, 30));
        assert.ok(cancelledIds.length >= 1);

        session.close();
    } finally {
        await mock.stop();
    }
});

test('E2E 5 MiB universal MIME attachments obey <= 1 MiB ACK flow-control window + 415 UnsupportedMediaTypeError vs ModelUnsupportedError (P2.3)', async () => {
    const proto = await loadNearcordProto();
    const bearerToken = randomToken43();
    const qrSecret = randomToken43();

    const bigJpeg = fakeJpeg(3_900_000, 0x33);
    const bigWav = fakeWav(1_150_000, 0x77);
    const obdJson = Attachment.json({ dtc: ['P0300', 'P0420'], rpm: 3120 }, { filename: 'obd2.json' });

    let receivedWireAttachments: Array<{ mediaType: string; filename?: string; data: string }> = [];
    let mode415: 'none' | 'media' | 'model' = 'none';

    const mock = new MockRelayServer(proto, {
        holdAcks: false,
        handleRpc: (ctx) => {
            if (ctx.path === '/v1/pair') {
                return { status: 200, body: { token: bearerToken, capabilities: { access: 'chat' } } };
            }
            if (ctx.path === '/v1/threads') {
                return { status: 201, body: { threadId: 'thr_media', access: 'chat' } };
            }
            if (ctx.path === '/v1/threads/thr_media/messages') {
                assert.equal('images' in ctx.body, false);
                const atts = ctx.body.attachments as Array<{ mediaType: string; filename?: string; data: string }>;
                assert.ok(Array.isArray(atts));
                if (mode415 === 'media') {
                    return {
                        status: 415,
                        body: {
                            error: 'unsupported_media_type',
                            message: 'Harness codex does not accept audio/wav',
                            acceptedMediaTypes: ['image/*', 'application/json'],
                        },
                    };
                }
                if (mode415 === 'model') {
                    return {
                        status: 415,
                        body: {
                            error: 'model_unsupported',
                            message: 'Selected model does not support image input',
                        },
                    };
                }
                receivedWireAttachments = atts;
                return { status: 200, streamReply: `Analyzed ${atts.length} attachments` };
            }
            return { status: 200, body: { ok: true } };
        },
    });

    await mock.start();
    try {
        const client = new NearcordClient({
            appId: 'com.nearcord.mechanic',
            appName: 'Mechanic AI',
            relayUrl: mock.wsUrl,
            allowLoopbackWs: true,
        });
        const session = await client.pairByUri(makeQrUri(mock, qrSecret));
        try {
            const thread = await session.createThread();

            mock.hooks = { ...mock.hooks, holdAcks: true };

            const uploadTurn = thread.send({
                text: 'Check wheel bearing sound + photo + OBD',
                attachments: [
                    Attachment.jpeg(bigJpeg, { filename: 'hub.jpg', detail: 'high' }),
                    Attachment.audio('audio/wav', bigWav, { filename: 'bearing.wav' }),
                    obdJson,
                ],
            });

            let settledEarly = false;
            void uploadTurn.result().then(
                () => {
                    settledEarly = true;
                },
                () => {
                    settledEarly = true;
                },
            );

            const waitDeadline = Date.now() + 2_000;
            while (Date.now() < waitDeadline && mock.currentHeldUnackedBytes <= 256 * 1024) {
                await new Promise((r) => setTimeout(r, 20));
            }
            await new Promise((r) => setTimeout(r, 50));
            assert.equal(settledEarly, false, 'Upload must pause waiting for ACK before finishing 5 MiB payload');
            assert.ok(
                mock.currentHeldUnackedBytes > 256 * 1024,
                `Expected client to stream into window, got ${mock.currentHeldUnackedBytes}`,
            );
            assert.ok(
                mock.maxObservedUnackedBytes <= 1024 * 1024,
                `Unacked bytes (${mock.maxObservedUnackedBytes}) exceeded strict 1 MiB ACK window!`,
            );

            mock.hooks = { ...mock.hooks, holdAcks: false };
            mock.releaseHeldAcks();

            const reply = await uploadTurn.result();
            assert.equal(reply, 'Analyzed 3 attachments');
            assert.equal(receivedWireAttachments.length, 3);
            assert.equal(receivedWireAttachments[0]?.mediaType, 'image/jpeg');
            assert.equal(receivedWireAttachments[0]?.filename, 'hub.jpg');
            assert.equal(receivedWireAttachments[1]?.mediaType, 'audio/wav');
            assert.equal(receivedWireAttachments[1]?.filename, 'bearing.wav');
            assert.equal(receivedWireAttachments[2]?.mediaType, 'application/json');
            assert.equal(receivedWireAttachments[2]?.filename, 'obd2.json');

            const decodedJpeg = Buffer.from(receivedWireAttachments[0]!.data, 'base64');
            assert.equal(decodedJpeg.length, bigJpeg.length);
            assert.equal(decodedJpeg[0], 0xff);
            assert.equal(decodedJpeg[decodedJpeg.length - 1], bigJpeg[bigJpeg.length - 1]);

            const decodedWav = Buffer.from(receivedWireAttachments[1]!.data, 'base64');
            assert.equal(decodedWav.length, bigWav.length);
            assert.equal(decodedWav[decodedWav.length - 1], bigWav[bigWav.length - 1]);

            const pdf = Buffer.alloc(8 * 1024 * 1024, 0xff);
            pdf.write('%PDF-1.7');
            assert.equal(await thread.send({ attachments: [Attachment.pdf(pdf)] }).result(), 'Analyzed 1 attachments');
            assert.equal(receivedWireAttachments[0]?.mediaType, 'application/pdf');
            assert.deepEqual(Buffer.from(receivedWireAttachments[0]!.data, 'base64url'), pdf);
            assert.ok(mock.maxObservedUnackedBytes <= 1024 * 1024);

            // P2.3: 415 unsupported_media_type vs 415 model_unsupported remain distinct
            mode415 = 'media';
            await assert.rejects(
                () => thread.send({ text: 'WAV', attachments: [Attachment.audio('audio/wav', fakeWav(256))] }).result(),
                (err: unknown) => err instanceof UnsupportedMediaTypeError && err.code === 'unsupported_media_type',
            );

            mode415 = 'model';
            await assert.rejects(
                () => thread.send({ text: 'JPG', attachments: [Attachment.jpeg(fakeJpeg(256))] }).result(),
                (err: unknown) => err instanceof ModelUnsupportedError && err.code === 'model_unsupported',
            );
        } finally {
            session.close();
        }
    } finally {
        await mock.stop();
    }
});

test('E2E WS drop triggers seamless resume, dedups duplicate DATA frame, and recovers cleanly from 4410', async () => {
    const proto = await loadNearcordProto();
    const bearerToken = randomToken43();
    const qrSecret = randomToken43();
    const authHistory: Array<{ resumed: boolean }> = [];
    let deltaSendCount = 0;

    const mock = new MockRelayServer(proto, {
        onClientAuth: (info) => authHistory.push({ resumed: info.resumed }),
        handleRpc: (ctx) => {
            if (ctx.path === '/v1/pair') {
                return { status: 200, body: { token: bearerToken, capabilities: { access: 'chat' } } };
            }
            if (ctx.path === '/v1/threads') {
                return { status: 201, body: { threadId: 'thr_resume', access: 'chat' } };
            }
            if (ctx.path === '/v1/threads/thr_resume/messages') {
                deltaSendCount++;
                ctx.sendDelta('chunk-1');
                ctx.sendDuplicateLastFrame();
                ctx.sendDelta('-chunk-2');
                return { status: 200, streamReply: 'chunk-1-chunk-2' };
            }
            if (ctx.path === '/v1/models') {
                return { status: 200, body: { defaults: { model: 'gpt-5.4' }, models: [] } };
            }
            return { status: 200, body: { ok: true } };
        },
    });

    await mock.start();
    try {
        const client = new NearcordClient({
            appId: 'com.nearcord.resume',
            appName: 'Resume App',
            relayUrl: mock.wsUrl,
            allowLoopbackWs: true,
        });
        const session = await client.pairByUri(makeQrUri(mock, qrSecret));
        const states: string[] = [];
        session.onConnectionState((s) => states.push(s));

        mock.dropActiveSockets();

        await new Promise<void>((resolve, reject) => {
            const deadline = Date.now() + 5_000;
            const poll = () => {
                if (authHistory.some((a) => a.resumed) && session.connectionState === 'connected_relay') {
                    resolve();
                } else if (Date.now() > deadline) {
                    reject(
                        new Error(`Resume timed out. states=${states.join(',')} auth=${JSON.stringify(authHistory)}`),
                    );
                } else {
                    setTimeout(poll, 25);
                }
            };
            poll();
        });
        assert.ok(states.includes('reconnecting'));
        assert.equal(authHistory[0]?.resumed, false);
        assert.equal(authHistory[1]?.resumed, true);

        const thread = await session.createThread();
        const turn = thread.send({ text: 'dedup test' });
        const deltas: string[] = [];
        for await (const ev of turn.events) {
            if (ev.type === 'delta') deltas.push(ev.text);
        }
        assert.equal(deltaSendCount, 1);
        assert.deepEqual(deltas, ['chunk-1', '-chunk-2']);

        mock.hooks = { ...mock.hooks, failResumeWith4410: true };
        mock.dropActiveSockets();

        await new Promise<void>((resolve, reject) => {
            const deadline = Date.now() + 5_000;
            const poll = () => {
                if (authHistory.length >= 4 && session.connectionState === 'connected_relay') {
                    resolve();
                } else if (Date.now() > deadline) {
                    reject(
                        new Error(
                            `4410 recovery timed out. auth=${JSON.stringify(authHistory)} state=${session.connectionState}`,
                        ),
                    );
                } else {
                    setTimeout(poll, 25);
                }
            };
            poll();
        });
        assert.equal(authHistory[2]?.resumed, true);
        assert.equal(authHistory[3]?.resumed, false);

        const models = await session.models();
        assert.equal(models.defaults?.model, 'gpt-5.4');
        session.close();
    } finally {
        await mock.stop();
    }
});

test('idle restored session rechecks only its grant after an offline launch', async () => {
    const proto = await loadNearcordProto();
    const paths: string[] = [];
    const mock = new MockRelayServer(proto, {
        handleRpc: ({ path }) => {
            paths.push(path);
            if (path === '/v1/pair') {
                return { status: 200, body: { token: randomToken43(), capabilities: { access: 'chat' } } };
            }
            return { status: 200, body: { paired: true, capabilities: { access: 'workspace', openOnComputer: true } } };
        },
    });
    await mock.start();
    try {
        const client = new NearcordClient({
            appId: 'com.nearcord.idle',
            appName: 'Idle',
            storage: new MemoryStorage(),
            relayUrl: mock.wsUrl,
            allowLoopbackWs: true,
        });
        (await client.pairByUri(makeQrUri(mock, randomToken43()))).close();
        const session = await client.restoreSession();
        assert.ok(session);
        try {
            const available = mock.hooks;
            mock.hooks = { ...available, forcedCloseOnConnect: { wsCode: 4404, code: 'bridge_offline' } };
            assert.equal(await session.verifyPairing(), 'offline');
            mock.hooks = available;
            const deadline = Date.now() + 5000;
            while (session.grantedAccess !== 'workspace' && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 25));
            }
            assert.deepEqual(paths, ['/v1/pair', '/v1/session']);
            assert.equal(session.grantedAccess, 'workspace');
            assert.equal(session.connectionState, 'connected_relay');
        } finally {
            session.close();
        }
    } finally {
        await mock.stop();
    }
});

test('E2E Relay close codes (4401/4402/4403/4404/4429), revocation cleanup vs offline persistence, and ROUTE_HINT', async () => {
    const proto = await loadNearcordProto();
    const bearerToken = randomToken43();
    const qrSecret = randomToken43();

    for (const tc of [
        { wsCode: 4401, code: 'app_unauthorized', errClass: AppUnauthorizedError },
        { wsCode: 4402, code: 'quota_exceeded', errClass: RelayQuotaExceededError },
        { wsCode: 4429, code: 'rate_limited', errClass: RateLimitedError },
    ]) {
        const m = new MockRelayServer(proto, {
            forcedCloseOnConnect: { wsCode: tc.wsCode, code: tc.code },
        });
        await m.start();
        try {
            const client = new NearcordClient({
                appId: 'com.nearcord.errcheck',
                appName: 'Err Check',
                relayUrl: m.wsUrl,
                allowLoopbackWs: true,
            });
            await assert.rejects(() => client.pairByUri(makeQrUri(m, qrSecret)), tc.errClass);
        } finally {
            await m.stop();
        }
    }

    const mock = new MockRelayServer(proto, {
        handleRpc: (ctx) => {
            if (ctx.path === '/v1/pair') {
                return {
                    status: 200,
                    body: { token: bearerToken, capabilities: { access: 'chat', openOnComputer: true } },
                };
            }
            if (ctx.path === '/v1/models') {
                ctx.revokeGrant(randomToken43()); // notice for a different grant on the same device
                ctx.sendRouteHint({ lastLanEndpoint: '192.168.1.99:8443' });
                return { status: 200, body: { defaults: { model: 'gpt-5.4' }, models: [] } };
            }
            return { status: 200, body: { paired: true, capabilities: { access: 'chat' } } };
        },
    });

    await mock.start();
    try {
        const storage = new MemoryStorage();
        const client = new NearcordClient({
            appId: 'com.nearcord.hintrevoke',
            appName: 'Hint & Revoke',
            relayUrl: mock.wsUrl,
            storage,
            allowLoopbackWs: true,
        });
        const session = await client.pairByUri(makeQrUri(mock, qrSecret));
        await session.models();
        assert.equal(session.binding.lastLanEndpoint, '192.168.1.99:8443');
        session.close();

        const restoredAfterHint = await client.restoreSession();
        assert.ok(restoredAfterHint !== null);
        assert.equal(restoredAfterHint.binding.lastLanEndpoint, '192.168.1.99:8443');

        for (const [wsCode, code, errorType] of [
            [4401, 'app_unauthorized', AppUnauthorizedError],
            [4402, 'quota_exceeded', RelayQuotaExceededError],
            [4403, 'origin_not_allowed', OriginNotAllowedError],
        ] as const) {
            mock.hooks = { ...mock.hooks, forcedCloseOnConnect: { wsCode, code } };
            const restored = await client.restoreSession();
            assert.ok(restored);
            await assert.rejects(() => restored.verifyPairing(), errorType);
            restored.close();
        }

        mock.hooks = { ...mock.hooks, forcedCloseOnConnect: { wsCode: 4404, code: 'bridge_offline' } };
        assert.equal(await restoredAfterHint.verifyPairing(), 'offline');
        await assert.rejects(() => restoredAfterHint.models(), BridgeOfflineError);
        restoredAfterHint.close();

        const restoredAfter4404 = await client.restoreSession();
        assert.ok(restoredAfter4404 !== null, '4404 bridge_offline MUST preserve persisted pairing');

        mock.hooks = { ...mock.hooks, forcedCloseOnConnect: { wsCode: 4403, code: 'pairing_revoked' } };
        assert.equal(restoredAfter4404.canOpenOnComputer, true);
        await assert.rejects(() => restoredAfter4404.models(), BridgeOfflineError);
        assert.equal(restoredAfter4404.canOpenOnComputer, true);
        restoredAfter4404.close();
        const restored = await client.restoreSession();
        assert.ok(restored, 'carrier close reasons and JSON must preserve the grant');

        mock.hooks = {
            handleRpc: (ctx) => {
                ctx.revokeGrant(bearerToken);
                return { status: 401, body: { error: 'ignored_after_notice' } };
            },
        };
        await assert.rejects(() => restored.models(), PairingRevokedError);
        assert.equal(restored.grantedAccess, null);
        assert.equal(restored.canOpenOnComputer, false);
        assert.equal(await restored.verifyPairing(), 'revoked');
        assert.equal(await client.restoreSession(), null, 'the authenticated grant notice clears this pairing');
    } finally {
        await mock.stop();
    }
});

test('E2E transparent Codex TurnEvents (meta=0/1/2/3 >64 KiB), Interactions, requestAccess, agent endpoints, readImage {id} (P1.2/P2.1/P2.4)', async () => {
    const proto = await loadNearcordProto();
    const bearerToken = randomToken43();
    const qrSecret = randomToken43();
    const bigDiff = `diff --git a/big.ts b/big.ts\n+${'x'.repeat(90_000)}`;
    const skill = { type: 'skill', name: 'review', path: '/skills/review/SKILL.md' } as const;
    const mention = { type: 'mention', name: 'Docs', path: 'plugin://docs' } as const;
    const sampleImgId = '01234567-89ab-4cde-8f01-23456789abcd.jpg';
    const sampleImgBytes = fakeJpeg(64, 0x55);
    const interactionId = '11111111-2222-4333-8444-555555555555';

    let respondedPayload: Record<string, unknown> | null = null;
    let steerPayload: Record<string, unknown> | null = null;
    let imageReqBody: Record<string, unknown> | null = null;
    let currentAccess: 'chat' | 'workspace' | 'full_agent' = 'workspace';
    let sasFromQr = '';
    let upgradeSas = '';

    const mock = new MockRelayServer(proto, {
        handleRpc: (ctx) => {
            if (ctx.path === '/v1/pair') {
                assert.equal(ctx.body.access, 'workspace');
                return {
                    status: 200,
                    body: { token: bearerToken, capabilities: { access: 'workspace', openOnComputer: true } },
                };
            }
            if (ctx.path === '/v1/session/access') {
                assert.equal(upgradeSas, ctx.sasCode);
                currentAccess = ctx.body.access as 'chat' | 'workspace' | 'full_agent';
                return { status: 200, body: { access: currentAccess } };
            }
            if (ctx.path === '/v1/threads') {
                assert.equal(ctx.body.access, 'full_agent');
                assert.equal(ctx.body.cwd, '/Users/me/repo');
                assert.equal(ctx.body.personality, 'pragmatic');
                return { status: 201, body: { threadId: 'thr_agent_1', access: 'full_agent' } };
            }
            if (ctx.path === '/v1/threads/thr_agent_1/messages') {
                assert.deepEqual(ctx.body.inputItems, [skill]);
                assert.equal(ctx.body.events, true);
                ctx.sendTurnEvent({ type: 'turn_started', turnId: 'turn_99' });
                ctx.sendTurnEvent({
                    type: 'interaction_requested',
                    interaction: {
                        id: interactionId,
                        turnId: 'turn_99',
                        kind: 'permissions',
                        expiresAt: Date.now() + 300_000,
                        data: { reason: 'Allow network access', permissions: { network: true } },
                    },
                });
                // > 64 KiB TurnEvent -> MUST traverse meta=2/3 chunked framing cleanly!
                ctx.sendTurnEvent({ type: 'diff_updated', diff: bigDiff });
                ctx.sendDelta('All patched!');
                return { status: 200, streamReply: 'All patched!' };
            }
            if (ctx.path === '/v1/threads/thr_agent_1/interactions/respond') {
                respondedPayload = ctx.body;
                return { status: 200, body: { resolved: true } };
            }
            if (ctx.path === '/v1/threads/thr_agent_1/steer') {
                steerPayload = ctx.body;
                return { status: 200, body: { steered: true } };
            }
            if (ctx.path === '/v1/threads/thr_agent_1/image') {
                imageReqBody = ctx.body;
                assert.equal(ctx.body.id, sampleImgId);
                return {
                    status: 200,
                    body: { mediaType: 'image/jpeg', data: Buffer.from(sampleImgBytes).toString('base64url') },
                };
            }
            if (ctx.path === '/v1/projects') {
                return { status: 200, body: { projects: [{ id: 'proj_1', name: 'repo', roots: ['/Users/me/repo'] }] } };
            }
            if (ctx.path === '/v1/collaboration-modes') {
                return { status: 200, body: { modes: [{ name: 'plan', mode: 'plan' }] } };
            }
            if (ctx.path === '/v1/skills') {
                return { status: 200, body: { skills: [{ name: 'tdd', description: 'Test driven dev' }] } };
            }
            if (ctx.path === '/v1/threads/thr_agent_1/compact') {
                return { status: 200, body: { compacted: true } };
            }
            if (ctx.path === '/v1/threads/thr_agent_1/interactions') {
                if (!ctx.body.id) return { status: 200, body: { ids: [interactionId] } };
                const row = {
                    id: interactionId,
                    turnId: 't1',
                    kind: 'command',
                    expiresAt: 1_900_000_000_000,
                    data: { command: 'ls' },
                };
                const json = JSON.stringify(row);
                const split = 24;
                if (!ctx.body.offset) return { status: 200, body: { chunk: json.slice(0, split), nextOffset: split } };
                assert.equal(ctx.body.offset, split);
                return { status: 200, body: { chunk: json.slice(split), nextOffset: null } };
            }
            if (ctx.path === '/v1/threads/thr_agent_1/review') {
                return { status: 200, body: { started: true, reviewThreadId: 'thr_rev_1', turnId: 'turn_rev_1' } };
            }
            return { status: 200, body: { ok: true } };
        },
    });

    await mock.start();
    try {
        const client = new NearcordClient({
            appId: 'com.nearcord.agent',
            appName: 'Agent Client',
            relayUrl: mock.wsUrl,
            allowLoopbackWs: true,
        });

        // QR + workspace MUST invoke onSasCode!
        const session = await client.pairByUri(makeQrUri(mock, qrSecret), {
            access: 'workspace',
            onSasCode: (sas) => {
                sasFromQr = sas;
            },
        });
        assert.match(sasFromQr, /^\d{3}-\d{3}$/);
        assert.equal(session.grantedAccess, 'workspace');

        // Upgrade access mid-session
        const upgraded = await session.requestAccess('full_agent', {
            onSasCode: (code) => {
                upgradeSas = code;
            },
        });
        assert.equal(upgraded, 'full_agent');
        assert.equal(session.grantedAccess, 'full_agent');

        // Create full_agent thread with cwd & personality
        const thread = await session.createThread({
            title: 'Agent Refactor',
            access: 'full_agent',
            cwd: '/Users/me/repo',
            personality: 'pragmatic',
        });
        assert.equal(thread.access, 'full_agent');

        const sessionObserved: TurnEvent[] = [];
        const perTurnCallback: TurnEvent[] = [];
        const unsub = session.onTurnEvent((ev) => {
            sessionObserved.push(ev);
        });

        const turn = thread.send({
            inputItems: [skill],
            events: true,
            onEvent: (ev) => perTurnCallback.push(ev),
        });

        const iterated: TurnEvent[] = [];
        for await (const ev of turn.events) {
            iterated.push(ev);
            if (ev.type === 'interaction_requested' && ev.interaction.kind === 'permissions') {
                await thread.respondInteraction(ev.interaction.id, {
                    decision: 'accept',
                    scope: 'session',
                    permissions: ev.interaction.data.permissions as Record<string, unknown>,
                    strictAutoReview: true,
                });
            }
        }
        unsub();

        assert.equal(await turn.result(), 'All patched!');
        assert.deepEqual(
            iterated.map((e) => e.type),
            ['turn_started', 'interaction_requested', 'diff_updated', 'delta', 'done'],
        );
        assert.deepEqual(
            perTurnCallback.map((e) => e.type),
            ['turn_started', 'interaction_requested', 'diff_updated'],
        );
        assert.deepEqual(
            sessionObserved.map((e) => e.type),
            ['turn_started', 'interaction_requested', 'diff_updated'],
        );
        const diffEv = iterated.find((e) => e.type === 'diff_updated');
        assert.ok(diffEv && diffEv.type === 'diff_updated');
        assert.equal(diffEv.diff.length, bigDiff.length);
        assert.equal(diffEv.diff, bigDiff);
        assert.deepEqual(respondedPayload, {
            id: interactionId,
            decision: 'accept',
            scope: 'session',
            permissions: { network: true },
            strictAutoReview: true,
        });

        // Steer, readImage { id } (P2.1), projects, collaborationModes, skills, compact, review
        await thread.steer({ inputItems: [mention] });
        assert.deepEqual((steerPayload as Record<string, unknown> | null)?.inputItems, [mention]);

        const img = await thread.readImage(sampleImgId);
        assert.deepEqual(imageReqBody, { id: sampleImgId });
        assert.equal(img.mediaType, 'image/jpeg');
        assert.deepEqual(Buffer.from(img.data, 'base64'), Buffer.from(sampleImgBytes));

        assert.deepEqual((await session.listProjects())[0]?.roots, ['/Users/me/repo']);
        assert.equal((await session.collaborationModes())[0]?.name, 'plan');
        assert.equal((await session.skills())[0]?.name, 'tdd');
        await thread.compact();
        const singlePending = await thread.pendingInteractions({ id: interactionId });
        assert.equal(singlePending.length, 1);
        assert.equal(singlePending[0]?.id, interactionId);
        assert.deepEqual(await thread.pendingInteractions(), singlePending);
        const rev = await thread.startReview({ target: { type: 'uncommittedChanges' } });
        assert.equal(rev.started, true);
        assert.equal(rev.reviewThreadId, 'thr_rev_1');

        session.close();

        // P2.4: Missing capabilities.access on /v1/pair MUST fail strictly (never fabricate from config!)
        const brokenMock = new MockRelayServer(proto, {
            handleRpc: (ctx) => {
                if (ctx.path === '/v1/pair') {
                    return { status: 200, body: { token: bearerToken, capabilities: { openOnComputer: true } } };
                }
                return { status: 200, body: { ok: true } };
            },
        });
        await brokenMock.start();
        try {
            const strictClient = new NearcordClient({
                appId: 'com.nearcord.strict',
                appName: 'Strict Client',
                defaultAccess: 'full_agent',
                relayUrl: brokenMock.wsUrl,
                allowLoopbackWs: true,
            });
            await assert.rejects(() => strictClient.pairByUri(makeQrUri(brokenMock, qrSecret)), /access/i);
        } finally {
            await brokenMock.stop();
        }
    } finally {
        await mock.stop();
    }
});

test('E2E P1.1 appBearerToken is strictly bound to trusted relayUrl origin (QR, pair code, restore, ROUTE_HINT)', async () => {
    const proto = await loadNearcordProto();
    const appSecret = 'app-secret-bearer-12345';
    const qrSecret = randomToken43();
    const pairCode = '112233445';
    const pairTicket = randomToken43();

    const trustedAuths: MockClientAuthInfo[] = [];
    const trustedRedeemHeaders: Array<string | undefined> = [];
    const foreignAuths: MockClientAuthInfo[] = [];
    const foreignRedeemHeaders: Array<string | undefined> = [];

    const foreignMock = new MockRelayServer(proto, {
        pairCode: { code: pairCode, ticket: pairTicket },
        onClientAuth: (info) => foreignAuths.push(info),
        onRedeemAuthHeader: (h) => foreignRedeemHeaders.push(h),
        handleRpc: (ctx) => {
            if (ctx.path === '/v1/pair') {
                return { status: 200, body: { token: randomToken43(), capabilities: { access: 'chat' } } };
            }
            return { status: 200, body: { paired: true, capabilities: { access: 'chat' } } };
        },
    });

    let sendForeignHint = false;
    const trustedMock = new MockRelayServer(proto, {
        pairCode: { code: pairCode, ticket: pairTicket },
        onClientAuth: (info) => trustedAuths.push(info),
        onRedeemAuthHeader: (h) => trustedRedeemHeaders.push(h),
        handleRpc: (ctx) => {
            if (ctx.path === '/v1/pair') {
                return { status: 200, body: { token: randomToken43(), capabilities: { access: 'chat' } } };
            }
            if (ctx.path === '/v1/models') {
                if (sendForeignHint) {
                    ctx.sendRouteHint({ relayUrl: foreignMock.wsUrl });
                }
                return { status: 200, body: { defaults: {}, models: [] } };
            }
            return { status: 200, body: { paired: true, capabilities: { access: 'chat' } } };
        },
    });

    await Promise.all([trustedMock.start(), foreignMock.start()]);
    try {
        const storage = new MemoryStorage();
        const client = new NearcordClient({
            appId: 'com.nearcord.bearerpin',
            appName: 'Bearer Pin App',
            relayUrl: trustedMock.wsUrl,
            appBearerToken: appSecret,
            storage,
            allowLoopbackWs: true,
        });

        // 1. Pairing via foreign QR origin MUST NOT send appBearerToken!
        const foreignQrSession = await client.pairByUri(makeQrUri(foreignMock, qrSecret));
        assert.equal(foreignAuths.length, 1);
        assert.equal(foreignAuths[0]?.bearer, null, 'Foreign QR relay MUST NOT receive appBearerToken');
        foreignQrSession.close();

        // 2. Pairing via foreign pair-code relayUrl override MUST NOT send Authorization header OR WS bearer!
        const foreignCodeSession = await client.pairByCode(pairCode, {
            relayUrl: foreignMock.wsUrl,
            onSasCode: () => {},
        });
        assert.equal(
            foreignRedeemHeaders[0],
            undefined,
            'Foreign redeem endpoint MUST NOT receive Authorization header',
        );
        assert.equal(foreignAuths[1]?.bearer, null, 'Foreign WS after code redeem MUST NOT receive appBearerToken');
        foreignCodeSession.close();

        // 3. Pairing via trusted relay origin DOES send appBearerToken on both redeem and WS!
        const trustedSession = await client.pairByCode(pairCode, { onSasCode: () => {} });
        assert.equal(trustedRedeemHeaders[0], `Bearer ${appSecret}`);
        assert.equal(trustedAuths[0]?.bearer, appSecret);

        // 4. ROUTE_HINT pointing to a foreign relay origin -> restored session MUST NOT leak appBearerToken!
        sendForeignHint = true;
        await trustedSession.models();
        assert.equal(trustedSession.binding.relayUrl, foreignMock.wsUrl);
        trustedSession.close();

        const restored = await client.restoreSession();
        assert.ok(restored !== null);
        // Connecting to foreignMock fails bridge identity check (different bridge pubkey), which is fine —
        // what matters is that even during the WS auth BEFORE PQ handshake, foreignMock saw bearer === null!
        await assert.rejects(() => restored.models(), HandshakeFailedError);
        assert.equal(
            foreignAuths[2]?.bearer,
            null,
            'Restored ROUTE_HINT foreign relay MUST NOT receive appBearerToken',
        );
        restored.close();
    } finally {
        await Promise.all([trustedMock.stop(), foreignMock.stop()]);
    }
});

test('E2E P1.3 durable ownerKey, P1.4 grantId isolation across replacement pairing, and P1.5 safe turn cancel/AbortSignal', async () => {
    const proto = await loadNearcordProto();
    const qrSecret1 = randomToken43();
    const qrSecret2 = randomToken43();
    const seenOwnerKeys: string[] = [];
    let interruptCalls = 0;
    let activeTurnAbortSeen = false;
    let activeTurnStarted!: () => void;
    let finishTurn2!: () => void;

    const mock = new MockRelayServer(proto, {
        handleRpc: async (ctx) => {
            if (ctx.path === '/v1/pair') {
                seenOwnerKeys.push(String(ctx.body.ownerKey));
                return {
                    status: 200,
                    body: {
                        token: randomToken43(),
                        capabilities: { access: ctx.body.access === 'full_agent' ? 'full_agent' : 'chat' },
                    },
                };
            }
            if (ctx.path === '/v1/disconnect') {
                return { status: 200, body: { ok: true } };
            }
            if (ctx.path === '/v1/threads') {
                return { status: 201, body: { threadId: 'thr_cancel', access: 'full_agent' } };
            }
            if (ctx.path === '/v1/threads/thr_cancel/interrupt') {
                interruptCalls++;
                return { status: 200, body: { ok: true } };
            }
            if (ctx.path === '/v1/threads/thr_cancel/messages') {
                const text = String(ctx.body.text);
                if (text === 'turn-1') {
                    ctx.sendDelta('one');
                    return { status: 200, streamReply: 'one' };
                }
                if (text === 'turn-2') {
                    ctx.sendDelta('two-start');
                    activeTurnStarted();
                    await new Promise<void>((r) => {
                        finishTurn2 = r;
                    });
                    return { status: 200, streamReply: 'two-done' };
                }
                if (text === 'turn-3-abort') {
                    ctx.sendDelta('three-start');
                    activeTurnStarted();
                    await new Promise<void>((r) => {
                        ctx.signal.addEventListener(
                            'abort',
                            () => {
                                activeTurnAbortSeen = true;
                                r();
                            },
                            { once: true },
                        );
                    });
                    return { status: 200, streamReply: 'never' };
                }
            }
            return { status: 200, body: { paired: true, capabilities: { access: 'full_agent' } } };
        },
    });

    await mock.start();
    try {
        const storage = new MemoryStorage();
        const client = new NearcordClient({
            appId: 'com.nearcord.lifecycle',
            appName: 'Lifecycle App',
            storage,
            relayUrl: mock.wsUrl,
            allowLoopbackWs: true,
        });

        // Pair session A (chat) then re-pair session B (full_agent) to the SAME bridgeId
        const sessionA = await client.pairByUri(makeQrUri(mock, qrSecret1), { access: 'chat' });
        const sessionB = await client.pairByUri(makeQrUri(mock, qrSecret2), { access: 'full_agent' });
        try {
            // P1.3: Both pairings MUST reuse the exact same installation ownerKey!
            assert.equal(seenOwnerKeys.length, 2);
            assert.equal(seenOwnerKeys[0], seenOwnerKeys[1]);
            assert.match(seenOwnerKeys[0]!, /^[A-Za-z0-9_-]{43}$/);

            // P1.4: Disconnecting stale sessionA MUST NOT erase newly persisted sessionB!
            await sessionA.disconnect();
            const restored = await client.restoreSession();
            assert.ok(restored !== null, 'Stale sessionA.disconnect() MUST NOT erase replacement sessionB');
            assert.equal(restored.grantedAccess, 'full_agent');
            restored.close();

            // P1.5: Calling cancel() on a COMPLETED turn MUST be a safe no-op and NEVER interrupt turn-2!
            const thread = await sessionB.createThread({ access: 'full_agent' });
            const turn1 = thread.send({ text: 'turn-1' });
            assert.equal(await turn1.result(), 'one');

            const turn2Ready = new Promise<void>((r) => {
                activeTurnStarted = r;
            });
            const turn2 = thread.send({ text: 'turn-2' });
            await turn2Ready;

            // Cancel already-completed turn1 while turn2 is running!
            await turn1.cancel();
            assert.equal(interruptCalls, 0, 'Cancelling a completed turn MUST NOT send /interrupt');

            finishTurn2();
            assert.equal(await turn2.result(), 'two-done');
            assert.equal(interruptCalls, 0);

            // P1.5: External AbortSignal on an active turn MUST unify semantics (send REQ_CANCEL + /interrupt)
            const ac = new AbortController();
            const turn3Ready = new Promise<void>((r) => {
                activeTurnStarted = r;
            });
            const turn3 = thread.send({ text: 'turn-3-abort', signal: ac.signal });
            await turn3Ready;
            ac.abort();
            await assert.rejects(() => turn3.result(), TurnCancelledError);
            await new Promise((r) => setTimeout(r, 40));
            assert.equal(activeTurnAbortSeen, true);
            assert.equal(interruptCalls, 1, 'External AbortSignal MUST send /interrupt on active turn');
        } finally {
            sessionA.close();
            sessionB.close();
        }
    } finally {
        await mock.stop();
    }
});

test('E2E P2.6 bridge_disconnected reuses single socket & P2.7 resume does NOT release unacked <= 1 MiB credit before Bridge FLAG_ACK', async () => {
    const proto = await loadNearcordProto();
    const bearerToken = randomToken43();
    const qrSecret = randomToken43();

    const mock = new MockRelayServer(proto, {
        handleRpc: (ctx) => {
            if (ctx.path === '/v1/pair') {
                return { status: 200, body: { token: bearerToken, capabilities: { access: 'chat' } } };
            }
            if (ctx.path === '/v1/models') {
                return { status: 200, body: { defaults: { model: 'gpt-5.4' }, models: [] } };
            }
            if (ctx.path === '/v1/threads') {
                return { status: 201, body: { threadId: 'thr_window', access: 'chat' } };
            }
            if (ctx.path === '/v1/threads/thr_window/messages') {
                return { status: 200, streamReply: 'upload-ok' };
            }
            return { status: 200, body: { ok: true } };
        },
    });

    await mock.start();
    try {
        const client = new NearcordClient({
            appId: 'com.nearcord.flowctl',
            appName: 'Flow Control App',
            relayUrl: mock.wsUrl,
            allowLoopbackWs: true,
        });
        const session = await client.pairByUri(makeQrUri(mock, qrSecret));
        try {
            assert.equal(mock.totalUpgrades, 1);

            // P2.6: bridge_disconnected -> RPC during pause -> bridge_reconnected MUST reuse the SAME single socket!
            mock.sendControlToAll({ type: 'bridge_disconnected' });
            await new Promise((r) => setTimeout(r, 30));
            assert.equal(session.connectionState, 'reconnecting');

            const pendingModels = session.models();
            await new Promise((r) => setTimeout(r, 50));
            assert.equal(mock.totalUpgrades, 1, 'RPC during bridge_disconnected MUST NOT spawn a second WebSocket');

            mock.sendControlToAll({ type: 'bridge_reconnected' });
            const models = await pendingModels;
            assert.equal(models.defaults?.model, 'gpt-5.4');
            assert.equal(mock.totalUpgrades, 1);
            assert.equal(session.connectionState, 'connected_relay');

            // P2.7: Hold Bridge FLAG_ACK during 5 MiB upload, drop & resume WS (session_ready reports lastClientSeq > 0),
            // and prove unacked credit stays strictly <= 1 MiB until Bridge actually emits FLAG_ACK!
            const thread = await session.createThread();
            mock.hooks = { ...mock.hooks, holdAcks: true };

            const bigJpeg = fakeJpeg(3_800_000, 0x11);
            const uploadTurn = thread.send({
                text: 'Resume mid-upload without Bridge ACK',
                attachments: [Attachment.jpeg(bigJpeg, { filename: 'resume.jpg' })],
            });

            const waitDeadline = Date.now() + 2_000;
            while (Date.now() < waitDeadline && mock.currentHeldUnackedBytes <= 256 * 1024) {
                await new Promise((r) => setTimeout(r, 20));
            }
            assert.ok(mock.currentHeldUnackedBytes > 256 * 1024);
            assert.ok(mock.maxObservedUnackedBytes <= 1024 * 1024);

            // Drop socket mid-upload while Bridge ACKs are STILL held!
            mock.dropActiveSockets();
            const resumeDeadline = Date.now() + 2_000;
            while (
                Date.now() < resumeDeadline &&
                !(mock.totalUpgrades >= 2 && session.connectionState === 'connected_relay')
            ) {
                await new Promise((r) => setTimeout(r, 25));
            }
            await new Promise((r) => setTimeout(r, 50));

            // Client resumed (`session_ready.lastClientSeq > 0`), yet Bridge STILL has not sent FLAG_ACK ->
            // unacked window MUST STILL remain <= 1 MiB (never prematurely freed by Relay's lastClientSeq)!
            assert.equal(session.connectionState, 'connected_relay');
            assert.ok(
                mock.maxObservedUnackedBytes <= 1024 * 1024,
                `Resume prematurely freed unacked credit (${mock.maxObservedUnackedBytes} > 1 MiB) before Bridge FLAG_ACK!`,
            );

            // Now release Bridge FLAG_ACK -> upload completes smoothly!
            mock.hooks = { ...mock.hooks, holdAcks: false };
            mock.releaseHeldAcks();
            assert.equal(await uploadTurn.result(), 'upload-ok');
        } finally {
            session.close();
        }
    } finally {
        await mock.stop();
    }
});

test('WASM sessionTranscript matches identically between PQ client and server', async () => {
    const proto = await loadNearcordProto();
    const bridgeId = proto.generateIdentity();
    const deviceId = proto.generateIdentity();

    const cInit = proto.clientInit(deviceId.secretKey);
    const sAcc = proto.serverAccept(cInit.clientHello, bridgeId.secretKey);
    const cFin = proto.clientFinish(cInit.handle, sAcc.serverHello, bridgeId.publicKey);
    proto.serverFinalize(sAcc.handle, cFin);

    const clientTranscript = proto.sessionTranscript(cInit.handle);
    const serverTranscript = proto.sessionTranscript(sAcc.handle);
    assert.equal(clientTranscript.length, 32);
    assert.deepEqual(clientTranscript, serverTranscript);
    assert.equal(proto.sessionSas(cInit.handle), proto.sessionSas(sAcc.handle));

    proto.closeSession(cInit.handle);
    proto.closeSession(sAcc.handle);
});

test('E2E P2.6 interaction_requested extends stream timeout so late prompts survive original turn timeout', async () => {
    const proto = await loadNearcordProto();
    const bearerToken = randomToken43();
    const qrSecret = randomToken43();

    const mock = new MockRelayServer(proto, {
        handleRpc: async (ctx) => {
            if (ctx.path === '/v1/pair') {
                return {
                    status: 200,
                    body: { token: bearerToken, capabilities: { access: 'full_agent', openOnComputer: false } },
                };
            }
            if (ctx.path === '/v1/threads') {
                return { status: 201, body: { threadId: 'thr_late', access: 'full_agent' } };
            }
            if (ctx.path === '/v1/threads/thr_late/messages') {
                // Wait 120ms (past half of 200ms turn timeout), send interaction_requested, then finish after another 180ms (300ms total > 200ms!).
                await new Promise((r) => setTimeout(r, 120));
                ctx.sendTurnEvent({
                    type: 'interaction_requested',
                    interaction: {
                        id: '44444444-4444-4444-8444-444444444444',
                        turnId: 'turn-late',
                        kind: 'command',
                        expiresAt: Date.now() + 300_000,
                        data: { command: 'echo ok' },
                    },
                });
                await new Promise((r) => setTimeout(r, 180));
                return { status: 200, streamReply: 'survived-extension' };
            }
            return { status: 200, body: { ok: true } };
        },
    });

    await mock.start();
    try {
        const client = new NearcordClient({
            appId: 'com.nearcord.timeoutext',
            appName: 'Timeout Ext',
            relayUrl: mock.wsUrl,
            allowLoopbackWs: true,
        });
        const session = await client.pairByUri(makeQrUri(mock, qrSecret), { access: 'full_agent' });
        const thread = await session.createThread({ access: 'full_agent' });
        const turn = thread.send({ text: 'late prompt', events: true, timeoutMs: 200 });
        assert.equal(await turn.result(), 'survived-extension');
        session.close();
    } finally {
        await mock.stop();
    }
});

test('a busy thread rejects an attachment while its upload is waiting for ACKs', async () => {
    const mock = new MockRelayServer(await loadNearcordProto(), {
        handleRpc: ({ path }) => {
            if (path === '/v1/pair')
                return { status: 200, body: { token: randomToken43(), capabilities: { access: 'chat' } } };
            return { status: 200, streamReply: 'ready' };
        },
    });
    await mock.start();
    try {
        const client = new NearcordClient({
            appId: 'com.nearcord.upload',
            appName: 'Upload',
            relayUrl: mock.wsUrl,
            allowLoopbackWs: true,
            maxUnackedBytes: 128 * 1024,
        });
        const session = await client.pairByUri(makeQrUri(mock, randomToken43()));
        try {
            const thread = session.openThread('busy');
            mock.hooks = {
                ...mock.hooks,
                holdAcks: true,
                rejectAtHead: (path) =>
                    path.endsWith('/messages') ? { status: 409, body: { error: 'thread_busy' } } : undefined,
            };
            const upload = thread.send({ attachments: [Attachment.jpeg(fakeJpeg(256 * 1024))], timeoutMs: 2000 });
            await assert.rejects(upload.result(), { code: 'thread_busy', status: 409 });
            assert.ok(mock.currentHeldUnackedBytes > 0);
            mock.hooks = { handleRpc: mock.hooks.handleRpc!, holdAcks: false };
            mock.releaseHeldAcks();
            assert.equal(await thread.send({ text: 'Ready now' }).result(), 'ready');
        } finally {
            session.close();
        }
    } finally {
        await mock.stop();
    }
});

test('Live cleans up a lost offer reply and preserves an existing call on rejected or unsent offers', async () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const audio = 'v=0\r\nm=audio 9 RTP/AVP 0\r\n';
    const cancelled = new AbortController();
    const stopped: string[] = [];
    let active: string | null = null;
    let cancelAfterAcceptance = false;
    const mock = new MockRelayServer(await loadNearcordProto(), {
        handleRpc: ({ path, body }) => {
            if (path === '/v1/pair')
                return { status: 200, body: { token: randomToken43(), capabilities: { access: 'chat' } } };
            if (path === '/v1/threads/voice/live') {
                if (active) return { status: 409, body: { error: 'thread_busy' } };
                active = String(body.sessionId);
                if (cancelAfterAcceptance) cancelled.abort();
                return { status: 200, body: { sdp: audio } };
            }
            if (path === '/v1/threads/voice/live/stop' && body.sessionId === active) {
                stopped.push(active!);
                active = null;
                return { status: 200, body: { stopped: true } };
            }
            return { status: 409, body: { error: 'live_inactive' } };
        },
    });
    await mock.start();
    try {
        const client = new NearcordClient({
            appId: 'com.nearcord.voice',
            appName: 'Voice',
            relayUrl: mock.wsUrl,
            allowLoopbackWs: true,
        });
        const session = await client.pairByUri(makeQrUri(mock, randomToken43()));
        try {
            const thread = session.openThread('voice');
            assert.equal(await thread.startLive(id, audio), audio);
            await assert.rejects(thread.startLive(id, audio, {}, AbortSignal.abort()), TurnCancelledError);
            await assert.rejects(thread.startLive(id, audio), { code: 'thread_busy' });
            assert.deepEqual(stopped, []);
            await thread.stopLive(id);

            cancelAfterAcceptance = true;
            const nextId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
            await assert.rejects(thread.startLive(nextId, audio, {}, cancelled.signal), TurnCancelledError);
            assert.deepEqual(stopped, [id, nextId]);
            cancelAfterAcceptance = false;
            assert.equal(await thread.startLive('bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', audio), audio);
        } finally {
            session.close();
        }
    } finally {
        await mock.stop();
    }
});

test('E2E /v1/pair validates lanEndpoint, /v1/session updates routes, and agent endpoints forward harnessId', async () => {
    const proto = await loadNearcordProto();
    const bearerToken = randomToken43();
    const qrSecret = randomToken43();
    let pairLanEndpoint: unknown = 'http://evil.invalid:8443';
    let sessionLanEndpoint: unknown = '[fe80::1]:8443';
    const receivedBodies = new Map<string, Record<string, unknown>>();

    const mock = new MockRelayServer(proto, {
        handleRpc: (ctx) => {
            receivedBodies.set(ctx.path, ctx.body);
            if (ctx.path === '/v1/pair') {
                return {
                    status: 200,
                    body: {
                        token: bearerToken,
                        lanEndpoint: pairLanEndpoint,
                        capabilities: { access: 'full_agent', openOnComputer: true },
                    },
                };
            }
            if (ctx.path === '/v1/session') {
                return {
                    status: 200,
                    body: {
                        paired: true,
                        lanEndpoint: sessionLanEndpoint,
                        capabilities: { access: 'full_agent', openOnComputer: true },
                    },
                };
            }
            if (ctx.path === '/v1/projects') {
                return { status: 200, body: { projects: [{ id: 'p1', name: 'Repo', roots: ['/repo'] }] } };
            }
            if (ctx.path === '/v1/collaboration-modes') {
                return { status: 200, body: { modes: [{ name: 'plan' }] } };
            }
            if (ctx.path === '/v1/skills') {
                return { status: 200, body: { skills: [{ name: 'tdd' }] } };
            }
            return { status: 200, body: { ok: true } };
        },
    });

    await mock.start();
    try {
        const storage = new MemoryStorage();
        const client = new NearcordClient({
            appId: 'com.nearcord.lancheck',
            deviceKind: 'tablet',
            appName: 'LAN Check',
            relayUrl: mock.wsUrl,
            storage,
            allowLoopbackWs: true,
        });

        // Invalid lanEndpoint from /v1/pair is ignored so restoreSession() still succeeds.
        const session = await client.pairByUri(makeQrUri(mock, qrSecret), { access: 'full_agent' });
        assert.equal(session.binding.lastLanEndpoint, null);
        assert.equal(receivedBodies.get('/v1/pair')?.deviceKind, 'tablet');

        // Forward harnessId on listProjects, collaborationModes, and skills.
        await session.listProjects('codex');
        await session.collaborationModes('codex');
        await session.skills('codex');
        assert.deepEqual(receivedBodies.get('/v1/projects'), { harnessId: 'codex' });
        assert.deepEqual(receivedBodies.get('/v1/collaboration-modes'), { harnessId: 'codex' });
        assert.deepEqual(receivedBodies.get('/v1/skills'), { harnessId: 'codex' });

        // Valid lanEndpoint from /v1/session updates binding and persists for restoreSession().
        assert.equal(await session.verifyPairing(), 'connected');
        assert.equal(session.binding.lastLanEndpoint, '[fe80::1]:8443');
        session.close();

        const restored = await client.restoreSession();
        assert.ok(restored !== null);
        assert.equal(restored.binding.lastLanEndpoint, '[fe80::1]:8443');

        // Invalid lanEndpoint from /v1/session does not overwrite valid stored endpoint.
        sessionLanEndpoint = '[fe80::::::]:8443';
        assert.equal(await restored.verifyPairing(), 'connected');
        assert.deepEqual(receivedBodies.get('/v1/session'), { deviceKind: 'tablet' });
        assert.equal(restored.binding.lastLanEndpoint, '[fe80::1]:8443');
        restored.close();

        // Valid lanEndpoint from /v1/pair IS persisted directly.
        pairLanEndpoint = '192.168.1.55:8443';
        const session2 = await client.pairByUri(makeQrUri(mock, qrSecret), { access: 'full_agent' });
        assert.equal(session2.binding.lastLanEndpoint, '192.168.1.55:8443');
        session2.close();
        const restored2 = await client.restoreSession();
        assert.equal(restored2?.binding.lastLanEndpoint, '192.168.1.55:8443');
        restored2?.close();
    } finally {
        await mock.stop();
    }
});

test('repeat QR and code pairing preserve the existing ML-DSA pin even when the Ed25519 route is unchanged', async () => {
    const proto = await loadNearcordProto();
    const code = '482917305';
    const calls: string[] = [];
    const relay = new MockRelayServer(proto, {
        pairCode: { code, ticket: randomToken43() },
        handleRpc: ({ path }) => {
            calls.push(path);
            return { status: 200, body: { token: randomToken43(), capabilities: { access: 'chat' } } };
        },
    });
    await relay.start();
    try {
        const storage = new MemoryStorage();
        const client = new NearcordClient({
            appId: 'com.nearcord.test',
            appName: 'Test',
            relayUrl: relay.wsUrl,
            allowLoopbackWs: true,
            storage,
        });
        const pair = () => client.pairByUri(makeQrUri(relay, randomToken43()));
        (await pair()).close();
        const original = storage.getItem('device-v5:com.nearcord.test');
        const pin = relay.identityPin;
        relay.bridgeIdentity.secretKey.set(proto.generateIdentity().secretKey.subarray(32), 32);
        assert.notEqual(relay.identityPin, pin);
        await assert.rejects(
            pair().then((session) => session.close()),
            HandshakeFailedError,
        );
        await assert.rejects(
            client.pairByCode(code, { onSasCode: () => assert.fail('pin must be checked first') }),
            HandshakeFailedError,
        );
        assert.equal(storage.getItem('device-v5:com.nearcord.test'), original);
        assert.deepEqual(calls, ['/v1/pair']);
    } finally {
        await relay.stop();
    }
});

test('replacing a grant confirms only after the client vault commits and never disconnects on uncertain storage', async () => {
    const proto = await loadNearcordProto(),
        memory = new MemoryStorage();
    const key = 'device-v5:com.nearcord.test',
        calls: string[] = [];
    const first = randomToken43(),
        next = randomToken43();
    let fail = false,
        issued = false;
    const storage = {
        getItem: memory.getItem.bind(memory),
        removeItem: memory.removeItem.bind(memory),
        setItem(name: string, value: string) {
            if (fail) throw new Error('test disk full');
            memory.setItem(name, value);
        },
    };
    const relay = new MockRelayServer(proto, {
        handleRpc: ({ path }) => {
            calls.push(path);
            if (path === '/v1/pair') {
                const replacement = issued;
                issued = true;
                return {
                    status: 200,
                    body: { token: replacement ? next : first, replacement, capabilities: { access: 'chat' } },
                };
            }
            assert.equal(path, '/v1/session');
            assert.equal(JSON.parse(memory.getItem(key)!).pairing.bearerToken, next);
            return { status: 200, body: { paired: true, capabilities: { access: 'chat' } } };
        },
    });
    await relay.start();
    try {
        const client = new NearcordClient({
            appId: 'com.nearcord.test',
            appName: 'Test',
            relayUrl: relay.wsUrl,
            allowLoopbackWs: true,
            storage,
        });
        const pair = () => client.pairByUri(makeQrUri(relay, randomToken43()));
        (await pair()).close();
        fail = true;
        await assert.rejects(pair(), /disk full/);
        assert.equal(JSON.parse(memory.getItem(key)!).pairing.bearerToken, first);
        fail = false;
        (await pair()).close();
        assert.deepEqual(calls, ['/v1/pair', '/v1/pair', '/v1/pair', '/v1/session']);
    } finally {
        await relay.stop();
    }
});

test('LAN preference skips other keys, returns from Relay when idle, and falls back without a local resume', async (t) => {
    const proto = await loadNearcordProto();
    const auth: MockClientAuthInfo[] = [];
    const caps = { access: 'chat', openOnComputer: false };
    const mock = new MockRelayServer(proto, {
        onClientAuth(info) {
            auth.push(info);
        },
        handleRpc(ctx) {
            if (ctx.path === '/v1/pair') return { status: 200, body: { token: randomToken43(), capabilities: caps } };
            return { status: 200, body: { paired: true, capabilities: caps } };
        },
    });
    await mock.start();
    const dial = createHeaderCapableWsFactory();
    const local: WebSocketLike[] = [];
    let nearby = false;
    let wrong = 0;
    const client = new NearcordClient({
        appId: 'com.nearcord.example',
        appName: 'LAN',
        allowLoopbackWs: true,
        authMode: 'headers',
        relayUrl: mock.wsUrl,
        webSocketFactory: dial,
        appBearerToken: 'relay-only',
        lan: {
            async *candidates() {
                const route = {
                    endpoint: '127.0.0.1:1234',
                    bridgeId: mock.bridgeId,
                    bridgePublicKey: mock.bridgePublicKey,
                };
                yield {
                    ...route,
                    bridgePublicKey: randomToken43(),
                    open() {
                        wrong++;
                        throw new Error('wrong computer');
                    },
                };
                if (!nearby) return;
                yield {
                    ...route,
                    open(headers) {
                        const socket = dial(mock.wsUrl, headers);
                        local.push(socket);
                        return socket;
                    },
                };
            },
        },
    });
    try {
        const session = await client.pairByUri(makeQrUri(mock, randomToken43()));
        t.after(() => session.close());
        assert.equal(session.connectionState, 'connected_relay');
        nearby = true;
        const now = Date.now();
        t.mock.method(Date, 'now', () => now + 31_000);
        assert.equal(await session.verifyPairing(), 'connected');
        assert.equal(session.connectionState, 'connected_lan');
        assert.equal(local.length, 1);
        nearby = false;
        local[0]!.close(4000, 'network changed');
        assert.equal(await session.verifyPairing(), 'connected');
        assert.equal(session.connectionState, 'connected_relay');
        assert.equal(mock.completedHandshakes, 3);
        assert.deepEqual(
            auth.map((entry) => entry.bearer),
            ['relay-only', null, 'relay-only'],
        );
        assert.equal(wrong, 0);
        session.close();
    } finally {
        await mock.stop();
    }
});
