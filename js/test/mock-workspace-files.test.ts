import assert from 'node:assert/strict';
import test from 'node:test';
import { MockNearcordSession } from '../src/mock.ts';

const digestABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const digestEmpty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const missing = { code: 'not_found', status: 404 };
const denied = { code: 'access_denied', status: 403 };
const bytes = (value: string) => new TextEncoder().encode(value);

test('mock lists consistent relative file metadata, prefix, visibility and truncation', async () => {
    const paths = [
        'src/z.js',
        '.git/config',
        '.hidden',
        'node_modules/lib/index.js',
        'src/.hidden/file',
        'src/node_modules/dep.js',
        'index.html',
        'src/a.wasm',
    ];
    const session = new MockNearcordSession({
        access: 'workspace',
        workspaceFiles: () => paths.map((path) => ({ path, bytes: bytes('abc'), mtimeMs: 42 })),
    });
    const thread = await session.createThread();
    const list = await thread.listWorkspaceFiles({ limit: 3 });
    assert.equal(list.truncated, false);
    assert.deepEqual(list.files, [
        { path: 'index.html', size: 3, mtimeMs: 42, mediaType: 'text/html' },
        { path: 'src/a.wasm', size: 3, mtimeMs: 42, mediaType: 'application/wasm' },
        { path: 'src/z.js', size: 3, mtimeMs: 42, mediaType: 'application/javascript' },
    ]);
    assert.deepEqual(await thread.listWorkspaceFiles({ limit: 2 }), { files: list.files.slice(0, 2), truncated: true });
    assert.deepEqual(
        (await thread.listWorkspaceFiles({ prefix: '', includeHidden: true })).files.map((f) => f.path),
        ['.hidden', 'index.html', 'src/.hidden/file', 'src/a.wasm', 'src/z.js'],
    );
    assert.deepEqual(
        (await thread.listWorkspaceFiles({ prefix: 'src/.hidden' })).files.map((f) => f.path),
        ['src/.hidden/file'],
    );
    assert.deepEqual(
        (await thread.listWorkspaceFiles({ prefix: '.git' })).files.map((f) => f.path),
        ['.git/config'],
    );
    assert.deepEqual(
        (await thread.listWorkspaceFiles({ prefix: 'src' })).files.map((f) => f.path),
        ['src/a.wasm', 'src/z.js'],
    );
    await assert.rejects(thread.listWorkspaceFiles({ prefix: 'index.html' }), missing);
    await assert.rejects(thread.listWorkspaceFiles({ prefix: 'missing' }), missing);
    await assert.rejects(thread.listWorkspaceFiles({ prefix: 'src/' }));
    await assert.rejects(thread.listWorkspaceFiles({ limit: 0 }));
    await assert.rejects(thread.listWorkspaceFiles({ limit: 2001 }));
    await assert.rejects(thread.readWorkspaceFile('../file'));
    await assert.rejects(thread.readWorkspaceFileIfChanged('index.html', 'wrong'));
});

test('mock list and read identify game assets by extension', async () => {
    const expected = {
        'scene.GLTF': 'model/gltf+json',
        'face.woff2': 'font/woff2',
        'sprite.GiF': 'image/gif',
        'trailer.mp4': 'video/mp4',
        'custom.asset': 'application/octet-stream',
    };
    const session = new MockNearcordSession({
        access: 'workspace',
        workspaceFiles: () => Object.keys(expected).map((path) => ({ path, bytes: new Uint8Array() })),
    });
    const thread = await session.createThread();
    const { files } = await thread.listWorkspaceFiles();
    assert.deepEqual(Object.fromEntries(files.map((file) => [file.path, file.mediaType])), expected);
    for (const [path, mediaType] of Object.entries(expected)) {
        assert.equal((await thread.readWorkspaceFile(path)).mediaType, mediaType);
    }
});

test('mock reads immutable binary data and detects unchanged, changed and empty files', async () => {
    let payload = bytes('abc');
    const session = new MockNearcordSession({
        access: 'workspace',
        workspaceFiles: () => [{ path: 'asset.bin', bytes: payload }],
    });
    const thread = await session.createThread();
    const file = await thread.readWorkspaceFile('asset.bin');
    assert.equal(file.sha256, digestABC);
    assert.equal(file.mediaType, 'application/octet-stream');
    file.bytes.fill(0);
    assert.deepEqual(file.bytes, bytes('abc'));
    assert.deepEqual(payload, bytes('abc'));
    assert.equal(await thread.readWorkspaceFileIfChanged('asset.bin', digestABC), null);
    payload = new Uint8Array();
    const changed = await thread.readWorkspaceFileIfChanged('asset.bin', digestABC);
    assert.ok(changed);
    assert.equal(changed.sha256, digestEmpty);
    assert.equal(changed.size, 0);
    assert.equal(changed.mtimeMs, 0);
    assert.deepEqual(changed.bytes, payload);
    assert.equal(await thread.readWorkspaceFileIfChanged('asset.bin', digestEmpty), null);
    payload = new Uint8Array(8 * 1024 * 1024 + 1);
    assert.equal((await thread.listWorkspaceFiles()).files[0]?.size, payload.length);
    await assert.rejects(thread.readWorkspaceFile('asset.bin'), { code: 'file_too_large', status: 413 });
});

test('mock workspace files follow owned live thread grants and remain separate by thread', async () => {
    const paths = new Map<string, string>();
    const session = new MockNearcordSession({
        access: 'full_agent',
        workspaceFiles: (id) => (paths.has(id) ? [{ path: 'item', bytes: bytes(paths.get(id)!) }] : []),
    });
    const isolated = await session.createThread({ access: 'workspace' });
    const project = await session.createThread({ access: 'full_agent' });
    const chat = await session.createThread({ access: 'chat' });
    paths.set(isolated.id, 'first');
    paths.set(project.id, 'second');
    paths.set(chat.id, 'private');
    assert.deepEqual((await isolated.readWorkspaceFile('item')).bytes, bytes('first'));
    assert.deepEqual((await project.readWorkspaceFile('item')).bytes, bytes('second'));
    const foreign = session.openThread('foreign', 'full_agent');
    await foreign.history();
    await assert.rejects(foreign.listWorkspaceFiles(), missing);
    await assert.rejects(chat.listWorkspaceFiles(), denied);
    await assert.rejects(chat.readWorkspaceFile('item'), denied);
    await session.requestAccess('workspace');
    await assert.rejects(project.listWorkspaceFiles(), denied);
    await assert.rejects(project.readWorkspaceFileIfChanged('item', digestABC), denied);
    await session.requestAccess('chat');
    await assert.rejects(isolated.readWorkspaceFile('item'), denied);
    await session.requestAccess('workspace');
    assert.deepEqual((await isolated.readWorkspaceFile('item')).bytes, bytes('first'));
    await isolated.archive();
    await assert.rejects(isolated.readWorkspaceFile('item'), missing);
});

test('mock rechecks a running read across a grant downgrade and handles AbortSignal', async () => {
    const session = new MockNearcordSession({
        access: 'workspace',
        workspaceFiles: () => [{ path: 'file.bin', bytes: bytes('abc') }],
    });
    const thread = await session.createThread();
    const read = thread.readWorkspaceFile('file.bin');
    await session.requestAccess('chat');
    await session.requestAccess('workspace');
    await assert.rejects(read, denied);
    const controller = new AbortController();
    controller.abort();
    for (const request of [
        thread.listWorkspaceFiles({}, controller.signal),
        thread.readWorkspaceFile('file.bin', controller.signal),
        thread.readWorkspaceFileIfChanged('file.bin', digestABC, controller.signal),
    ])
        await assert.rejects(request, { code: 'turn_cancelled' });
});

test('four in-flight workspace reads leave a busy mock session usable when the slots drain', async () => {
    const session = new MockNearcordSession({
        access: 'workspace',
        workspaceFiles: () => [{ path: 'file.bin', bytes: bytes('abc') }],
    });
    const a = await session.createThread(),
        b = await session.createThread();
    const active = Array.from({ length: 4 }, () => a.readWorkspaceFile('file.bin'));
    const busy = { code: 'busy', status: 429 };
    await Promise.all([
        assert.rejects(b.readWorkspaceFile('file.bin'), busy),
        assert.rejects(a.readWorkspaceFileIfChanged('file.bin', digestABC), busy),
        assert.rejects(b.listWorkspaceFiles(), busy),
    ]);
    assert.equal((await Promise.all(active)).length, 4);
    assert.equal((await b.listWorkspaceFiles()).files.length, 1);
    assert.equal(await b.readWorkspaceFileIfChanged('file.bin', digestABC), null);
});
