import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sameRelayOrigin } from '../src/encoding.ts';
import {
    FLAG_DATA,
    FLAG_END_OF_BODY,
    instantiateProto,
    loadNearcordProto,
    MSG_REQ_CANCEL,
    MSG_RESP_BODY,
    MSG_RESP_HEAD,
    MSG_ROUTE_HINT,
    MSG_STREAM_DELTA,
    MSG_STREAM_END,
    MSG_STREAM_START,
} from '../src/proto.ts';
import { loadWasmBytes } from '../src/wasm.ts';

test('JS SDK WASM enforces commit-reveal SAS (3422 B ClientFinish), isolated key buffers, 262_118 B client payload cap, and strict mux meta', async () => {
    const proto = await loadNearcordProto();
    const bridge = proto.generateIdentity();
    const device = proto.generateIdentity();

    // P2.2: secretKey and publicKey must not share an ArrayBuffer
    assert.notEqual(bridge.secretKey.buffer, bridge.publicKey.buffer);
    assert.notEqual(device.secretKey.buffer, device.publicKey.buffer);

    // P1.1: commit-reveal handshake + ServerPending refuses SAS/transcript
    const cInit = proto.clientInit(device.secretKey);
    const sAcc = proto.serverAccept(cInit.clientHello, bridge.secretKey);
    assert.throws(() => proto.sessionSas(sAcc.handle));
    assert.throws(() => proto.sessionTranscript(sAcc.handle));

    const cFin = proto.clientFinish(cInit.handle, sAcc.serverHello, bridge.publicKey);
    assert.equal(cInit.clientHello.length, 3233);
    assert.equal(sAcc.serverHello.length, 6494);
    assert.equal(cFin.length, 3422);
    assert.deepEqual(proto.peerIdentityPin(cInit.handle), proto.identityPin(bridge.secretKey));
    proto.serverFinalize(sAcc.handle, cFin);
    assert.deepEqual(proto.peerIdentityPin(sAcc.handle), proto.identityPin(device.secretKey));
    assert.equal(proto.sessionSas(cInit.handle), proto.sessionSas(sAcc.handle));
    assert.deepEqual(proto.sessionTranscript(cInit.handle), proto.sessionTranscript(sAcc.handle));
    proto.closeSession(cInit.handle);
    proto.closeSession(sAcc.handle);

    // P1.2: client frame payload <= 262_118 B
    const okClientFrame = proto.encodeClientFrame(FLAG_DATA, 1, new Uint8Array(262_118));
    assert.equal(okClientFrame.length, 262_128);
    assert.throws(() => proto.encodeClientFrame(FLAG_DATA, 1, new Uint8Array(262_119)));

    // P2.5: strict mux meta bit validation (including out-of-range u16 / non-integer rejection)
    const payload = new TextEncoder().encode('{}');
    assert.throws(() => proto.encodeMuxFrame(MSG_RESP_HEAD, 1, 0x0400 | 200, payload));
    assert.throws(() => proto.encodeMuxFrame(MSG_RESP_HEAD, 1, 0x8000 | 199, payload));
    assert.throws(() => proto.encodeMuxFrame(MSG_RESP_HEAD, 1, 0x10000 | 0x8000 | 200, payload));
    assert.throws(() => proto.encodeMuxFrame(MSG_RESP_HEAD, 1, -1, payload));
    assert.throws(() => proto.encodeMuxFrame(MSG_RESP_HEAD, 1, 200.5, payload));
    assert.throws(() => proto.encodeMuxFrame(MSG_RESP_HEAD, 1, Number.NaN, payload));
    assert.throws(() => proto.encodeMuxFrame(0x100 | MSG_RESP_HEAD, 1, 0x8000 | 200, payload));
    assert.throws(() => proto.encodeMuxFrame(MSG_RESP_HEAD, -1, 0x8000 | 200, payload));
    assert.throws(() => proto.encodeMuxFrame(MSG_STREAM_END, 1, 0x4000 | 200, payload));
    assert.throws(() => proto.encodeMuxFrame(MSG_STREAM_START, 1, 0x8000 | 200, new Uint8Array(0)));
    assert.throws(() => proto.encodeMuxFrame(MSG_STREAM_START, 1, 0x10000 | 200, new Uint8Array(0)));
    assert.throws(() => proto.encodeMuxFrame(MSG_STREAM_DELTA, 1, 4, payload));
    assert.throws(() => proto.encodeMuxFrame(MSG_RESP_BODY, 1, 1, payload));
    assert.throws(() => proto.encodeMuxFrame(MSG_REQ_CANCEL, 1, 1, new Uint8Array(0)));
    assert.throws(() => proto.encodeMuxFrame(MSG_ROUTE_HINT, 0, 1, payload));
    assert.throws(() => proto.encodeClientFrame(0x101, 1, payload));
    assert.throws(() => proto.encodeClientFrame(FLAG_DATA, -1, payload));

    assert.equal(
        proto.decodeMuxFrame(proto.encodeMuxFrame(MSG_RESP_BODY, 1, FLAG_END_OF_BODY, payload)).meta,
        FLAG_END_OF_BODY,
    );
    assert.equal(proto.decodeMuxFrame(proto.encodeMuxFrame(MSG_STREAM_START, 1, 200, new Uint8Array(0))).meta, 200);

    // Check both seeds in a fresh WASM instance after each completed key operation.
    let capturedMem: WebAssembly.Memory | undefined;
    const origInstantiate = WebAssembly.instantiate;
    WebAssembly.instantiate = (async (...args: Parameters<typeof WebAssembly.instantiate>) => {
        const res: unknown = await origInstantiate.apply(WebAssembly, args as never);
        const inst =
            res && typeof res === 'object' && 'instance' in res
                ? (res as WebAssembly.WebAssemblyInstantiatedSource).instance
                : (res as WebAssembly.Instance);
        capturedMem = inst.exports.memory as WebAssembly.Memory;
        return res;
    }) as typeof WebAssembly.instantiate;
    let tracked;
    try {
        tracked = await instantiateProto(await loadWasmBytes());
    } finally {
        WebAssembly.instantiate = origInstantiate;
    }
    if (!(capturedMem instanceof WebAssembly.Memory)) {
        throw new Error('Expected WebAssembly.Memory to be captured');
    }
    const fresh = tracked.generateIdentity();
    const seeds = Buffer.from(fresh.secretKey.buffer, fresh.secretKey.byteOffset, fresh.secretKey.length);
    const assertCleared = (action: string) => {
        const heap = Buffer.from(capturedMem!.buffer);
        for (const start of [0, 32]) {
            assert.ok(!heap.includes(seeds.subarray(start, start + 32)), `Seed left after ${action}`);
        }
    };
    assertCleared('generateIdentity');
    tracked.publicKeyFromSecret(fresh.secretKey);
    assertCleared('publicKeyFromSecret');
    tracked.identityPin(fresh.secretKey);
    assertCleared('identityPin');
    tracked.signBridgeAuth(tracked.bridgeIdFromPublicKey(fresh.publicKey), 42, fresh.secretKey);
    assertCleared('signBridgeAuth');
    const pending = tracked.clientInit(fresh.secretKey);
    tracked.closeSession(pending.handle);
    assertCleared('cancelled client');
    fresh.secretKey.fill(0);
});

test('sameRelayOrigin accepts exact origin and single-label regional shards while rejecting foreign/multi-label/IP shards', () => {
    const base = 'wss://relay.nearcord.com/v2/client';
    assert.equal(sameRelayOrigin(base, base), true);
    assert.equal(sameRelayOrigin('wss://eu.relay.nearcord.com/v2/client', base), true);
    assert.equal(sameRelayOrigin('wss://us-east1.relay.nearcord.com:443/v2/client', base), true);
    assert.equal(sameRelayOrigin('wss://a.b.relay.nearcord.com/v2/client', base), false);
    assert.equal(sameRelayOrigin('wss://evil-relay.nearcord.com/v2/client', base), false);
    assert.equal(sameRelayOrigin('wss://other.example/v2/client', base), false);
    assert.equal(sameRelayOrigin('wss://eu.relay.nearcord.com:8443/v2/client', base), false);
    assert.equal(sameRelayOrigin('ws://eu.relay.nearcord.com/v2/client', base), false);
    assert.equal(sameRelayOrigin('wss://127.0.0.1:8443/v2/client', 'wss://127.0.0.1:8443/v2/client'), true);
    assert.equal(sameRelayOrigin('wss://eu.127.0.0.1:8443/v2/client', 'wss://127.0.0.1:8443/v2/client'), false);
});
