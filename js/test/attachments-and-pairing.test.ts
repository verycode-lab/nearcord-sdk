import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeBase64Url } from '../src/encoding.ts';
import {
    AccessDeniedError,
    Attachment,
    HarnessUnavailableError,
    InvalidInteractionResponseError,
    InvalidInvitationError,
    MockNearcordSession,
    ModelUnsupportedError,
    NearcordClient,
    NearcordError,
    TurnCancelledError,
    UnsupportedMediaTypeError,
    errorFromHttp,
    formatPairCode,
    loadNearcordProto,
    normalizePairCode,
    parsePairingUri,
    redeemPairCode,
    validateAttachmentList,
} from '../src/index.ts';

function fakeJpeg(size = 64): Uint8Array {
    const b = new Uint8Array(size);
    b[0] = 0xff;
    b[1] = 0xd8;
    b[2] = 0xff;
    b[3] = 0xe0;
    return b;
}

function fakeWav(size = 64): Uint8Array {
    const b = new Uint8Array(size);
    b.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    b.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
    return b;
}

function fakePdf(): Uint8Array {
    return new TextEncoder().encode('%PDF-1.7\n1 0 obj <<>> endobj\n%%EOF');
}

test('PDF budget, Unicode filenames, strict UTF-8 JSON and truncated headers', () => {
    const bytes = new Uint8Array(8 * 1024 * 1024 + 1);
    bytes.set(fakePdf());
    const pdf = Attachment.pdf(bytes.subarray(0, -1), { filename: '📝'.repeat(128) });
    assert.equal(validateAttachmentList([pdf])[0]?.byteLength, bytes.length - 1);
    assert.throws(() => Attachment.pdf(bytes), RangeError);
    assert.throws(() => validateAttachmentList([pdf, Attachment.text('x')]), RangeError);
    for (const filename of [' file', 'file ', 'file\u202e', 'a\u2028b', '📝'.repeat(129), '\ud800']) {
        assert.throws(() => Attachment.pdf(fakePdf(), { filename }), TypeError);
    }
    const enc = new TextEncoder();
    assert.throws(() => Attachment.json(enc.encode('\ufeff{}')), TypeError);
    assert.throws(() => Attachment.audio('audio/mpeg', enc.encode('ID3')), TypeError);
    assert.throws(() => Attachment.audio('audio/ogg', enc.encode('OggS')), TypeError);
    assert.throws(() => Attachment.pdf(enc.encode('%PDF-')), TypeError);
    // JavaScript consumers can call this method without TypeScript's media type restriction.
    assert.throws(() => Reflect.apply(Attachment.audio, Attachment, ['application/pdf', fakePdf()]), TypeError);
});

test('Attachment validates universal MIME types (image, audio, pdf, json, text, csv)', () => {
    const jpg = Attachment.jpeg(fakeJpeg(), { filename: 'engine.jpg', detail: 'high' });
    assert.equal(jpg.mediaType, 'image/jpeg');
    assert.equal(jpg.filename, 'engine.jpg');
    assert.equal(jpg.detail, 'high');

    const wav = Attachment.audio('audio/wav', fakeWav(), { filename: 'bearing-noise.wav' });
    assert.equal(wav.mediaType, 'audio/wav');
    assert.equal(wav.filename, 'bearing-noise.wav');

    const mp3 = Attachment.audio('audio/mpeg', new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00]));
    assert.equal(mp3.mediaType, 'audio/mpeg');

    const mp4 = Attachment.audio(
        'audio/mp4',
        new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]),
    );
    assert.equal(mp4.mediaType, 'audio/mp4');

    const ogg = Attachment.audio('audio/ogg', new TextEncoder().encode('OggS\x00\x02\x00\x00\x00\x00\x00\x00'));
    assert.equal(ogg.mediaType, 'audio/ogg');

    const pdf = Attachment.pdf(fakePdf(), { filename: 'manual.pdf' });
    assert.equal(pdf.mediaType, 'application/pdf');

    const obd = Attachment.json({ dtc: ['P0300'], rpm: 2450 }, { filename: 'obd2.json' });
    assert.equal(obd.mediaType, 'application/json');

    const txt = Attachment.text('Bearing hum starts at 70 km/h', { filename: 'notes.txt' });
    assert.equal(txt.mediaType, 'text/plain');

    const csv = Attachment.csv('time,rpm\n0,800\n1,2400\n', { filename: 'telemetry.csv' });
    assert.equal(csv.mediaType, 'text/csv');

    const wire = obd.toWireObject();
    assert.equal(wire.mediaType, 'application/json');
    assert.equal(wire.filename, 'obd2.json');
    assert.ok(wire.data.length > 0);
});

test('Attachment rejects spoofed magic bytes, disallowed MIME, path traversal, caps, and isolates Node Buffers (P2.5)', () => {
    // Disallowed MIME types
    assert.throws(() => new Attachment('text/html', new TextEncoder().encode('<script>alert(1)</script>')), TypeError);
    assert.throws(() => new Attachment('image/svg+xml', new TextEncoder().encode('<svg/>')), TypeError);
    assert.throws(() => new Attachment('application/javascript', new TextEncoder().encode('alert(1)')), TypeError);

    // Spoofed magic bytes
    const fakeScript = new TextEncoder().encode('#!/bin/sh\nrm -rf /\n');
    assert.throws(() => Attachment.audio('audio/wav', fakeScript), TypeError);
    assert.throws(() => Attachment.pdf(fakeScript), TypeError);
    assert.throws(() => Attachment.jpeg(fakeScript), TypeError);

    // Bad JSON / NUL byte / control characters / JSON depth & non-finite numbers / MP3 header
    assert.throws(() => Attachment.json('{not valid json'), TypeError);
    assert.throws(() => Attachment.json('{"n":1e500}'), TypeError);
    const depth12 = `${'['.repeat(12)}1${']'.repeat(12)}`;
    assert.equal(Attachment.json(depth12).mediaType, 'application/json');
    const depth13 = `${'['.repeat(13)}1${']'.repeat(13)}`;
    assert.throws(() => Attachment.json(depth13), RangeError);
    const duplicateKeyDepth13 = `{"a":${'['.repeat(12)}1${']'.repeat(12)},"a":1}`;
    assert.throws(() => Attachment.json(duplicateKeyDepth13), RangeError);

    assert.throws(() => Attachment.text(new Uint8Array([0x61, 0x00, 0x62])), TypeError);
    assert.throws(() => Attachment.text('bad\u0007bell'), TypeError);
    assert.throws(() => Attachment.text('bad\u0085c1'), TypeError);
    assert.equal(Attachment.text('ok\tline1\r\nline2').mediaType, 'text/plain');

    assert.equal(Attachment.audio('audio/mpeg', new Uint8Array([0xff, 0xfb, 0x90, 0x00])).mediaType, 'audio/mpeg');
    assert.throws(() => Attachment.audio('audio/mpeg', new Uint8Array([0xff, 0xfb, 0xf0, 0x00])), TypeError);
    assert.throws(() => Attachment.audio('audio/mpeg', new Uint8Array([0xff, 0xfb, 0x0c, 0x00])), TypeError);

    // Path traversal filenames
    assert.throws(() => Attachment.pdf(fakePdf(), { filename: '../../etc/passwd' }), TypeError);
    assert.throws(() => Attachment.pdf(fakePdf(), { filename: 'dir/file.pdf' }), TypeError);
    assert.throws(() => Attachment.pdf(fakePdf(), { filename: 'dir\\file.pdf' }), TypeError);
    assert.throws(() => Attachment.pdf(fakePdf(), { filename: '..' }), TypeError);

    // Detail on non-image rejected
    assert.throws(() => new Attachment('application/pdf', fakePdf(), { detail: 'high' }), TypeError);

    // Max 4 items / 8 MiB total
    const twoMb = fakeJpeg(2 * 1024 * 1024);
    assert.throws(
        () =>
            validateAttachmentList([
                Attachment.jpeg(twoMb),
                Attachment.jpeg(twoMb),
                Attachment.jpeg(twoMb),
                Attachment.jpeg(fakeJpeg(2 * 1024 * 1024 + 1)),
            ]),
        RangeError,
    );
    assert.throws(
        () =>
            validateAttachmentList([
                Attachment.jpeg(fakeJpeg()),
                Attachment.jpeg(fakeJpeg()),
                Attachment.jpeg(fakeJpeg()),
                Attachment.jpeg(fakeJpeg()),
                Attachment.jpeg(fakeJpeg()),
            ]),
        RangeError,
    );

    // P2.5: Node Buffer.slice() shares memory — verify Attachment makes genuine independent Uint8Array copies
    // on both construction and .bytes getter so mutating either original Buffer or .bytes NEVER alters wire data!
    const nodeBuf = Buffer.from(fakeJpeg(32));
    const att = Attachment.jpeg(nodeBuf);
    const wireBefore = att.toWireObject().data;

    // Mutate original Node Buffer
    nodeBuf.fill(0x00);
    assert.equal(att.bytes[0], 0xff);
    assert.equal(att.toWireObject().data, wireBefore);

    // Mutate returned `.bytes` view
    const getterCopy = att.bytes;
    getterCopy.fill(0x55);
    assert.equal(att.bytes[0], 0xff);
    assert.equal(att.toWireObject().data, wireBefore);
});

test('NearcordClient enforces Bridge reverse-DNS appId rule (P1.6) and errorFromHttp distinguishes 415 codes (P2.3)', () => {
    // P1.6: hyphenated / single-segment appIds must be rejected client-side before Bridge 400
    assert.throws(() => new NearcordClient({ appId: 'my-web-app', appName: 'My Web App' }), TypeError);
    assert.throws(() => new NearcordClient({ appId: 'singleword', appName: 'Single' }), TypeError);
    assert.throws(() => new NearcordClient({ appId: 'Lab.Upper.Case', appName: 'Upper' }), TypeError);
    const okClient = new NearcordClient({ appId: 'com.nearcord.example', appName: 'Example App' });
    assert.equal(okClient.appId, 'com.nearcord.example');

    // P2.3: 415 model_unsupported vs 415 unsupported_media_type preserve distinct classes & machine codes
    const modelErr = errorFromHttp(
        415,
        { error: 'model_unsupported', message: 'Selected model does not support audio' },
        true,
    );
    assert.ok(modelErr instanceof ModelUnsupportedError);
    assert.equal(modelErr.code, 'model_unsupported');

    const mediaErr = errorFromHttp(415, { error: 'unsupported_media_type', message: 'Harness rejects WAV' }, true);
    assert.ok(mediaErr instanceof UnsupportedMediaTypeError);
    assert.equal(mediaErr.code, 'unsupported_media_type');
});

test('parsePairingUri validates v4 QR URIs strictly and rejects legacy/tampered URIs', async () => {
    const proto = await loadNearcordProto();
    const id = proto.generateIdentity();
    const ik = encodeBase64Url(id.publicKey);
    const bid = proto.bridgeIdFromPublicKey(id.publicKey);
    const secret = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));

    const pq = encodeBase64Url(proto.identityPin(id.secretKey));
    const uri = `nearcord://pair?v=4&pq=${pq}&bid=${bid}&ik=${ik}&s=${secret}&relay=${encodeURIComponent('wss://relay.nearcord.com/v2/client')}&lan=${encodeURIComponent('192.168.1.42:8443')}`;
    const parsed = parsePairingUri(uri, proto);
    assert.equal(parsed.version, 4);
    assert.equal(parsed.binding.identityPin, pq);
    for (const bad of [
        uri.replace('v=4', 'v=3'),
        uri.replace(`&pq=${pq}`, ''),
        `${uri}&pq=${pq}`,
        `${uri}&v=4`,
        `${uri}#extra`,
        `${uri}&unknown=1`,
    ]) {
        assert.throws(() => parsePairingUri(bad, proto), InvalidInvitationError);
    }
    assert.equal(parsed.binding.bridgeId, bid);
    assert.equal(parsed.binding.bridgePublicKey, ik);
    assert.equal(parsed.binding.relayUrl, 'wss://relay.nearcord.com/v2/client');
    assert.equal(parsed.binding.lastLanEndpoint, '192.168.1.42:8443');
    assert.equal(parsed.secret, secret);

    // Reject v1/v2 legacy QR
    assert.throws(
        () => parsePairingUri(`nearcord://pair?v=1&url=https://192.168.1.1:8443&pin=abc&secret=${secret}`, proto),
        InvalidInvitationError,
    );

    // Reject mismatched bid vs ik
    const other = proto.generateIdentity();
    const wrongBid = proto.bridgeIdFromPublicKey(other.publicKey);
    assert.throws(
        () =>
            parsePairingUri(
                `nearcord://pair?v=4&pq=${pq}&bid=${wrongBid}&ik=${ik}&s=${secret}&relay=wss://relay.nearcord.com/v2/client`,
                proto,
            ),
        InvalidInvitationError,
    );

    // Reject non-wss relay URL
    assert.throws(
        () =>
            parsePairingUri(
                `nearcord://pair?v=4&pq=${pq}&bid=${bid}&ik=${ik}&s=${secret}&relay=http://evil.com/v2/client`,
                proto,
            ),
        InvalidInvitationError,
    );

    // Pair code normalization & formatting
    assert.equal(normalizePairCode('482-917-305'), '482917305');
    assert.equal(normalizePairCode('482 917 305'), '482917305');
    assert.equal(formatPairCode('482917305'), '482-917-305');
    assert.throws(() => normalizePairCode('482-917-30'), InvalidInvitationError);
    assert.throws(() => normalizePairCode('abc-def-ghi'), InvalidInvitationError);
});

test('redeemPairCode enforces sameRelayOrigin on returned relayUrl', async () => {
    const proto = await loadNearcordProto();
    const id = proto.generateIdentity();
    const bridgePublicKey = encodeBase64Url(id.publicKey);
    const bridgeId = proto.bridgeIdFromPublicKey(id.publicKey);
    const pairTicket = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const codeHash = proto.pairCodeHash('482917305');

    const redeemWithReturnedRelay = (returnedRelayUrl: string, allowLoopbackWs = false) =>
        redeemPairCode(
            {
                relayUrl: 'wss://relay.nearcord.com/v2/client',
                appId: 'com.nearcord.example',
                codeHash,
                allowLoopbackWs,
                fetchImpl: async () =>
                    new Response(
                        JSON.stringify({
                            bridgeId,
                            bridgePublicKey,
                            relayUrl: returnedRelayUrl,
                            pairTicket,
                        }),
                        { status: 200, headers: { 'Content-Type': 'application/json' } },
                    ),
            },
            proto,
        );

    // Exact origin and single-label regional shard are accepted
    const exact = await redeemWithReturnedRelay('wss://relay.nearcord.com/v2/client');
    assert.equal(exact.binding.relayUrl, 'wss://relay.nearcord.com/v2/client');
    assert.equal(exact.pairTicket, pairTicket);

    const regional = await redeemWithReturnedRelay('wss://eu.relay.nearcord.com/v2/client');
    assert.equal(regional.binding.relayUrl, 'wss://eu.relay.nearcord.com/v2/client');

    // Foreign relay, multi-label subdomain, port mismatch, and ws downgrade are rejected
    for (const untrusted of [
        'wss://evil.example/v2/client',
        'wss://evil-relay.nearcord.com/v2/client',
        'wss://a.b.relay.nearcord.com/v2/client',
        'wss://relay.nearcord.com:8443/v2/client',
    ]) {
        await assert.rejects(() => redeemWithReturnedRelay(untrusted), InvalidInvitationError);
    }
    await assert.rejects(() => redeemWithReturnedRelay('ws://127.0.0.1:8443/v2/client', true), InvalidInvitationError);
});

test('MockNearcordSession matches Bridge AccessLevel enforcement, ModelCatalog shape, TurnEvents, and Interactions', async () => {
    let receivedInteractionDecision: unknown = null;
    const session = new MockNearcordSession({
        access: 'chat',
        acceptedMediaTypes: ['image/jpeg', 'application/json'],
        responder: async (ctx) => {
            if (ctx.request.outputSchema) {
                return JSON.stringify({ ok: true, demo: true });
            }
            if (ctx.request.text === 'Run tests') {
                receivedInteractionDecision = await ctx.askInteraction({
                    turnId: 'turn_mock_1',
                    kind: 'command',
                    data: { command: 'npm test' },
                });
                return 'Tests passed';
            }
            return `Demo reply: ${ctx.request.text ?? ''}`;
        },
    });
    const caps = await session.capabilities();
    assert.equal(caps.defaultHarness, 'codex');
    assert.equal(caps.harnesses[0]?.capabilities.turnEvents, true);
    assert.equal(caps.harnesses[0]?.capabilities.interactiveAgent, true);
    assert.deepEqual(caps.harnesses[0]?.capabilities.acceptedMediaTypes, ['image/jpeg', 'application/json']);

    // P2.2: ModelCatalog matches real Bridge field names
    const catalog = await session.models();
    assert.equal(catalog.models[0]?.displayName, 'GPT-5 Codex (Mock)');
    assert.deepEqual(catalog.models[0]?.supportedReasoningEfforts, ['low', 'medium', 'high']);

    // P2.4: AccessLevel enforcement in mock matches Bridge
    assert.equal(session.grantedAccess, 'chat');
    await assert.rejects(() => session.createThread({ access: 'workspace' }), AccessDeniedError);
    await assert.rejects(() => session.listProjects(), AccessDeniedError);

    // Request upgrade to full_agent -> unlocks full_agent thread, projects & interactions
    assert.equal(await session.requestAccess('full_agent'), 'full_agent');
    assert.equal(session.grantedAccess, 'full_agent');
    const projects = await session.listProjects();
    assert.ok(projects.length >= 1);
    assert.ok(projects[0]!.roots.length >= 1);

    const thread = await session.createThread({ title: 'Demo', access: 'full_agent' });
    assert.equal(thread.access, 'full_agent');
    const turn = thread.send({
        text: 'Check OBD',
        events: true,
        attachments: [Attachment.json({ dtc: ['P0420'] })],
    });
    const deltas: string[] = [];
    const types: string[] = [];
    let finalReply = '';
    for await (const ev of turn.events) {
        types.push(ev.type);
        if (ev.type === 'delta') deltas.push(ev.text);
        if (ev.type === 'done') finalReply = ev.reply;
    }
    assert.equal(finalReply, await turn.result());
    assert.ok(deltas.join('').includes('Check OBD'));
    assert.ok(types.includes('turn_started'));

    // Completed turn cancel is a safe no-op
    await turn.cancel();

    // Interactive Codex prompt + structured response roundtrip
    const interactiveTurn = thread.send({ text: 'Run tests', events: true });
    for await (const ev of interactiveTurn.events) {
        if (ev.type === 'interaction_requested') {
            assert.equal((await thread.pendingInteractions()).length, 1);
            await thread.respondInteraction(ev.interaction.id, { decision: 'accept' });
        }
    }
    assert.equal(await interactiveTurn.result(), 'Tests passed');
    assert.deepEqual(receivedInteractionDecision, { decision: 'accept' });

    // Unsupported MIME on mock harness -> 415 UnsupportedMediaTypeError
    const badTurn = thread.send({
        text: 'Listen to bearing',
        attachments: [Attachment.audio('audio/wav', fakeWav())],
    });
    await assert.rejects(() => badTurn.result(), UnsupportedMediaTypeError);

    // Structured JSON output
    const structured = await thread.sendStructured<{ ok: boolean; demo: boolean }>({
        text: 'Plan',
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    });
    assert.equal(structured.ok, true);
    assert.equal(structured.demo, true);

    // MockNearcordSession parity: empty turn, invalid outputSchema, bad structured JSON, and harnessId checks
    assert.throws(() => thread.send({ text: '   ' }), TypeError);
    await assert.rejects(
        () => thread.sendStructured({ text: 'bad', outputSchema: null as unknown as Record<string, unknown> }),
        TypeError,
    );
    await assert.rejects(() => session.listProjects('antigravity'), HarnessUnavailableError);
    await assert.rejects(() => session.collaborationModes('BadHarness'), TypeError);
    await assert.rejects(() => session.skills('antigravity'), HarnessUnavailableError);

    const badJsonSession = new MockNearcordSession({ responder: () => 'not-json' });
    const badJsonThread = await badJsonSession.createThread();
    await assert.rejects(
        () => badJsonThread.sendStructured({ text: 'hi', outputSchema: { type: 'object' } }),
        (err: unknown) => err instanceof NearcordError && err.code === 'invalid_structured_output',
    );
});

test('MockNearcordSession enforces availableDecisions (including []) and exposes session.cancelReview', async () => {
    const allowedPolicy = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } };
    const session = new MockNearcordSession({
        access: 'full_agent',
        responder: async (ctx) => {
            if (ctx.request.text === 'empty') {
                await ctx.askInteraction({
                    turnId: 'turn_empty',
                    kind: 'command',
                    data: { availableDecisions: [] },
                });
                return 'unreachable';
            }
            const answer = await ctx.askInteraction({
                turnId: 'turn_policy',
                kind: 'command',
                data: { availableDecisions: ['cancel', allowedPolicy] },
            });
            return JSON.stringify(answer);
        },
    });
    const thread = await session.createThread({ access: 'full_agent' });

    // Empty availableDecisions rejects every response and stays pending until cancelled
    const emptyTurn = thread.send({ text: 'empty', events: true });
    for await (const ev of emptyTurn.events) {
        if (ev.type === 'interaction_requested') {
            await assert.rejects(
                () => session.respondInteraction(thread.id, ev.interaction.id, { decision: 'decline' }),
                InvalidInteractionResponseError,
            );
            await assert.rejects(
                () => session.respondInteraction(thread.id, ev.interaction.id, { decision: allowedPolicy }),
                InvalidInteractionResponseError,
            );
            assert.equal((await session.pendingInteractions(thread.id)).length, 1);
            await emptyTurn.cancel();
        }
    }
    await assert.rejects(() => emptyTurn.result(), TurnCancelledError);

    // Structured decisions are validated canonically against availableDecisions
    const policyTurn = thread.send({ text: 'policy', events: true });
    for await (const ev of policyTurn.events) {
        if (ev.type === 'interaction_requested') {
            await assert.rejects(
                () =>
                    session.respondInteraction(thread.id, ev.interaction.id, {
                        decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['rm', '-rf'] } },
                    }),
                InvalidInteractionResponseError,
            );
            await assert.rejects(
                () => session.respondInteraction(thread.id, ev.interaction.id, { decision: 'accept' }),
                InvalidInteractionResponseError,
            );
            await session.respondInteraction(thread.id, ev.interaction.id, { decision: allowedPolicy });
        }
    }
    assert.deepEqual(JSON.parse(await policyTurn.result()), { decision: allowedPolicy });

    // MockNearcordSession.cancelReview(threadId) parity
    await assert.rejects(
        () => session.cancelReview(thread.id),
        (err: unknown) => err instanceof NearcordError && err.code === 'no_active_turn',
    );
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(() => session.cancelReview(thread.id, aborted.signal), TurnCancelledError);
});
