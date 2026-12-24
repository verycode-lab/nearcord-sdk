import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
    copyFileSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

test('WASM sync validates the artifact before publishing and never hides a missing monorepo build', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'nearcord-build-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const script = join(root, 'sdks/js/scripts/sync-wasm.mjs');
    const target = join(root, 'sdks/js/wasm/nearcord_proto.wasm');
    const source = join(root, 'proto/dist/wasm/nearcord_proto.wasm');
    const build = join(root, 'proto/build.rs');
    const lock = join(root, 'proto/Cargo.lock');
    const bytes = readFileSync(new URL('../wasm/nearcord_proto.wasm', import.meta.url));
    for (const dir of [dirname(script), dirname(target)]) mkdirSync(dir, { recursive: true });
    copyFileSync(new URL('../scripts/sync-wasm.mjs', import.meta.url), script);
    const run = () => spawnSync(process.execPath, [script, '--if-present'], { encoding: 'utf8' });
    writeFileSync(target, bytes);
    assert.equal(run().status, 0, 'standalone SDK can use a valid bundled module');
    mkdirSync(join(root, 'proto/src'), { recursive: true });
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(join(root, 'proto/Cargo.toml'), '');
    writeFileSync(build, '');
    writeFileSync(lock, '');
    assert.notEqual(run().status, 0, 'missing canonical WASM in a source checkout');
    for (const broken of [bytes.subarray(0, 120), Buffer.from('0061736d01000000', 'hex')]) {
        writeFileSync(source, broken);
        assert.notEqual(run().status, 0, 'truncated or incompatible module');
        assert.ok(bytes.equals(readFileSync(target)), 'prior SDK module is still intact');
    }
    writeFileSync(source, bytes);
    const future = new Date(Date.now() + 60_000);
    utimesSync(build, future, future);
    assert.notEqual(run().status, 0, 'module was built before the stack layout changed');
    utimesSync(build, new Date(0), new Date(0));
    utimesSync(lock, future, future);
    assert.notEqual(run().status, 0, 'source is older than its lockfile');
    utimesSync(source, future, future);
    writeFileSync(target, 'incomplete');
    assert.equal(run().status, 0, 'replace a damaged SDK copy');
    assert.ok(bytes.equals(readFileSync(target)));
    utimesSync(target, new Date(0), new Date(0));
    const { mtimeMs } = statSync(target);
    assert.equal(run().status, 0);
    assert.equal(statSync(target).mtimeMs, mtimeMs, 'do not rewrite a matching copy');
});
