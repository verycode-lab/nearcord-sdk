import { decodeBase64Url, utf8Encoder } from './encoding.ts';
import { NearcordError } from './errors.ts';
import type { ListWorkspaceFilesOptions, WorkspaceFile, WorkspaceFileEntry, WorkspaceFileList } from './types.ts';

const MAX_FILE_BYTES = 8 * 1024 * 1024;

function validPath(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        value.length > 0 &&
        value.length <= 512 &&
        !/[\\:\p{Cc}\p{Cs}]/u.test(value) &&
        utf8Encoder.encode(value).length <= 512 &&
        value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')
    );
}

export function workspacePath(value: unknown, allowRoot = false): string {
    if (allowRoot && value === '') return '';
    if (!validPath(value)) throw new TypeError('Expected a relative POSIX workspace path of at most 512 UTF-8 bytes.');
    return value;
}

function validDigest(value: unknown): value is string {
    return typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
}

export function workspaceDigest(value: unknown): string {
    if (!validDigest(value)) throw new TypeError('Expected 64 lowercase hexadecimal SHA-256 digits.');
    return value;
}

export function workspaceListOptions(options: ListWorkspaceFilesOptions = {}): ListWorkspaceFilesOptions {
    if (
        !options ||
        typeof options !== 'object' ||
        Array.isArray(options) ||
        Object.keys(options).some((key) => !['prefix', 'limit', 'includeHidden'].includes(key))
    ) {
        throw new TypeError('Invalid workspace file list options.');
    }
    const { prefix, limit, includeHidden } = options;
    if (prefix !== undefined) workspacePath(prefix, true);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 2000)) {
        throw new RangeError('Workspace file limit must be an integer from 1 to 2000.');
    }
    if (includeHidden !== undefined && typeof includeHidden !== 'boolean')
        throw new TypeError('Expected boolean includeHidden.');
    return {
        ...(prefix !== undefined && { prefix }),
        ...(limit !== undefined && { limit }),
        ...(includeHidden !== undefined && { includeHidden }),
    };
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
    const view =
        bytes.buffer instanceof ArrayBuffer
            ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
            : new Uint8Array(bytes);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', view));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function workspaceFile(entry: WorkspaceFileEntry, sha256: string, bytes: Uint8Array): WorkspaceFile {
    const content = new Uint8Array(bytes);
    return {
        ...entry,
        sha256,
        get bytes() {
            return content.slice();
        },
    };
}

function invalidResponse(): never {
    throw new NearcordError('Malformed workspace file response from Bridge.', { code: 'invalid_response' });
}

function parseEntry(value: unknown): WorkspaceFileEntry {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return invalidResponse();
    const { path, size, mtimeMs, mediaType } = value as Record<string, unknown>;
    if (
        !validPath(path) ||
        typeof size !== 'number' ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        typeof mtimeMs !== 'number' ||
        !Number.isSafeInteger(mtimeMs) ||
        typeof mediaType !== 'string' ||
        !mediaType.trim()
    )
        return invalidResponse();
    return { path, size, mtimeMs, mediaType };
}

export function parseWorkspaceList(
    reply: Record<string, unknown>,
    options: ListWorkspaceFilesOptions,
): WorkspaceFileList {
    if (
        !Array.isArray(reply.files) ||
        reply.files.length > (options.limit ?? 500) ||
        typeof reply.truncated !== 'boolean'
    ) {
        return invalidResponse();
    }
    const files = reply.files.map(parseEntry);
    if (options.prefix && files.some((file) => !file.path.startsWith(`${options.prefix}/`))) return invalidResponse();
    return { files, truncated: reply.truncated };
}

export function parseWorkspaceFile(reply: Record<string, unknown>, path: string): Promise<WorkspaceFile>;
export function parseWorkspaceFile(
    reply: Record<string, unknown>,
    path: string,
    ifNoneMatch: string,
): Promise<WorkspaceFile | null>;
export async function parseWorkspaceFile(
    reply: Record<string, unknown>,
    path: string,
    ifNoneMatch?: string,
): Promise<WorkspaceFile | null> {
    const entry = parseEntry(reply);
    const { sha256 } = reply;
    if (entry.path !== path || entry.size > MAX_FILE_BYTES || !validDigest(sha256)) return invalidResponse();
    if ('notModified' in reply) {
        if (reply.notModified !== true || sha256 !== ifNoneMatch || 'data' in reply) return invalidResponse();
        return null;
    }
    if (typeof reply.data !== 'string' || reply.data.length !== Math.ceil((entry.size * 4) / 3))
        return invalidResponse();
    let bytes: Uint8Array;
    try {
        bytes = decodeBase64Url(reply.data);
    } catch {
        return invalidResponse();
    }
    if (bytes.length !== entry.size || (await sha256Hex(bytes)) !== sha256) return invalidResponse();
    return workspaceFile(entry, sha256, bytes);
}
