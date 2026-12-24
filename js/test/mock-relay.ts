import type { Duplex } from 'node:stream';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { encodeBase64Url, utf8Decoder, utf8Encoder } from '../src/encoding.ts';
import {
    FLAG_ACK,
    FLAG_DATA,
    FLAG_END_OF_BODY,
    FLAG_HANDSHAKE,
    FLAG_WANT_STREAM,
    MAX_MUX_BODY_BYTES,
    MSG_REQ_BODY,
    MSG_REQ_CANCEL,
    MSG_REQ_HEAD,
    MSG_RESP_BODY,
    MSG_RESP_HEAD,
    MSG_ROUTE_HINT,
    MSG_STREAM_DELTA,
    MSG_STREAM_END,
    MSG_STREAM_START,
    type IdentityKeyPair,
    type NearcordProto,
} from '../src/proto.ts';
import type { CodexTurnEvent } from '../src/types.ts';

const STREAM_DELTA_TEXT = 0;
const STREAM_EVENT_SINGLE = 1;
const STREAM_EVENT_PART = 2;
const STREAM_EVENT_END = 3;

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface WsFrame {
    opcode: number;
    payload: Buffer;
}

function encodeServerWsFrame(opcode: number, payload: Uint8Array): Buffer {
    const len = payload.length;
    let header: Buffer;
    if (len < 126) {
        header = Buffer.allocUnsafe(2);
        header[0] = 0x80 | opcode;
        header[1] = len;
    } else if (len < 65_536) {
        header = Buffer.allocUnsafe(4);
        header[0] = 0x80 | opcode;
        header[1] = 126;
        header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.allocUnsafe(10);
        header[0] = 0x80 | opcode;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)]);
}

function encodeServerClose(code: number, reason = ''): Buffer {
    const r = Buffer.from(reason, 'utf8');
    const payload = Buffer.allocUnsafe(2 + r.length);
    payload.writeUInt16BE(code, 0);
    r.copy(payload, 2);
    return encodeServerWsFrame(0x8, payload);
}

class WsDecoder {
    #buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    push(chunk: Buffer): WsFrame[] {
        this.#buf = this.#buf.length === 0 ? chunk : Buffer.concat([this.#buf, chunk]);
        const frames: WsFrame[] = [];
        while (this.#buf.length >= 2) {
            const b0 = this.#buf[0]!;
            const b1 = this.#buf[1]!;
            const opcode = b0 & 0x0f;
            const masked = (b1 & 0x80) !== 0;
            let len = b1 & 0x7f;
            let offset = 2;
            if (len === 126) {
                if (this.#buf.length < 4) break;
                len = this.#buf.readUInt16BE(2);
                offset = 4;
            } else if (len === 127) {
                if (this.#buf.length < 10) break;
                len = Number(this.#buf.readBigUInt64BE(2));
                offset = 10;
            }
            const maskLen = masked ? 4 : 0;
            if (this.#buf.length < offset + maskLen + len) break;
            const payload = Buffer.allocUnsafe(len);
            if (masked) {
                const mask = this.#buf.subarray(offset, offset + 4);
                const raw = this.#buf.subarray(offset + 4, offset + 4 + len);
                for (let i = 0; i < len; i++) {
                    payload[i] = raw[i]! ^ mask[i & 3]!;
                }
            } else {
                this.#buf.copy(payload, 0, offset, offset + len);
            }
            this.#buf = this.#buf.subarray(offset + maskLen + len);
            frames.push({ opcode, payload });
        }
        return frames;
    }
}

export interface MockRpcContext {
    readonly path: string;
    readonly headers: Record<string, string>;
    readonly body: Record<string, unknown>;
    readonly stream: boolean;
    readonly requestId: number;
    readonly sasCode: string;
    readonly signal: AbortSignal;
    sendDelta(text: string): void;
    sendTurnEvent(event: CodexTurnEvent): void;
    revokeGrant(bearer: string): void;
    sendRouteHint(hint: { lastLanEndpoint?: string; relayUrl?: string }): void;
    sendDuplicateLastFrame(): void;
}

export interface MockRpcResponse {
    readonly status?: number;
    readonly body?: Record<string, unknown>;
    readonly streamReply?: string;
}

export interface MockClientAuthInfo {
    readonly mode: 'headers' | 'first-frame';
    readonly app: string;
    readonly target: string;
    readonly device: string;
    readonly bearer: string | null;
    readonly resumed: boolean;
}

export interface MockRelayHooks {
    readonly allowedOrigins?: readonly string[];
    readonly forcedCloseOnConnect?: { wsCode: number; code: string; message?: string };
    readonly failResumeWith4410?: boolean;
    readonly spoofBridgeIdentity?: IdentityKeyPair;
    readonly holdAcks?: boolean;
    readonly pairCode?: { code: string; ticket: string; relayUrlOverride?: string };
    readonly onClientAuth?: (info: MockClientAuthInfo) => void;
    readonly onRedeemAuthHeader?: (authorization: string | undefined) => void;
    readonly onCorsPreflight?: (origin: string | undefined) => void;
    readonly onCancelled?: (requestId: number) => void;
    readonly rejectAtHead?: (path: string) => { status: number; body: Record<string, unknown> } | undefined;
    readonly handleRpc?: (ctx: MockRpcContext) => Promise<MockRpcResponse> | MockRpcResponse;
}

interface ActiveMockRequest {
    path: string;
    headers: Record<string, string>;
    stream: boolean;
    chunks: Uint8Array[];
    abort: AbortController;
}

interface StoredServerSession {
    readonly sessionId: string;
    readonly resumeToken: string;
    handle: bigint | null;
    sasCode: string;
    lastClientSeq: bigint;
    bridgeSeq: bigint;
    lastSentWire: Uint8Array | null;
    socket: Duplex | null;
    heldAckSeq: bigint;
    heldUnackedBytes: number;
    readonly activeReqs: Map<number, ActiveMockRequest>;
}

export class MockRelayServer {
    readonly proto: NearcordProto;
    readonly bridgeIdentity: IdentityKeyPair;
    readonly bridgeId: string;
    readonly bridgePublicKey: string;
    readonly server: Server;
    hooks: MockRelayHooks;
    port = 0;

    readonly #sessions = new Map<string, StoredServerSession>();
    readonly #sockets = new Set<Duplex>();
    totalUpgrades = 0;
    completedHandshakes = 0;
    get identityPin(): string {
        return encodeBase64Url(this.proto.identityPin(this.bridgeIdentity.secretKey));
    }
    maxObservedUnackedDataFrames = 0;
    maxObservedUnackedBytes = 0;
    currentHeldUnackedBytes = 0;

    constructor(proto: NearcordProto, hooks: MockRelayHooks = {}) {
        this.proto = proto;
        this.bridgeIdentity = proto.generateIdentity();
        this.bridgePublicKey = encodeBase64Url(this.bridgeIdentity.publicKey);
        this.bridgeId = proto.bridgeIdFromPublicKey(this.bridgeIdentity.publicKey);
        this.hooks = hooks;
        this.server = createServer((req, res) => this.#handleHttp(req, res));
        this.server.on('upgrade', (req, socket, head) => this.#handleUpgrade(req, socket, head));
    }

    get wsUrl(): string {
        return `ws://127.0.0.1:${this.port}/v2/client`;
    }

    get httpOrigin(): string {
        return `http://127.0.0.1:${this.port}`;
    }

    get activeSocketCount(): number {
        return this.#sockets.size;
    }

    async start(): Promise<void> {
        await new Promise<void>((resolve) => {
            this.server.listen(0, '127.0.0.1', () => {
                const addr = this.server.address();
                if (addr && typeof addr === 'object') this.port = addr.port;
                resolve();
            });
        });
    }

    async stop(): Promise<void> {
        for (const s of this.#sessions.values()) {
            for (const req of s.activeReqs.values()) {
                req.abort.abort();
            }
            s.activeReqs.clear();
            if (s.handle !== null) {
                this.proto.closeSession(s.handle);
                s.handle = null;
            }
        }
        this.#sessions.clear();
        for (const sock of this.#sockets) {
            sock.destroy();
        }
        this.#sockets.clear();
        await new Promise<void>((resolve) => this.server.close(() => resolve()));
    }

    releaseHeldAcks(): void {
        for (const sess of this.#sessions.values()) {
            if (sess.heldAckSeq > 0n && sess.socket && !sess.socket.destroyed) {
                const ack = this.proto.encodeClientFrame(FLAG_ACK, sess.heldAckSeq, new Uint8Array(0));
                sess.socket.write(encodeServerWsFrame(0x2, ack));
                sess.heldAckSeq = 0n;
                sess.heldUnackedBytes = 0;
            }
        }
        this.currentHeldUnackedBytes = 0;
    }

    sendControlToAll(msg: object): void {
        const payload = utf8Encoder.encode(JSON.stringify(msg));
        for (const sock of Array.from(this.#sockets)) {
            if (!sock.destroyed) {
                sock.write(encodeServerWsFrame(0x1, payload));
            }
        }
    }

    dropActiveSockets(): void {
        for (const sock of Array.from(this.#sockets)) {
            sock.destroy();
        }
    }

    sendKickToAll(wsCode: number, code: string): void {
        for (const sock of Array.from(this.#sockets)) {
            if (!sock.destroyed) {
                sock.write(encodeServerWsFrame(0x1, utf8Encoder.encode(JSON.stringify({ type: 'error', code }))));
                sock.write(encodeServerClose(wsCode, code));
                sock.end();
            }
        }
    }

    #corsHeaders(origin: string | undefined): Record<string, string> {
        if (!origin) return {};
        const allowed = this.hooks.allowedOrigins;
        if (allowed && allowed.length > 0 && !allowed.includes(origin)) return {};
        return {
            'Access-Control-Allow-Origin': origin,
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Nearcord-App, X-Nearcord-Bundle',
            Vary: 'Origin',
        };
    }

    #handleHttp(req: IncomingMessage, res: ServerResponse): void {
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
        const cors = this.#corsHeaders(origin);

        const url = new URL(req.url ?? '/', 'http://localhost');
        if (req.method === 'OPTIONS' && url.pathname === '/v2/pair-codes/redeem') {
            if (!url.searchParams.has('appId') || !cors['Access-Control-Allow-Origin']) {
                res.writeHead(403);
                res.end();
                return;
            }
            this.hooks.onCorsPreflight?.(origin);
            res.writeHead(204, cors);
            res.end();
            return;
        }

        if (req.method === 'POST' && url.pathname === '/v2/pair-codes/redeem') {
            if (url.searchParams.get('appId') !== req.headers['x-nearcord-app']) {
                res.writeHead(400, { 'Content-Type': 'application/json', ...cors });
                res.end(JSON.stringify({ error: 'invalid_request' }));
                return;
            }
            this.hooks.onRedeemAuthHeader?.(
                typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
            );
            if (origin && this.hooks.allowedOrigins && !this.hooks.allowedOrigins.includes(origin)) {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'origin_not_allowed' }));
                return;
            }
            const chunks: Buffer[] = [];
            req.on('data', (c: Buffer) => chunks.push(c));
            req.on('end', () => {
                try {
                    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { codeHash?: string };
                    const expected = this.hooks.pairCode ? this.proto.pairCodeHash(this.hooks.pairCode.code) : null;
                    if (!expected || body.codeHash !== expected) {
                        res.writeHead(404, { 'Content-Type': 'application/json', ...cors });
                        res.end(JSON.stringify({ error: 'pair_code_not_found' }));
                        return;
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
                    res.end(
                        JSON.stringify({
                            bridgeId: this.bridgeId,
                            bridgePublicKey: this.bridgePublicKey,
                            relayUrl: this.hooks.pairCode!.relayUrlOverride ?? this.wsUrl,
                            pairTicket: this.hooks.pairCode!.ticket,
                        }),
                    );
                } catch {
                    res.writeHead(400, { 'Content-Type': 'application/json', ...cors });
                    res.end(JSON.stringify({ error: 'invalid_request' }));
                }
            });
            return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
    }

    #handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
        const key = req.headers['sec-websocket-key'];
        if (req.url !== '/v2/client' || typeof key !== 'string') {
            socket.destroy();
            return;
        }
        this.totalUpgrades++;
        const accept = createHash('sha1')
            .update(key + WS_GUID)
            .digest('base64');
        socket.write(
            'HTTP/1.1 101 Switching Protocols\r\n' +
                'Upgrade: websocket\r\n' +
                'Connection: Upgrade\r\n' +
                `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        this.#sockets.add(socket);
        socket.once('close', () => this.#sockets.delete(socket));

        const decoder = new WsDecoder();
        const hdrApp = typeof req.headers['x-nearcord-app'] === 'string' ? req.headers['x-nearcord-app'] : null;
        const hdrTarget =
            typeof req.headers['x-nearcord-target'] === 'string' ? req.headers['x-nearcord-target'] : null;
        const hdrDevice =
            typeof req.headers['x-nearcord-device'] === 'string' ? req.headers['x-nearcord-device'] : null;
        const hdrSession =
            typeof req.headers['x-nearcord-session'] === 'string' ? req.headers['x-nearcord-session'] : null;
        const hdrResume =
            typeof req.headers['x-nearcord-resume-token'] === 'string' ? req.headers['x-nearcord-resume-token'] : null;
        const hdrAuth = typeof req.headers.authorization === 'string' ? req.headers.authorization : null;
        const hdrBearer = hdrAuth && hdrAuth.startsWith('Bearer ') ? hdrAuth.slice('Bearer '.length) : null;

        let authed = false;
        let sess: StoredServerSession | null = null;
        let unackedInFlight = 0;

        const sendJson = (obj: object) => {
            if (!socket.destroyed) socket.write(encodeServerWsFrame(0x1, utf8Encoder.encode(JSON.stringify(obj))));
        };
        const sendBin = (bytes: Uint8Array) => {
            if (!socket.destroyed) socket.write(encodeServerWsFrame(0x2, bytes));
        };
        const sendErrorAndClose = (wsCode: number, code: string, message?: string) => {
            sendJson({ type: 'error', code, ...(message ? { message } : {}) });
            if (!socket.destroyed) {
                socket.write(encodeServerClose(wsCode, code));
                socket.end();
            }
        };

        const completeAuth = (params: {
            mode: 'headers' | 'first-frame';
            app: string;
            target: string;
            device: string;
            bearer: string | null;
            session: string | null;
            resumeToken: string | null;
        }) => {
            authed = true;
            this.hooks.onClientAuth?.({
                mode: params.mode,
                app: params.app,
                target: params.target,
                device: params.device,
                bearer: params.bearer,
                resumed: params.session !== null,
            });

            if (this.hooks.forcedCloseOnConnect) {
                const fc = this.hooks.forcedCloseOnConnect;
                sendErrorAndClose(fc.wsCode, fc.code, fc.message);
                return;
            }

            if (params.session !== null) {
                const existing = this.#sessions.get(params.session);
                if (this.hooks.failResumeWith4410 || !existing || existing.resumeToken !== params.resumeToken) {
                    sendErrorAndClose(4410, 'session_expired', 'Session expired');
                    return;
                }
                sess = existing;
                sess.socket = socket;
                sendJson({
                    type: 'session_ready',
                    sessionId: sess.sessionId,
                    resumeToken: sess.resumeToken,
                    resumed: true,
                    lastClientSeq: Number(sess.lastClientSeq),
                    lastBridgeSeq: Number(sess.bridgeSeq),
                });
                return;
            }

            const sid = randomUUID();
            const rtok = encodeBase64Url(randomBytes(32));
            sess = {
                sessionId: sid,
                resumeToken: rtok,
                handle: null,
                sasCode: '',
                lastClientSeq: 0n,
                bridgeSeq: 0n,
                lastSentWire: null,
                socket,
                heldAckSeq: 0n,
                heldUnackedBytes: 0,
                activeReqs: new Map(),
            };
            this.#sessions.set(sid, sess);
            sendJson({
                type: 'session_ready',
                sessionId: sid,
                resumeToken: rtok,
                resumed: false,
                lastClientSeq: 0,
                lastBridgeSeq: 0,
            });
        };

        const sendMuxToClient = (
            s: StoredServerSession,
            msgType: number,
            reqId: number,
            meta: number,
            body: Uint8Array,
        ) => {
            if (s.handle === null) return;
            const mux = this.proto.encodeMuxFrame(msgType, reqId, meta, body);
            s.bridgeSeq += 1n;
            const sealed = this.proto.sealPayload(s.handle, FLAG_DATA, s.bridgeSeq, mux);
            const wire = this.proto.encodeClientFrame(FLAG_DATA, s.bridgeSeq, sealed);
            s.lastSentWire = wire;
            if (s.socket && !s.socket.destroyed) {
                s.socket.write(encodeServerWsFrame(0x2, wire));
            }
        };

        const sendChunkedJson = (
            s: StoredServerSession,
            headType: number,
            reqId: number,
            status: number,
            value: object,
        ) => {
            const bytes = utf8Encoder.encode(JSON.stringify(value));
            for (let i = 0; i < bytes.length; i += MAX_MUX_BODY_BYTES) {
                const end = i + MAX_MUX_BODY_BYTES >= bytes.length;
                const chunk = bytes.subarray(i, i + MAX_MUX_BODY_BYTES);
                if (i === 0) {
                    sendMuxToClient(s, headType, reqId, status | (end ? 0x8000 : 0), chunk);
                } else {
                    sendMuxToClient(s, MSG_RESP_BODY, reqId, end ? FLAG_END_OF_BODY : 0, chunk);
                }
            }
        };

        const dispatchCompletedReq = async (s: StoredServerSession, reqId: number, reqInfo: ActiveMockRequest) => {
            try {
                const totalLen = reqInfo.chunks.reduce((acc, c) => acc + c.length, 0);
                const joined = new Uint8Array(totalLen);
                let off = 0;
                for (const c of reqInfo.chunks) {
                    joined.set(c, off);
                    off += c.length;
                }
                const parsedBody =
                    joined.length > 0 ? (JSON.parse(utf8Decoder.decode(joined)) as Record<string, unknown>) : {};

                let streamStarted = false;
                const ensureStreamStarted = () => {
                    if (!streamStarted) {
                        streamStarted = true;
                        sendMuxToClient(s, MSG_STREAM_START, reqId, 200, new Uint8Array(0));
                    }
                };

                const ctx: MockRpcContext = {
                    path: reqInfo.path,
                    headers: reqInfo.headers,
                    body: parsedBody,
                    stream: reqInfo.stream,
                    requestId: reqId,
                    sasCode: s.sasCode,
                    signal: reqInfo.abort.signal,
                    sendDelta: (text: string) => {
                        if (reqInfo.abort.signal.aborted) return;
                        ensureStreamStarted();
                        sendMuxToClient(s, MSG_STREAM_DELTA, reqId, STREAM_DELTA_TEXT, utf8Encoder.encode(text));
                    },
                    sendTurnEvent: (event: CodexTurnEvent) => {
                        if (reqInfo.abort.signal.aborted) return;
                        ensureStreamStarted();
                        const encoded = utf8Encoder.encode(JSON.stringify(event));
                        if (encoded.length <= MAX_MUX_BODY_BYTES) {
                            sendMuxToClient(s, MSG_STREAM_DELTA, reqId, STREAM_EVENT_SINGLE, encoded);
                        } else {
                            for (let i = 0; i < encoded.length; i += MAX_MUX_BODY_BYTES) {
                                const end = i + MAX_MUX_BODY_BYTES >= encoded.length;
                                const chunk = encoded.subarray(i, i + MAX_MUX_BODY_BYTES);
                                sendMuxToClient(
                                    s,
                                    MSG_STREAM_DELTA,
                                    reqId,
                                    end ? STREAM_EVENT_END : STREAM_EVENT_PART,
                                    chunk,
                                );
                            }
                        }
                    },
                    revokeGrant: (bearer) => {
                        sendMuxToClient(s, 0x31, 0, 0, createHash('sha256').update(bearer).digest());
                    },
                    sendRouteHint: (hint) => {
                        sendMuxToClient(s, MSG_ROUTE_HINT, 0, 0, utf8Encoder.encode(JSON.stringify(hint)));
                    },
                    sendDuplicateLastFrame: () => {
                        if (s.lastSentWire) sendBin(s.lastSentWire);
                    },
                };

                const handler = this.hooks.handleRpc;
                const resp: MockRpcResponse = handler ? await handler(ctx) : { status: 200, body: { ok: true } };

                if (reqInfo.abort.signal.aborted) return;

                if (reqInfo.stream && resp.streamReply !== undefined) {
                    if (!streamStarted) {
                        streamStarted = true;
                        sendMuxToClient(s, MSG_STREAM_START, reqId, resp.status ?? 200, new Uint8Array(0));
                    }
                    sendChunkedJson(s, MSG_STREAM_END, reqId, resp.status ?? 200, {
                        type: 'done',
                        reply: resp.streamReply,
                    });
                } else if (reqInfo.stream && resp.status && resp.status >= 400) {
                    if (!streamStarted) {
                        streamStarted = true;
                        sendMuxToClient(s, MSG_STREAM_START, reqId, resp.status, new Uint8Array(0));
                    }
                    sendChunkedJson(s, MSG_STREAM_END, reqId, resp.status, {
                        type: 'error',
                        ...(resp.body ?? { code: 'error' }),
                    });
                } else {
                    sendChunkedJson(s, MSG_RESP_HEAD, reqId, resp.status ?? 200, resp.body ?? { ok: true });
                }
            } finally {
                s.activeReqs.delete(reqId);
            }
        };

        const handleFrame = (frame: WsFrame) => {
            if (frame.opcode === 0x8) {
                socket.end();
                return;
            }
            if (frame.opcode === 0x9) {
                socket.write(encodeServerWsFrame(0xa, frame.payload));
                return;
            }
            if (!authed) {
                if (frame.opcode !== 0x1) {
                    sendErrorAndClose(4400, 'invalid_request', 'Expected client_auth frame');
                    return;
                }
                const msg = JSON.parse(frame.payload.toString('utf8')) as Record<string, unknown>;
                if (
                    msg.type !== 'client_auth' ||
                    typeof msg.app !== 'string' ||
                    typeof msg.target !== 'string' ||
                    typeof msg.device !== 'string'
                ) {
                    sendErrorAndClose(4400, 'invalid_request', 'Malformed client_auth frame');
                    return;
                }
                completeAuth({
                    mode: 'first-frame',
                    app: msg.app,
                    target: msg.target,
                    device: msg.device,
                    bearer: typeof msg.bearer === 'string' ? msg.bearer : null,
                    session: typeof msg.session === 'string' ? msg.session : null,
                    resumeToken: typeof msg.resumeToken === 'string' ? msg.resumeToken : null,
                });
                return;
            }

            if (!sess || frame.opcode !== 0x2) return;
            const decoded = this.proto.decodeClientFrame(new Uint8Array(frame.payload));

            if (decoded.flags === FLAG_HANDSHAKE && decoded.seq === 0n) {
                if (sess.handle === null) {
                    const signingId = this.hooks.spoofBridgeIdentity ?? this.bridgeIdentity;
                    const acc = this.proto.serverAccept(decoded.payload, signingId.secretKey);
                    sess.handle = acc.handle;
                    sendBin(this.proto.encodeClientFrame(FLAG_HANDSHAKE, 0n, acc.serverHello));
                } else {
                    this.proto.serverFinalize(sess.handle, decoded.payload);
                    this.completedHandshakes++;
                    sess.sasCode = this.proto.sessionSas(sess.handle);
                }
                return;
            }

            if (decoded.flags === FLAG_ACK) {
                return;
            }

            if (decoded.flags === FLAG_DATA && sess.handle !== null) {
                const plain = this.proto.openPayload(sess.handle, FLAG_DATA, decoded.seq, decoded.payload);
                if (plain === null) {
                    if (!this.hooks.holdAcks && sess.lastClientSeq > 0n) {
                        sendBin(this.proto.encodeClientFrame(FLAG_ACK, sess.lastClientSeq, new Uint8Array(0)));
                    }
                    return;
                }
                sess.lastClientSeq = decoded.seq;
                unackedInFlight++;
                if (unackedInFlight > this.maxObservedUnackedDataFrames) {
                    this.maxObservedUnackedDataFrames = unackedInFlight;
                }
                if (this.hooks.holdAcks) {
                    sess.heldAckSeq = decoded.seq;
                    sess.heldUnackedBytes += frame.payload.length;
                    this.currentHeldUnackedBytes = sess.heldUnackedBytes;
                    if (sess.heldUnackedBytes > this.maxObservedUnackedBytes) {
                        this.maxObservedUnackedBytes = sess.heldUnackedBytes;
                    }
                } else {
                    const ack = this.proto.encodeClientFrame(FLAG_ACK, decoded.seq, new Uint8Array(0));
                    sendBin(ack);
                    unackedInFlight = 0;
                    sess.heldUnackedBytes = 0;
                    this.currentHeldUnackedBytes = 0;
                }

                const mux = this.proto.decodeMuxFrame(plain);
                if (mux.msgType === MSG_REQ_CANCEL) {
                    const r = sess.activeReqs.get(mux.requestId);
                    r?.abort.abort();
                    sess.activeReqs.delete(mux.requestId);
                    this.hooks.onCancelled?.(mux.requestId);
                    return;
                }
                if (mux.msgType === MSG_REQ_HEAD) {
                    const view = new DataView(mux.body.buffer, mux.body.byteOffset, mux.body.byteLength);
                    const pLen = view.getUint16(0, false);
                    const path = utf8Decoder.decode(mux.body.subarray(2, 2 + pLen));
                    const rejected = this.hooks.rejectAtHead?.(path);
                    if (rejected) {
                        sendChunkedJson(sess, MSG_RESP_HEAD, mux.requestId, rejected.status, rejected.body);
                        return;
                    }
                    const hLen = view.getUint16(2 + pLen, false);
                    const headers = JSON.parse(
                        utf8Decoder.decode(mux.body.subarray(4 + pLen, 4 + pLen + hLen)),
                    ) as Record<string, string>;
                    const first = mux.body.subarray(4 + pLen + hLen);
                    const reqInfo: ActiveMockRequest = {
                        path,
                        headers,
                        stream: (mux.meta & FLAG_WANT_STREAM) !== 0,
                        chunks: first.length > 0 ? [first.slice()] : [],
                        abort: new AbortController(),
                    };
                    sess.activeReqs.set(mux.requestId, reqInfo);
                    if ((mux.meta & FLAG_END_OF_BODY) !== 0) {
                        void dispatchCompletedReq(sess, mux.requestId, reqInfo);
                    }
                    return;
                }
                if (mux.msgType === MSG_REQ_BODY) {
                    const reqInfo = sess.activeReqs.get(mux.requestId);
                    if (!reqInfo) return;
                    if (mux.body.length > 0) reqInfo.chunks.push(mux.body.slice());
                    if ((mux.meta & FLAG_END_OF_BODY) !== 0) {
                        void dispatchCompletedReq(sess, mux.requestId, reqInfo);
                    }
                }
            }
        };

        if (hdrApp && hdrTarget && hdrDevice) {
            completeAuth({
                mode: 'headers',
                app: hdrApp,
                target: hdrTarget,
                device: hdrDevice,
                bearer: hdrBearer,
                session: hdrSession,
                resumeToken: hdrResume,
            });
        }

        const processChunk = (buf: Buffer) => {
            for (const frame of decoder.push(buf)) {
                handleFrame(frame);
            }
        };
        if (head.length > 0) processChunk(head);
        socket.on('data', processChunk);
    }
}
