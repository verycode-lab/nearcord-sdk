import assert from 'node:assert/strict';
import { chmod, lstat, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NodeFileStorage } from '../src/node.ts';
import { withStorageLock } from '../src/storage.ts';

function newKey(extractable = false) {
    return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, extractable, ['encrypt', 'decrypt']);
}

test(
    'POSIX encrypted grants survive reopen, bind the slot, and reject tampering and bad permissions',
    { skip: process.platform === 'win32' },
    async (t) => {
        const dir = await mkdtemp(join(tmpdir(), 'nearcord-sdk-'));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const path = join(dir, 'private');
        const key = await newKey();
        const extractable = await newKey(true);
        assert.throws(() => new NodeFileStorage(path, extractable), /non-extractable/);
        const store = new NodeFileStorage(path, key);
        assert.equal(await store.getItem('one'), null);
        const value = 'device-secret-must-not-be-in-the-file';
        await store.setItem('one', value);
        const other = new NodeFileStorage(path, key);
        assert.equal(await other.getItem('one'), value);
        assert.equal((await lstat(path)).mode & 0o777, 0o700);
        const [name] = await readdir(path);
        assert.ok(name);
        const file = join(path, name);
        assert.equal((await lstat(file)).mode & 0o777, 0o600);
        const bytes = await readFile(file);
        assert.equal(bytes.includes(value), false);
        await assert.rejects(new NodeFileStorage(path, await newKey()).getItem('one'));
        await store.setItem('two', value);
        const name2 = (await readdir(path)).find((item) => item !== name);
        assert.ok(name2);
        await writeFile(join(path, name2), bytes);
        await assert.rejects(other.getItem('two'));
        await store.removeItem('two');
        await chmod(file, 0o644);
        await assert.rejects(other.getItem('one'), /permissions/);
        await chmod(file, 0o600);
        bytes[0] = bytes[0]! ^ 1;
        await writeFile(file, bytes);
        await assert.rejects(other.getItem('one'));
        await unlink(file);
        await symlink(join(dir, 'not-a-key'), file);
        await assert.rejects(store.getItem('one'));
        await unlink(file);
        await Promise.all(
            Array.from({ length: 12 }, (_, i) => {
                const instance = i % 2 ? store : other;
                return withStorageLock(instance, 'one', async () => {
                    const previous = await instance.getItem('one');
                    await instance.setItem('one', String(Number(previous) + 1));
                });
            }),
        );
        assert.equal(await other.getItem('one'), '12');
        await store.removeItem('one');
        assert.equal(await other.getItem('one'), null);
        assert.deepEqual(await readdir(path), []);
    },
);
