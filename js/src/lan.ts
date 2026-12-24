import type { WebSocketLike } from './relay-transport.ts';

/** Untrusted discovery data. Only the hybrid handshake authenticates the computer. */
export interface LanCandidate {
    readonly endpoint: string;
    readonly bridgeId: string;
    readonly bridgePublicKey: string;
    open(headers: Readonly<Record<string, string>>): WebSocketLike;
}
export interface LanSearch {
    readonly signal: AbortSignal;
    readonly bridgeId?: string;
    readonly endpoint?: string;
    readonly timeoutMs: number;
}
/** Native host integration. Never pass a Relay bearer or a resume token here. */
export interface LanAdapter {
    candidates(search: LanSearch): AsyncIterable<LanCandidate>;
}
