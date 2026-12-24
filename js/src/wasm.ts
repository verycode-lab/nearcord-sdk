export type WasmSource = BufferSource | string | URL | Promise<BufferSource>;

export function defaultWasmUrl(): URL {
    return new URL('../wasm/nearcord_proto.wasm', import.meta.url);
}

function toUint8Array(source: BufferSource): Uint8Array<ArrayBuffer> {
    if (source instanceof Uint8Array) {
        const out = new Uint8Array(source.byteLength);
        out.set(source);
        return out;
    }
    if (ArrayBuffer.isView(source)) {
        const view = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
        const out = new Uint8Array(view.byteLength);
        out.set(view);
        return out;
    }
    return new Uint8Array(source);
}

async function readLocalFileUrl(url: URL): Promise<Uint8Array<ArrayBuffer>> {
    // Dynamic specifier prevents static browser bundlers from trying to resolve node:fs/promises.
    const fsSpecifier = ['node', 'fs/promises'].join(':');
    const fsModule = (await import(fsSpecifier)) as {
        readFile(path: URL): Promise<Uint8Array>;
    };
    const data = await fsModule.readFile(url);
    const out = new Uint8Array(data.byteLength);
    out.set(data);
    return out;
}

export async function loadWasmBytes(source?: WasmSource): Promise<Uint8Array<ArrayBuffer>> {
    if (source !== undefined) {
        const resolved = await source;
        if (typeof resolved !== 'string' && !(resolved instanceof URL)) {
            return toUint8Array(resolved);
        }
        const url = resolved instanceof URL ? resolved : new URL(resolved, import.meta.url);
        if (url.protocol === 'file:') {
            return readLocalFileUrl(url);
        }
        const res = await fetch(url);
        if (!res.ok) {
            throw new Error(`Failed to fetch nearcord_proto.wasm (${res.status} ${res.statusText})`);
        }
        return new Uint8Array(await res.arrayBuffer());
    }

    const url = defaultWasmUrl();
    if (url.protocol === 'file:') {
        return readLocalFileUrl(url);
    }
    const res = await fetch(url);
    if (!res.ok) {
        throw new Error(`Failed to fetch bundled nearcord_proto.wasm (${res.status} ${res.statusText})`);
    }
    return new Uint8Array(await res.arrayBuffer());
}
