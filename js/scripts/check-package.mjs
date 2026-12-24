import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

// 1. Zero runtime dependencies
const deps = Object.keys(pkg.dependencies ?? {});
if (deps.length > 0) {
    throw new Error(`@nearcord/sdk must have zero runtime dependencies, found: ${deps.join(', ')}`);
}

// 2. Standalone WASM artifact present and valid WASM magic header (\0asm)
const wasmPath = join(root, 'wasm/nearcord_proto.wasm');
if (!existsSync(wasmPath)) {
    throw new Error(`Missing bundled WASM artifact at ${wasmPath}`);
}
const wasmBytes = readFileSync(wasmPath);
if (
    wasmBytes.length < 1024 ||
    wasmBytes[0] !== 0x00 ||
    wasmBytes[1] !== 0x61 ||
    wasmBytes[2] !== 0x73 ||
    wasmBytes[3] !== 0x6d
) {
    throw new Error('Bundled nearcord_proto.wasm does not have valid WebAssembly magic bytes.');
}

// 3. Built dist/ outputs exist and have zero relative imports escaping sdks/js/
const distDir = join(root, 'dist');
if (!existsSync(join(distDir, 'index.js')) || !existsSync(join(distDir, 'index.d.ts'))) {
    throw new Error('Missing compiled dist/index.js or dist/index.d.ts.');
}

function walk(dir) {
    const out = [];
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) out.push(...walk(full));
        else out.push(full);
    }
    return out;
}

const distFiles = walk(distDir);
for (const file of distFiles) {
    if (!file.endsWith('.js') && !file.endsWith('.d.ts')) continue;
    const text = readFileSync(file, 'utf8');
    if (/\.\.\/\.\.\//.test(text)) {
        throw new Error(`Compiled output escapes sdks/js/ package boundary: ${file}`);
    }
    const nodeEntry = file === join(distDir, 'node.js') || file === join(distDir, 'node.d.ts');
    if (!nodeEntry && /from\s+['"](?:node:|\.\/node\.js)/.test(text)) {
        throw new Error(`Static node:* import found in browser-universal build output: ${file}`);
    }
    if (/vision_attachments/.test(text)) {
        throw new Error(`Legacy vision_attachments identifier leaked into dist output: ${file}`);
    }
    if (/ScopeDeniedError|NearcordScope|chat_only/.test(text)) {
        throw new Error(`Legacy micro-scope identifier leaked into dist output: ${file}`);
    }
}

// 4. Runtime smoke-import of compiled ESM dist/index.js + bundled WASM PQ handshake
const sdk = await import('../dist/index.js');
if ('NodeFileStorage' in sdk || typeof (await import('@nearcord/sdk/node')).NodeFileStorage !== 'function') {
    throw new Error('Node storage must only be available through the isolated ./node entry.');
}
const proto = await sdk.loadNearcordProto();
const bridgeId = proto.generateIdentity();
const deviceId = proto.generateIdentity();
const cInit = proto.clientInit(deviceId.secretKey);
const sAcc = proto.serverAccept(cInit.clientHello, bridgeId.secretKey);
const cFin = proto.clientFinish(cInit.handle, sAcc.serverHello, bridgeId.publicKey);
proto.serverFinalize(sAcc.handle, cFin);
const sasC = proto.sessionSas(cInit.handle);
const sasS = proto.sessionSas(sAcc.handle);
if (sasC !== sasS) {
    throw new Error(`Compiled dist WASM SAS mismatch: ${sasC} !== ${sasS}`);
}
proto.closeSession(cInit.handle);
proto.closeSession(sAcc.handle);

console.log(
    `Package hygiene OK: 0 runtime deps, ${distFiles.length} dist files, WASM ${wasmBytes.length} B, dist ESM PQ handshake OK (SAS ${sasC}).`,
);
