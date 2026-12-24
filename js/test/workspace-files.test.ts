import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
    LiveNearcordSession,
    errorFromHttp,
    type ListWorkspaceFilesOptions,
    type RelayV2Transport,
    type RequestOptions,
} from '../src/index.ts';

function fixture() {
    const calls: { path: string; body: Record<string, unknown>; options: RequestOptions }[] = [];
    let reply: Record<string, unknown> = {};
    const transport = {
        async requestJson(path: string, body: Record<string, unknown>, options: RequestOptions) {
            calls.push({ path, body, options });
            if (reply.error) throw errorFromHttp(reply.error === 'busy' ? 429 : 413, reply, true);
            return reply;
        },
    };
    const session = new LiveNearcordSession({
        transport: transport as unknown as RelayV2Transport,
        binding: { bridgeId: 'fixture', bridgePublicKey: 'fixture', relayUrl: null, lastLanEndpoint: null },
        grantedAccess: 'workspace',
        canOpenOnComputer: false,
        onDisconnect: async () => {},
    });
    return {
        thread: session.openThread('owned'),
        calls,
        respond(value: Record<string, unknown>) {
            reply = value;
        },
    };
}

const path = 'assets/🪐.bin';
const entry = { path, size: 2, mtimeMs: 1765378001000, mediaType: 'application/octet-stream' };
const binary = Buffer.from([251, 255]);
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const payload = { ...entry, sha256: digest(binary), data: binary.toString('base64url') };
const invalid = { code: 'invalid_response' };

test('workspace APIs address the thread, preserve response budgets and forward cancellation', async () => {
    const { thread, calls, respond } = fixture();
    const { signal } = new AbortController();
    respond({ files: [entry], truncated: true });
    assert.deepEqual(await thread.listWorkspaceFiles(), { files: [entry], truncated: true });
    assert.deepEqual(calls[0], {
        path: '/v1/threads/owned/workspace/list',
        body: {},
        options: { maxResponseBytes: 2 * 1024 ** 2 },
    });
    const options = { prefix: 'assets', limit: 1, includeHidden: true };
    await thread.listWorkspaceFiles(options, signal);
    assert.deepEqual(calls[1], {
        path: calls[0]!.path,
        body: options,
        options: { maxResponseBytes: 2 * 1024 ** 2, signal },
    });
    respond(payload);
    const file = await thread.readWorkspaceFile(path, signal);
    assert.deepEqual(calls[2], {
        path: '/v1/threads/owned/workspace/read',
        body: { path },
        options: { maxResponseBytes: 12 * 1024 ** 2, signal },
    });
    assert.equal(file.sha256, payload.sha256);
    file.bytes.fill(0);
    assert.deepEqual(file.bytes, new Uint8Array(binary));
    assert.deepEqual((await thread.readWorkspaceFileIfChanged(path, '0'.repeat(64)))?.bytes, file.bytes);
    respond({ ...entry, sha256: payload.sha256, notModified: true });
    assert.equal(await thread.readWorkspaceFileIfChanged(path, payload.sha256), null);
    assert.deepEqual(calls.at(-1)!.body, { path, ifNoneMatch: payload.sha256 });
    respond({ error: 'file_too_large' });
    await assert.rejects(thread.readWorkspaceFile(path), { code: 'file_too_large', status: 413 });
    respond({ error: 'busy' });
    await assert.rejects(thread.listWorkspaceFiles(), { code: 'busy', status: 429 });
});

test('workspace reads accept the empty and 8 MiB boundary files with canonical SHA-256', async () => {
    const { thread, respond } = fixture();
    for (const size of [0, 8 * 1024 ** 2]) {
        const bytes = Buffer.alloc(size, 255);
        respond({ ...entry, size, data: bytes.toString('base64url'), sha256: digest(bytes) });
        const file = await thread.readWorkspaceFile(path);
        assert.equal(file.size, size);
        assert.equal(file.bytes.byteLength, size);
        assert.equal(file.sha256, digest(file.bytes));
    }
});

test('workspace arguments are validated before sending either RPC', async () => {
    const { thread, calls } = fixture();
    for (const value of [
        '/abs',
        '../x',
        'a/../x',
        './x',
        'a/',
        'a//b',
        'C:x',
        'a\\b',
        '\0',
        '\u0085',
        '\uD800',
        'é'.repeat(257),
    ]) {
        await assert.rejects(thread.readWorkspaceFile(value), TypeError);
        await assert.rejects(thread.listWorkspaceFiles({ prefix: value }), TypeError);
    }
    await assert.rejects(thread.readWorkspaceFile(''), TypeError);
    for (const value of ['a'.repeat(63), 'F'.repeat(64), 'x'.repeat(64)]) {
        await assert.rejects(thread.readWorkspaceFileIfChanged(path, value), TypeError);
    }
    for (const options of [
        null,
        { prefix: null },
        { limit: null },
        { includeHidden: null },
        { other: true },
        { limit: 0 },
        { limit: 2001 },
        { limit: 2.5 },
    ]) {
        await assert.rejects(thread.listWorkspaceFiles(options as ListWorkspaceFilesOptions));
    }
    assert.equal(calls.length, 0);
});

test('workspace payloads reject incorrect metadata, base64url, checksums and inconsistent cache hits', async () => {
    const { thread, respond } = fixture();
    for (const delta of [
        { size: 1 },
        { size: '2' },
        { mtimeMs: 0.1 },
        { path: 'other' },
        { size: 8 * 1024 ** 2 + 1 },
        { mediaType: '' },
        { sha256: 'abc' },
        { sha256: '0'.repeat(64) },
        { data: '-_8=' },
        { data: '+/8' },
        { data: '-_9' },
        { data: '' },
    ]) {
        respond({ ...payload, ...delta });
        await assert.rejects(thread.readWorkspaceFile(path), invalid);
    }
    respond({ ...payload, notModified: true });
    await assert.rejects(thread.readWorkspaceFileIfChanged(path, payload.sha256), invalid);
    respond({ ...entry, sha256: payload.sha256, notModified: true });
    await assert.rejects(thread.readWorkspaceFile(path), invalid);
    await assert.rejects(thread.readWorkspaceFileIfChanged(path, '0'.repeat(64)), invalid);
    respond({ files: [entry, entry], truncated: false });
    await assert.rejects(thread.listWorkspaceFiles({ limit: 1 }), invalid);
    respond({ files: [entry], truncated: false });
    await assert.rejects(thread.listWorkspaceFiles({ prefix: 'another' }), invalid);
    respond({ files: [{ ...entry, path: '../other' }], truncated: false });
    await assert.rejects(thread.listWorkspaceFiles(), invalid);
});
