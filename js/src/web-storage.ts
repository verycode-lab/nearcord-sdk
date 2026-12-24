import type { NearcordStorage } from './storage.ts';

const DATABASE = 'nearcord-vault';
const STORE = 'vault';

interface VaultRecord {
    version: 1;
    key: CryptoKey;
    iv: Uint8Array<ArrayBuffer>;
    ciphertext: ArrayBuffer;
}

function openVault(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        if (!globalThis.indexedDB || !globalThis.crypto?.subtle) {
            throw new Error(
                'Nearcord needs IndexedDB and Web Crypto in a secure context. Choose MemoryStorage explicitly for a temporary session.',
            );
        }
        const request = globalThis.indexedDB.open(DATABASE, 1);
        let blocked = false;
        request.onupgradeneeded = () => request.result.createObjectStore(STORE);
        request.onblocked = () => {
            blocked = true;
            reject(new Error('Nearcord vault upgrade is blocked by another tab.'));
        };
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const db = request.result;
            if (blocked) {
                db.close();
                return;
            }
            db.onversionchange = () => db.close();
            resolve(db);
        };
    });
}

// Await the transaction commit, not just success of the individual put request.
async function transact<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await openVault();
    try {
        return await new Promise<T>((resolve, reject) => {
            const tx = db.transaction(STORE, mode, { durability: 'strict' });
            const request = operation(tx.objectStore(STORE));
            tx.onabort = () => reject(tx.error ?? new Error('Nearcord vault transaction aborted.'));
            tx.oncomplete = () => resolve(request.result);
        });
    } finally {
        db.close();
    }
}

function context(name: string, iv: Uint8Array<ArrayBuffer>): AesGcmParams {
    return {
        name: 'AES-GCM',
        iv,
        tagLength: 128,
        additionalData: new TextEncoder().encode(`nearcord-web-vault-v1\0${name}`),
    };
}

async function encrypt(name: string, value: string): Promise<VaultRecord> {
    // A new non-exportable key for every committed revision. IndexedDB structured
    // cloning stores it atomically with the ciphertext, including on first use.
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = new TextEncoder().encode(value);
    try {
        const ciphertext = await crypto.subtle.encrypt(context(name, iv), key, bytes);
        return { version: 1, key, iv, ciphertext };
    } finally {
        bytes.fill(0);
    }
}

async function readRecord(name: string): Promise<string | null> {
    const cursor = await transact('readonly', (store) => store.openCursor(name));
    if (cursor === null) return null;
    const record = cursor.value as Partial<VaultRecord> | null;
    if (
        record?.version !== 1 ||
        !(record.key instanceof CryptoKey) ||
        record.key.extractable ||
        record.key.algorithm.name !== 'AES-GCM' ||
        (record.key.algorithm as AesKeyAlgorithm).length !== 256 ||
        !(record.iv instanceof Uint8Array) ||
        record.iv.length !== 12 ||
        !(record.ciphertext instanceof ArrayBuffer)
    ) {
        throw new Error('Invalid encrypted Nearcord vault record.');
    }
    const plaintext = await crypto.subtle.decrypt(context(name, record.iv), record.key, record.ciphertext);
    const bytes = new Uint8Array(plaintext);
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } finally {
        bytes.fill(0);
    }
}

/**
 * Encrypted, origin-scoped storage for secure browser contexts. Credentials
 * survive reloads. Same-origin scripts can still use the key, so prevent XSS.
 */
export class WebStorageAdapter implements NearcordStorage {
    readonly #prefix: string;

    constructor(prefix = 'nearcord:v1:') {
        if (typeof prefix !== 'string' || prefix.length === 0)
            throw new TypeError('Expected a non-empty vault namespace.');
        this.#prefix = prefix;
    }

    async withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
        if (!globalThis.navigator?.locks)
            throw new Error('Nearcord persistent storage requires Web Locks in a secure context.');
        return globalThis.navigator.locks.request(`nearcord:${this.#prefix}${key}`, operation);
    }

    async getItem(key: string): Promise<string | null> {
        const name = `${this.#prefix}${key}`;
        return readRecord(name);
    }

    async setItem(key: string, value: string): Promise<void> {
        const name = `${this.#prefix}${key}`;
        const record = await encrypt(name, value);
        await transact('readwrite', (store) => store.put(record, name));
    }

    async removeItem(key: string): Promise<void> {
        const name = `${this.#prefix}${key}`;
        await transact('readwrite', (store) => store.delete(name));
    }
}
