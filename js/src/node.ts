import { createHash, randomUUID, type X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { get as httpsGet } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { connect as tlsConnect, checkServerIdentity } from 'node:tls';
import { isValidLanEndpoint, isValidToken43 } from './encoding.ts';
import type { LanAdapter, LanCandidate, LanSearch } from './lan.ts';
import type { WebSocketLike } from './relay-transport.ts';
import type { NearcordStorage } from './storage.ts';

const pending = new Map<string, Promise<void>>();

function absent(error: unknown): boolean {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function params(slot: string, iv: Uint8Array<ArrayBuffer>): AesGcmParams {
    return {
        name: 'AES-GCM',
        iv,
        tagLength: 128,
        additionalData: new TextEncoder().encode(`nearcord-node-vault-v1\0${slot}`),
    };
}

/**
 * POSIX storage for one writer process. Use a private, persistent directory and
 * the same application-managed non-extractable AES key after each restart.
 * Never use a shared path/key for different tenants.
 */
export class NodeFileStorage implements NearcordStorage {
    readonly #directory: string;
    readonly #key: CryptoKey;

    constructor(directory: string, key: CryptoKey) {
        if (!directory || !process.getuid || !constants.O_NOFOLLOW)
            throw new Error('NodeFileStorage requires a private POSIX directory.');
        if (
            key?.extractable !== false ||
            key.type !== 'secret' ||
            key.algorithm.name !== 'AES-GCM' ||
            (key.algorithm as AesKeyAlgorithm).length !== 256 ||
            !key.usages.includes('decrypt') ||
            !key.usages.includes('encrypt')
        ) {
            throw new TypeError('Expected a non-extractable AES-256-GCM key for encryption and decryption.');
        }
        this.#directory = resolve(directory);
        this.#key = key;
    }

    #path(slot: string): string {
        return join(this.#directory, `${createHash('sha256').update(slot).digest('hex')}.vault`);
    }

    async #prepare(): Promise<void> {
        await mkdir(this.#directory, { recursive: true, mode: 0o700 });
        const info = await lstat(this.#directory);
        if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) {
            throw new Error('Invalid vault directory owner or permissions, expected 0700.');
        }
    }

    async #syncDirectory(): Promise<void> {
        const dir = await open(this.#directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
        try {
            await dir.sync();
        } finally {
            await dir.close();
        }
    }

    withLock<T>(slot: string, operation: () => Promise<T>): Promise<T> {
        const path = this.#path(slot);
        const result = (pending.get(path) ?? Promise.resolve()).then(operation);
        const done = () => {
            if (pending.get(path) === tail) pending.delete(path);
        };
        const tail = result.then(done, done);
        pending.set(path, tail);
        return result;
    }

    async getItem(slot: string): Promise<string | null> {
        await this.#prepare();
        const file = await open(
            this.#path(slot),
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        ).catch((error: unknown) => {
            if (absent(error)) return null;
            throw error;
        });
        if (!file) return null;
        try {
            const info = await file.stat();
            if (
                !info.isFile() ||
                info.nlink !== 1 ||
                info.uid !== process.getuid?.() ||
                (info.mode & 0o777) !== 0o600
            ) {
                throw new Error('Invalid vault file owner or permissions, expected 0600.');
            }
            const bytes = new Uint8Array(await file.readFile());
            if (bytes.length < 28) throw new Error('Truncated Nearcord vault file.');
            const data = await crypto.subtle.decrypt(
                params(slot, bytes.subarray(0, 12)),
                this.#key,
                bytes.subarray(12),
            );
            const clear = new Uint8Array(data);
            try {
                return new TextDecoder('utf-8', { fatal: true }).decode(clear);
            } finally {
                clear.fill(0);
            }
        } finally {
            await file.close();
        }
    }

    async setItem(slot: string, value: string): Promise<void> {
        await this.#prepare();
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const clear = new TextEncoder().encode(value);
        let ciphertext: ArrayBuffer;
        try {
            ciphertext = await crypto.subtle.encrypt(params(slot, iv), this.#key, clear);
        } finally {
            clear.fill(0);
        }
        const destination = this.#path(slot);
        const temporary = `${destination}.${randomUUID()}.tmp`;
        const file = await open(temporary, 'wx', 0o600);
        try {
            try {
                await file.writeFile(Buffer.concat([iv, new Uint8Array(ciphertext)]));
                await file.sync();
            } finally {
                await file.close();
            }
            await rename(temporary, destination);
        } catch (error) {
            await unlink(temporary).catch(() => {});
            throw error;
        }
        await this.#syncDirectory();
    }

    async removeItem(slot: string): Promise<void> {
        await this.#prepare();
        try {
            await unlink(this.#path(slot));
        } catch (error) {
            if (absent(error)) return;
            throw error;
        }
        await this.#syncDirectory();
    }
}

interface DiscoverySocket {
    on(event: 'response', callback: (packet: unknown, source: { address: string }) => void): unknown;
    on(event: 'error', callback: () => void): unknown;
    query(name: string, type: 'PTR'): unknown;
    destroy(): unknown;
}

export interface NodeLanOptions {
    /** Supply a WebSocket implementation accepting Node TLS options, e.g. ws. */
    readonly webSocket: (
        url: string,
        options: {
            headers: Readonly<Record<string, string>>;
            ca: string;
            checkServerIdentity: typeof checkServerIdentity;
            rejectUnauthorized: true;
            agent: false;
            perMessageDeflate: false;
            followRedirects: false;
            handshakeTimeout: number;
            maxPayload: number;
        },
    ) => WebSocketLike;
    /** Creates a dedicated multicast-dns browser per bounded lookup. */
    readonly multicastDns?: () => DiscoverySocket;
    /** Only for a development Bridge bound to 127.0.0.1. */
    readonly allowLoopback?: boolean;
}

interface LocalEndpoint {
    endpoint: string;
    bridgeId: string;
}
interface DnsEntry {
    name: string;
    ttl?: number;
    type: string;
    data: unknown;
}
const service = '_nearcord._tcp.local';

function sameNetwork(host: string, allowLoopback: boolean): boolean {
    if (host === '127.0.0.1' || host === '::1') return allowLoopback;
    const family = isIP(host) === 4 ? 'ipv4' : 'ipv6';
    const local = new BlockList();
    for (const entry of Object.values(networkInterfaces()).flat()) {
        if (!entry || entry.internal || !entry.cidr || entry.family.toLowerCase() !== family) continue;
        const prefix = Number(entry.cidr.split('/')[1]);
        if (prefix > 0) local.addSubnet(entry.address, prefix, family);
    }
    return local.check(host, family);
}

// Bridge sends a complete DNS-SD answer. Discard split, conflicting or
// redirected records instead of mixing hints from multiple responders.
function readService(raw: unknown, source: string): LocalEndpoint | undefined {
    const packet = raw as { answers?: unknown };
    if (!Array.isArray(packet?.answers) || packet.answers.length > 32) return;
    const records = (packet.answers as DnsEntry[]).filter((r) => r && typeof r.name === 'string' && r.ttl !== 0);
    const find = (type: string, name: string) => {
        const matches = records.filter((r) => r.type === type && r.name.toLowerCase() === name);
        return matches.length === 1 ? matches[0]?.data : undefined;
    };
    const ptr = find('PTR', service);
    if (typeof ptr !== 'string' || !ptr.toLowerCase().endsWith(`.${service}`)) return;
    const srv = find('SRV', ptr.toLowerCase()) as { port: unknown; target: unknown } | undefined;
    const txt = find('TXT', ptr.toLowerCase());
    if (!srv || !Number.isInteger(srv.port) || typeof srv.target !== 'string' || !Array.isArray(txt) || txt.length > 8)
        return;
    const ip = find('A', srv.target.toLowerCase());
    if (typeof ip !== 'string' || ip !== source) return;
    const endpoint = `${ip}:${srv.port}`;
    const fields = txt.filter((v) => v instanceof Uint8Array).map((v) => Buffer.from(v).toString('utf8'));
    const ids = fields.filter((v) => v.startsWith('bid='));
    const bridgeId = ids[0]?.slice(4);
    if (ids.length === 1 && fields.includes('v=3') && isValidToken43(bridgeId) && isValidLanEndpoint(endpoint))
        return { endpoint, bridgeId };
}

function discover(make: () => DiscoverySocket, search: LanSearch): Promise<LocalEndpoint[]> {
    return new Promise((resolve) => {
        const found = new Map<string, LocalEndpoint>();
        let dns: DiscoverySocket | undefined;
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            search.signal.removeEventListener('abort', finish);
            resolve([...found.values()]);
            try {
                dns?.destroy();
            } catch {
                /* Already closed */
            }
        };
        const timer = setTimeout(finish, Math.min(search.timeoutMs, 3000));
        if (search.signal.aborted) {
            finish();
            return;
        }
        search.signal.addEventListener('abort', finish, { once: true });
        try {
            dns = make();
            dns.on('error', finish);
            dns.on('response', (packet, source) => {
                if (done || !source) return;
                const route = readService(packet, source.address);
                if (
                    !route ||
                    route.endpoint === search.endpoint ||
                    (search.bridgeId && search.bridgeId !== route.bridgeId)
                )
                    return;
                found.set(route.endpoint, route);
                if (found.size >= 4 || search.bridgeId) finish();
            });
            dns.query(service, 'PTR');
        } catch {
            finish();
        }
    });
}

// A separate TLS observation sends no HTTP bytes, headers, tickets or application
// data. The descriptor and WebSocket both use strict verification of this leaf.
function observeLeaf(host: string, port: number, signal: AbortSignal): Promise<X509Certificate> {
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const socket = tlsConnect({ host, port, rejectUnauthorized: false, minVersion: 'TLSv1.2' });
        const onAbort = () => socket.destroy();
        signal.addEventListener('abort', onAbort, { once: true });
        socket.once('close', () => signal.removeEventListener('abort', onAbort));
        socket.once('error', reject);
        socket.once('close', () => reject(new Error('Closed during LAN certificate discovery.')));
        socket.once('secureConnect', () => {
            try {
                const cert = socket.getPeerX509Certificate();
                if (
                    !cert ||
                    cert.issuer !== cert.subject ||
                    !cert.verify(cert.publicKey) ||
                    !cert.checkIP(host) ||
                    !(Date.parse(cert.validFrom) <= Date.now() && Date.parse(cert.validTo) > Date.now())
                )
                    throw new Error('Invalid Bridge leaf.');
                resolve(cert);
            } catch (error) {
                reject(error);
            } finally {
                socket.destroy();
            }
        });
    });
}

function pinned(cert: X509Certificate, host: string) {
    const verify: typeof checkServerIdentity = (_name, leaf) => {
        if (!leaf.raw.equals(cert.raw)) return new Error('Bridge certificate changed.');
        return checkServerIdentity(host, leaf);
    };
    return { agent: false, ca: cert.toString(), rejectUnauthorized: true, checkServerIdentity: verify } as const;
}

function publicIdentity(
    endpoint: string,
    options: ReturnType<typeof pinned>,
    signal: AbortSignal,
): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
        const request = httpsGet(
            `https://${endpoint}/v2/identity`,
            { ...options, signal, maxHeaderSize: 8192 },
            (response) => {
                if (response.statusCode !== 200) {
                    response.destroy();
                    reject(new Error('Missing LAN identity.'));
                    return;
                }
                const chunks: Buffer[] = [];
                let size = 0;
                response.on('error', reject);
                response.on('data', (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > 4096) response.destroy(new Error('LAN identity is too large.'));
                    else chunks.push(chunk);
                });
                response.on('end', () => {
                    try {
                        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                    } catch (error) {
                        reject(error);
                    }
                });
            },
        );
        request.on('error', reject);
    });
}

export class NodeLanAdapter implements LanAdapter {
    readonly #options: NodeLanOptions;
    constructor(options: NodeLanOptions) {
        this.#options = options;
    }
    async #probe(route: LocalEndpoint, signal: AbortSignal): Promise<LanCandidate | undefined> {
        const { endpoint, bridgeId } = route;
        if (!isValidLanEndpoint(endpoint) || !isValidToken43(bridgeId)) return;
        const url = new URL(`https://${endpoint}`);
        const host = url.hostname.replace(/^\[|\]$/g, '');
        if (!sameNetwork(host, this.#options.allowLoopback === true)) return;
        const limit = AbortSignal.any([signal, AbortSignal.timeout(1000)]);
        const cert = await observeLeaf(host, Number(url.port || 443), limit);
        const tls = pinned(cert, host);
        const descriptor = await publicIdentity(endpoint, tls, limit);
        const { bridgePublicKey } = descriptor;
        if (
            descriptor.bridgeId !== bridgeId ||
            !isValidToken43(bridgePublicKey) ||
            descriptor.pin !== createHash('sha256').update(cert.raw).digest('hex')
        )
            return;
        return {
            endpoint,
            bridgeId,
            bridgePublicKey,
            open: (headers) => {
                if (!sameNetwork(host, this.#options.allowLoopback === true)) throw new Error('LAN interface changed.');
                return this.#options.webSocket(`wss://${endpoint}/v2/client`, {
                    ...tls,
                    headers,
                    perMessageDeflate: false,
                    followRedirects: false,
                    handshakeTimeout: 1500,
                    maxPayload: 262128,
                });
            },
        };
    }
    async *candidates(search: LanSearch): AsyncIterable<LanCandidate> {
        if (search.signal.aborted) return;
        if (search.endpoint && search.bridgeId) {
            const route = await this.#probe(
                { endpoint: search.endpoint, bridgeId: search.bridgeId },
                search.signal,
            ).catch(() => undefined);
            if (route && !search.signal.aborted) yield route;
        }
        if (!this.#options.multicastDns || search.signal.aborted) return;
        const endpoints = await discover(this.#options.multicastDns, search);
        for (const endpoint of endpoints) {
            if (search.signal.aborted) return;
            const candidate = await this.#probe(endpoint, search.signal).catch(() => undefined);
            if (candidate && !search.signal.aborted) yield candidate;
        }
    }
}
