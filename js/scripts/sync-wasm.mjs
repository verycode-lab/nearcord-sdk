import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const protoRoot = resolve(root, '../../proto');
const source = resolve(protoRoot, 'dist/wasm/nearcord_proto.wasm');
const target = resolve(root, 'wasm/nearcord_proto.wasm');
const ifPresent = process.argv.includes('--if-present');

function sha256(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function newestMtimeMs(path) {
    const st = statSync(path);
    if (!st.isDirectory()) return st.mtimeMs;
    let newest = st.mtimeMs;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
        const child = newestMtimeMs(join(path, entry.name));
        if (child > newest) newest = child;
    }
    return newest;
}

function verifyModule(bytes) {
    const module = new WebAssembly.Module(bytes);
    for (const name of ['__stack_low', '__stack_high']) {
        if (!WebAssembly.Module.exports(module).some((item) => item.name === name && item.kind === 'global')) {
            throw new Error(`Incompatible Nearcord WASM. Missing ${name}.`);
        }
    }
    const functions = new Set(
        WebAssembly.Module.exports(module)
            .filter((entry) => entry.kind === 'function')
            .map((entry) => entry.name),
    );
    for (const name of [
        'nearcord_generate_signing_identity',
        'nearcord_identity_pin',
        'nearcord_peer_identity_pin',
        'nearcord_sign_bridge_auth',
    ]) {
        if (!functions.has(name)) throw new Error(`Incompatible Nearcord WASM. Missing ${name}.`);
    }
}

const inSourceTree = existsSync(join(protoRoot, 'Cargo.toml')) || existsSync(join(protoRoot, 'src'));
if (!existsSync(source)) {
    if (ifPresent && !inSourceTree && existsSync(target)) {
        const existing = readFileSync(target);
        verifyModule(existing);
        console.log(
            `Using bundled sdks/js/wasm/nearcord_proto.wasm (${existing.length} B, sha256=${sha256(existing).slice(0, 16)}...)`,
        );
        process.exit(0);
    }
    console.error(`Missing source WASM artifact: ${source}`);
    process.exit(1);
}

if (inSourceTree) {
    const newestSrc = Math.max(
        newestMtimeMs(join(protoRoot, 'src')),
        statSync(join(protoRoot, 'Cargo.toml')).mtimeMs,
        statSync(join(protoRoot, 'build.rs')).mtimeMs,
        statSync(join(protoRoot, 'Cargo.lock')).mtimeMs,
    );
    if (newestSrc > statSync(source).mtimeMs) {
        console.error(
            `Stale proto WASM artifact: proto/src, proto/build.rs, proto/Cargo.toml or proto/Cargo.lock is newer than ${source}. Run "cd proto && ./build.sh" first.`,
        );
        process.exit(1);
    }
}

const bytes = readFileSync(source);
verifyModule(bytes);
const digest = sha256(bytes);
mkdirSync(dirname(target), { recursive: true });
if (!existsSync(target) || !bytes.equals(readFileSync(target))) {
    // Writers and readers can run concurrently in a monorepo. Publish only a complete module.
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
        writeFileSync(temporary, bytes, { flag: 'wx', flush: true });
        if (sha256(readFileSync(temporary)) !== digest) {
            throw new Error('WASM integrity verification failed before publication.');
        }
        renameSync(temporary, target);
    } finally {
        rmSync(temporary, { force: true });
    }
}
console.log(`Synced nearcord_proto.wasm (${bytes.length} B, sha256=${digest})`);
