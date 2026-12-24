import { utf8Decoder, utf8Encoder } from './encoding.ts';
import { HandshakeFailedError, NearcordError } from './errors.ts';
import { loadWasmBytes, type WasmSource } from './wasm.ts';

export const FLAG_HANDSHAKE = 0x00;
export const FLAG_DATA = 0x01;
export const FLAG_EPHEMERAL = 0x02;
export const FLAG_ACK = 0x04;

export const MSG_REQ_HEAD = 0x10;
export const MSG_REQ_BODY = 0x11;
export const MSG_REQ_CANCEL = 0x12;
export const MSG_RESP_HEAD = 0x20;
export const MSG_RESP_BODY = 0x21;
export const MSG_STREAM_START = 0x22;
export const MSG_STREAM_DELTA = 0x23;
export const MSG_STREAM_END = 0x24;
export const MSG_ROUTE_HINT = 0x30;
export const MSG_PAIRING_REVOKED = 0x31;

export const FLAG_WANT_STREAM = 0x0001;
export const FLAG_END_OF_BODY = 0x0002;
export const MAX_MUX_BODY_BYTES = 65_529;

interface WasmExports {
    readonly __stack_low: WebAssembly.Global;
    readonly __stack_high: WebAssembly.Global;
    memory: WebAssembly.Memory;
    nearcord_alloc(len: number): number;
    nearcord_free(ptr: number, len: number): void;
    nearcord_result_ptr(): number;
    nearcord_result_len(): number;
    nearcord_clear_result(): void;
    nearcord_generate_signing_identity(): number;
    nearcord_identity_pin(secPtr: number, secLen: number): number;
    nearcord_peer_identity_pin(handle: bigint): number;
    nearcord_public_key_from_secret(secPtr: number, secLen: number): number;
    nearcord_bridge_id(pubPtr: number, pubLen: number): number;
    nearcord_device_mau_hash(appPtr: number, appLen: number, keyPtr: number, keyLen: number): number;
    nearcord_sign_bridge_auth(bidPtr: number, bidLen: number, ts: bigint, secPtr: number, secLen: number): number;
    nearcord_client_init(secPtr: number, secLen: number): number;
    nearcord_client_finish(handle: bigint, shPtr: number, shLen: number, pubPtr: number, pubLen: number): number;
    nearcord_server_accept(chPtr: number, chLen: number, secPtr: number, secLen: number): number;
    nearcord_server_finalize(handle: bigint, cfPtr: number, cfLen: number): number;
    nearcord_seal_payload(handle: bigint, flags: number, seq: bigint, ptPtr: number, ptLen: number): number;
    nearcord_open_payload(handle: bigint, flags: number, seq: bigint, plPtr: number, plLen: number): number;
    nearcord_matches_grant(tokenPtr: number, tokenLen: number, digestPtr: number, digestLen: number): number;
    nearcord_session_sas(handle: bigint): number;
    nearcord_session_transcript(handle: bigint): number;
    nearcord_pair_code_hash(codePtr: number, codeLen: number): number;
    nearcord_close_session(handle: bigint): number;
    nearcord_encode_client_frame(flags: number, seq: bigint, plPtr: number, plLen: number): number;
    nearcord_decode_client_frame(rawPtr: number, rawLen: number): number;
    nearcord_encode_bridge_frame(
        flags: number,
        sidPtr: number,
        sidLen: number,
        seq: bigint,
        plPtr: number,
        plLen: number,
    ): number;
    nearcord_decode_bridge_frame(rawPtr: number, rawLen: number): number;
    nearcord_encode_mux_frame(msgType: number, reqId: number, meta: number, bodyPtr: number, bodyLen: number): number;
    nearcord_decode_mux_frame(rawPtr: number, rawLen: number): number;
}

export class NearcordProtoError extends NearcordError {
    readonly protoCode: number;

    constructor(code: number, message = `nearcord-proto error (${code})`) {
        super(message, { code: 'proto_error' });
        this.protoCode = code;
    }
}

export interface IdentityKeyPair {
    /** Ed25519 seed || independent ML-DSA-65 seed, 64 private bytes. */
    readonly secretKey: Uint8Array;
    readonly publicKey: Uint8Array;
}

export interface DecodedClientFrame {
    readonly flags: number;
    readonly seq: bigint;
    readonly payload: Uint8Array;
}

export interface DecodedBridgeFrame {
    readonly flags: number;
    readonly sessionBytes: Uint8Array;
    readonly seq: bigint;
    readonly payload: Uint8Array;
}

export interface DecodedMuxFrame {
    readonly msgType: number;
    readonly requestId: number;
    readonly meta: number;
    readonly body: Uint8Array;
}

export interface NearcordProto {
    generateIdentity(): IdentityKeyPair;
    identityPin(secretKey: Uint8Array): Uint8Array;
    peerIdentityPin(handle: bigint): Uint8Array;
    publicKeyFromSecret(secretKey: Uint8Array): Uint8Array;
    bridgeIdFromPublicKey(publicKey: Uint8Array): string;
    deviceMauHash(appId: string, deviceKey: Uint8Array): string;
    signBridgeAuth(bridgeId: string, timestampSec: bigint | number, secretKey: Uint8Array): string;
    clientInit(deviceSecret: Uint8Array): { handle: bigint; clientHello: Uint8Array };
    clientFinish(handle: bigint, serverHello: Uint8Array, expectedBridgePub: Uint8Array): Uint8Array;
    serverAccept(
        clientHello: Uint8Array,
        bridgeSecret: Uint8Array,
    ): {
        handle: bigint;
        peerDevicePublicKey: Uint8Array;
        serverHello: Uint8Array;
    };
    serverFinalize(handle: bigint, clientFinish: Uint8Array): Uint8Array;
    sealPayload(handle: bigint, flags: number, seq: bigint | number, plaintext: Uint8Array): Uint8Array;
    openPayload(handle: bigint, flags: number, seq: bigint | number, payload: Uint8Array): Uint8Array | null;
    sessionSas(handle: bigint): string;
    sessionTranscript(handle: bigint): Uint8Array;
    matchesGrantDigest(token: string, digest: Uint8Array): boolean;
    pairCodeHash(code: string): string;
    closeSession(handle: bigint): void;
    encodeClientFrame(flags: number, seq: bigint | number, payload: Uint8Array): Uint8Array;
    decodeClientFrame(raw: Uint8Array): DecodedClientFrame;
    encodeBridgeFrame(flags: number, sessionBytes: Uint8Array, seq: bigint | number, payload: Uint8Array): Uint8Array;
    decodeBridgeFrame(raw: Uint8Array): DecodedBridgeFrame;
    encodeMuxFrame(msgType: number, requestId: number, meta: number, body: Uint8Array): Uint8Array;
    decodeMuxFrame(raw: Uint8Array): DecodedMuxFrame;
}

const MAX_U64 = 0xffff_ffff_ffff_ffffn;

function assertUintRange(name: string, value: number, max: number, errorCode = -4): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
        throw new NearcordProtoError(errorCode, `${name} must be an integer in 0..=${max}`);
    }
    return value;
}

function assertU64(name: string, value: bigint | number): bigint {
    if (typeof value === 'bigint') {
        if (value < 0n || value > MAX_U64) {
            throw new NearcordProtoError(-4, `${name} must be an unsigned 64-bit integer`);
        }
        return value;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new NearcordProtoError(-4, `${name} must be a non-negative safe integer or uint64 bigint`);
    }
    return BigInt(value);
}

function memoryAccess(wasm: WasmExports) {
    const { memory, __stack_low: low, __stack_high: high } = wasm;
    // LLD supplies the exact bounds of the Rust scratch stack. Compiler
    // moves can leave temporary copies even when a value zeroizes on drop.
    const bottom: number = low?.value;
    const top: number = high?.value;
    if (
        !Number.isSafeInteger(bottom) ||
        !Number.isSafeInteger(top) ||
        bottom < 0 ||
        top <= bottom ||
        top > memory.buffer.byteLength
    ) {
        throw new NearcordProtoError(-7, 'Missing or invalid WASM stack bounds');
    }
    let depth = 0;
    function keyOperation<T>(run: () => T): T {
        depth++;
        try {
            return run();
        } finally {
            // Entropy is supplied by the host. A nested call must not wipe a
            // live outer frame. Reacquire memory after possible memory.grow.
            if (--depth === 0) new Uint8Array(memory.buffer, bottom, top - bottom).fill(0);
        }
    }

    function withBuf<T>(data: Uint8Array, fn: (ptr: number, len: number) => T): T {
        if (data.length === 0) return fn(0, 0);
        const ptr = wasm.nearcord_alloc(data.length);
        try {
            new Uint8Array(memory.buffer, ptr, data.length).set(data);
            return fn(ptr, data.length);
        } finally {
            new Uint8Array(memory.buffer, ptr, data.length).fill(0);
            wasm.nearcord_free(ptr, data.length);
        }
    }

    function readResult(code: number): Uint8Array {
        if (code < 0) throw new NearcordProtoError(code);
        const ptr = wasm.nearcord_result_ptr();
        const len = wasm.nearcord_result_len();
        try {
            return new Uint8Array(memory.buffer, ptr, len).slice();
        } finally {
            wasm.nearcord_clear_result();
        }
    }

    return { keyOperation, withBuf, readResult };
}

export async function instantiateProto(wasmBytes: BufferSource): Promise<NearcordProto> {
    let memory!: WebAssembly.Memory;

    const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: {
            nearcord_random_bytes(ptr: number, len: number): number {
                try {
                    let offset = 0;
                    while (offset < len) {
                        const chunk = Math.min(len - offset, 65_536);
                        globalThis.crypto.getRandomValues(new Uint8Array(memory.buffer, ptr + offset, chunk));
                        offset += chunk;
                    }
                    return 0;
                } catch {
                    return -1;
                }
            },
        },
    });

    const wasm = instance.exports as unknown as WasmExports;
    ({ memory } = wasm);

    const { keyOperation, withBuf, readResult } = memoryAccess(wasm);

    return {
        generateIdentity() {
            const raw = readResult(keyOperation(() => wasm.nearcord_generate_signing_identity()));
            try {
                if (raw.length !== 96) throw new NearcordProtoError(-7, 'Invalid signing identity');
                return { secretKey: raw.slice(0, 64), publicKey: raw.slice(64) };
            } finally {
                raw.fill(0);
            }
        },
        identityPin(secretKey) {
            return withBuf(secretKey, (p, l) => readResult(keyOperation(() => wasm.nearcord_identity_pin(p, l))));
        },
        peerIdentityPin(handle) {
            return readResult(wasm.nearcord_peer_identity_pin(handle));
        },
        publicKeyFromSecret(secretKey) {
            return withBuf(secretKey, (p, l) =>
                readResult(keyOperation(() => wasm.nearcord_public_key_from_secret(p, l))),
            );
        },
        bridgeIdFromPublicKey(publicKey) {
            return utf8Decoder.decode(withBuf(publicKey, (p, l) => readResult(wasm.nearcord_bridge_id(p, l))));
        },
        deviceMauHash(appId, deviceKey) {
            const appBytes = utf8Encoder.encode(appId);
            return utf8Decoder.decode(
                withBuf(appBytes, (ap, al) =>
                    withBuf(deviceKey, (kp, kl) => readResult(wasm.nearcord_device_mau_hash(ap, al, kp, kl))),
                ),
            );
        },
        signBridgeAuth(bridgeId, timestampSec, secretKey) {
            const bidBytes = utf8Encoder.encode(bridgeId);
            return utf8Decoder.decode(
                withBuf(bidBytes, (bp, bl) =>
                    withBuf(secretKey, (sp, sl) =>
                        readResult(
                            keyOperation(() => wasm.nearcord_sign_bridge_auth(bp, bl, BigInt(timestampSec), sp, sl)),
                        ),
                    ),
                ),
            );
        },
        clientInit(deviceSecret) {
            const raw = withBuf(deviceSecret, (p, l) =>
                readResult(keyOperation(() => wasm.nearcord_client_init(p, l))),
            );
            const handle = new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, false);
            return { handle, clientHello: raw.slice(8) };
        },
        clientFinish(handle, serverHello, expectedBridgePub) {
            return withBuf(serverHello, (sp, sl) =>
                withBuf(expectedBridgePub, (pp, pl) =>
                    readResult(keyOperation(() => wasm.nearcord_client_finish(handle, sp, sl, pp, pl))),
                ),
            );
        },
        serverAccept(clientHello, bridgeSecret) {
            const raw = withBuf(clientHello, (cp, cl) =>
                withBuf(bridgeSecret, (sp, sl) =>
                    readResult(keyOperation(() => wasm.nearcord_server_accept(cp, cl, sp, sl))),
                ),
            );
            const handle = new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, false);
            return {
                handle,
                peerDevicePublicKey: raw.slice(8, 40),
                serverHello: raw.slice(40),
            };
        },
        serverFinalize(handle, clientFinish) {
            return withBuf(clientFinish, (cp, cl) =>
                readResult(keyOperation(() => wasm.nearcord_server_finalize(handle, cp, cl))),
            );
        },
        sealPayload(handle, flags, seq, plaintext) {
            const checkedFlags = assertUintRange('flags', flags, 0xff, -3);
            const checkedSeq = assertU64('seq', seq);
            return withBuf(plaintext, (p, l) =>
                readResult(wasm.nearcord_seal_payload(handle, checkedFlags, checkedSeq, p, l)),
            );
        },
        openPayload(handle, flags, seq, payload) {
            const checkedFlags = assertUintRange('flags', flags, 0xff, -3);
            const checkedSeq = assertU64('seq', seq);
            return withBuf(payload, (p, l) => {
                const rc = wasm.nearcord_open_payload(handle, checkedFlags, checkedSeq, p, l);
                if (rc === 1) return null;
                return readResult(rc);
            });
        },
        sessionSas(handle) {
            return utf8Decoder.decode(readResult(wasm.nearcord_session_sas(handle)));
        },
        sessionTranscript(handle) {
            return readResult(wasm.nearcord_session_transcript(handle));
        },
        matchesGrantDigest(token, digest) {
            const bytes = utf8Encoder.encode(token);
            try {
                return withBuf(bytes, (p, l) =>
                    withBuf(digest, (d, n) => wasm.nearcord_matches_grant(p, l, d, n) === 1),
                );
            } finally {
                bytes.fill(0);
            }
        },
        pairCodeHash(code) {
            const codeBytes = utf8Encoder.encode(code);
            return utf8Decoder.decode(withBuf(codeBytes, (p, l) => readResult(wasm.nearcord_pair_code_hash(p, l))));
        },
        closeSession(handle) {
            keyOperation(() => wasm.nearcord_close_session(handle));
        },
        encodeClientFrame(flags, seq, payload) {
            const checkedFlags = assertUintRange('flags', flags, 0xff, -3);
            const checkedSeq = assertU64('seq', seq);
            return withBuf(payload, (p, l) =>
                readResult(wasm.nearcord_encode_client_frame(checkedFlags, checkedSeq, p, l)),
            );
        },
        decodeClientFrame(raw) {
            const out = withBuf(raw, (p, l) => readResult(wasm.nearcord_decode_client_frame(p, l)));
            const view = new DataView(out.buffer, out.byteOffset, 9);
            return { flags: view.getUint8(0), seq: view.getBigUint64(1, false), payload: out.slice(9) };
        },
        encodeBridgeFrame(flags, sessionBytes, seq, payload) {
            const checkedFlags = assertUintRange('flags', flags, 0xff, -3);
            const checkedSeq = assertU64('seq', seq);
            return withBuf(sessionBytes, (sp, sl) =>
                withBuf(payload, (pp, pl) =>
                    readResult(wasm.nearcord_encode_bridge_frame(checkedFlags, sp, sl, checkedSeq, pp, pl)),
                ),
            );
        },
        decodeBridgeFrame(raw) {
            const out = withBuf(raw, (p, l) => readResult(wasm.nearcord_decode_bridge_frame(p, l)));
            const view = new DataView(out.buffer, out.byteOffset, 25);
            return {
                flags: view.getUint8(0),
                sessionBytes: out.slice(1, 17),
                seq: view.getBigUint64(17, false),
                payload: out.slice(25),
            };
        },
        encodeMuxFrame(msgType, requestId, meta, body) {
            const checkedMsgType = assertUintRange('msgType', msgType, 0xff, -4);
            const checkedRequestId = assertUintRange('requestId', requestId, 0xffff_ffff, -4);
            const checkedMeta = assertUintRange('meta', meta, 0xffff, -4);
            return withBuf(body, (p, l) =>
                readResult(wasm.nearcord_encode_mux_frame(checkedMsgType, checkedRequestId, checkedMeta, p, l)),
            );
        },
        decodeMuxFrame(raw) {
            const out = withBuf(raw, (p, l) => readResult(wasm.nearcord_decode_mux_frame(p, l)));
            const view = new DataView(out.buffer, out.byteOffset, 7);
            return {
                msgType: view.getUint8(0),
                requestId: view.getUint32(1, false),
                meta: view.getUint16(5, false),
                body: out.slice(7),
            };
        },
    };
}

let cachedDefaultProto: Promise<NearcordProto> | undefined;

export async function loadNearcordProto(source?: WasmSource): Promise<NearcordProto> {
    if (source === undefined) {
        if (!cachedDefaultProto) {
            cachedDefaultProto = loadWasmBytes().then(instantiateProto);
            cachedDefaultProto.catch(() => {
                cachedDefaultProto = undefined;
            });
        }
        return cachedDefaultProto;
    }
    const bytes = await loadWasmBytes(source);
    return instantiateProto(bytes);
}

interface HandleToken {
    readonly proto: NearcordProto;
    handle: bigint | undefined;
}

const sessionRegistry =
    typeof FinalizationRegistry !== 'undefined'
        ? new FinalizationRegistry<HandleToken>((token) => {
              if (token.handle !== undefined) {
                  try {
                      token.proto.closeSession(token.handle);
                  } catch {
                      // Best-effort GC cleanup.
                  }
                  token.handle = undefined;
              }
          })
        : undefined;

/**
 * Managed wrapper over a single WASM PQ client session handle with guaranteed cleanup.
 */
export class PqClientSession {
    readonly #token: HandleToken;
    readonly #clientHello: Uint8Array;
    #established = false;
    #sasCode: string | undefined;
    #transcriptHash: Uint8Array | undefined;

    constructor(proto: NearcordProto, deviceSecret: Uint8Array) {
        const { handle, clientHello } = proto.clientInit(deviceSecret);
        this.#token = { proto, handle };
        this.#clientHello = clientHello;
        sessionRegistry?.register(this, this.#token, this);
    }

    get clientHello(): Uint8Array {
        return this.#clientHello;
    }

    get established(): boolean {
        return this.#established && this.#token.handle !== undefined;
    }

    get closed(): boolean {
        return this.#token.handle === undefined;
    }

    get sasCode(): string {
        if (!this.#established || this.#sasCode === undefined) {
            throw new HandshakeFailedError('PQ session handshake has not completed.');
        }
        return this.#sasCode;
    }

    get transcriptHash(): Uint8Array {
        if (!this.#established || this.#transcriptHash === undefined) {
            throw new HandshakeFailedError('PQ session handshake has not completed.');
        }
        return this.#transcriptHash.slice();
    }

    /** Opaque numeric handle identity used to bind SAS display strictly to the same PQ session. */
    get sessionHandleId(): bigint {
        if (this.#token.handle === undefined) {
            throw new HandshakeFailedError('PQ session is closed.');
        }
        return this.#token.handle;
    }

    finish(serverHello: Uint8Array, expectedBridgePub: Uint8Array): Uint8Array {
        const { handle } = this.#token;
        if (handle === undefined || this.#established) {
            throw new HandshakeFailedError('Invalid PQ session state for clientFinish.');
        }
        try {
            const clientFinish = this.#token.proto.clientFinish(handle, serverHello, expectedBridgePub);
            this.#sasCode = this.#token.proto.sessionSas(handle);
            this.#transcriptHash = this.#token.proto.sessionTranscript(handle);
            this.#established = true;
            return clientFinish;
        } catch (err) {
            this.close();
            throw new HandshakeFailedError('Bridge identity or PQ handshake verification failed.', err);
        }
    }

    seal(flags: number, seq: bigint | number, plaintext: Uint8Array): Uint8Array {
        const { handle } = this.#token;
        if (handle === undefined || !this.#established) {
            throw new HandshakeFailedError('Cannot seal frame before PQ handshake completes.');
        }
        return this.#token.proto.sealPayload(handle, flags, seq, plaintext);
    }

    open(flags: number, seq: bigint | number, payload: Uint8Array): Uint8Array | null {
        const { handle } = this.#token;
        if (handle === undefined || !this.#established) {
            throw new HandshakeFailedError('Cannot open frame before PQ handshake completes.');
        }
        return this.#token.proto.openPayload(handle, flags, seq, payload);
    }

    close(): void {
        const { handle } = this.#token;
        if (handle === undefined) return;
        this.#token.handle = undefined;
        this.#established = false;
        sessionRegistry?.unregister(this);
        try {
            this.#token.proto.closeSession(handle);
        } catch {
            // Idempotent close.
        }
    }
}
