import { workspacePath } from './workspace-files.ts';

export interface MockWorkspaceFile {
    readonly path: string;
    readonly bytes: Uint8Array;
    readonly mtimeMs?: number;
}

export type MockWorkspaceFixture = (threadId: string) => readonly MockWorkspaceFile[];

export function workspaceSeed(files: Readonly<Record<string, Uint8Array>>): MockWorkspaceFixture {
    const entries = Object.entries(files).map(([path, bytes]) => ({
        path: workspacePath(path),
        bytes: new Uint8Array(bytes),
    }));
    return () => entries;
}

/** One overlay per created thread. Untouched paths follow the live fixture callback. */
export class MockFiles {
    readonly #source: MockWorkspaceFixture;
    readonly #edits = new Map<string, MockWorkspaceFile | null>();

    constructor(source: MockWorkspaceFixture) {
        this.#source = source;
    }

    entries(threadId: string): MockWorkspaceFile[] {
        const files = new Map(this.#source(threadId).map((file) => [workspacePath(file.path), file]));
        for (const [path, file] of this.#edits) {
            if (file) files.set(path, file);
            else files.delete(path);
        }
        return [...files.values()];
    }

    /** Validate and copy the entire batch before making any change visible. */
    prepare(updatedFiles: Readonly<Record<string, Uint8Array>>, deletedPaths: readonly string[]): () => void {
        const edits = new Map<string, MockWorkspaceFile | null>();
        for (const key of deletedPaths) edits.set(workspacePath(key), null);
        const mtimeMs = Date.now();
        for (const [key, bytes] of Object.entries(updatedFiles)) {
            const path = workspacePath(key);
            if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected Uint8Array file contents.');
            edits.set(path, { path, bytes: new Uint8Array(bytes), mtimeMs });
        }
        return () => {
            for (const [path, file] of edits) this.#edits.set(path, file);
        };
    }
}
