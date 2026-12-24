import { assertSafeText, utf8Encoder } from './encoding.ts';
import { NearcordError } from './errors.ts';
import type { ReviewOptions } from './types.ts';

const THREAD_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export function assertThreadId(id: string): string {
    if (typeof id !== 'string' || !THREAD_ID_RE.test(id)) {
        throw new TypeError(`Invalid threadId: "${String(id)}"`);
    }
    return id;
}

export function assertThreadTitle(title: string): string {
    if (typeof title !== 'string') throw new TypeError('Thread title must be a string.');
    if (title.trim().length === 0) throw new TypeError('Thread title must not be blank.');
    if (title.length > 240 || [...title].length > 120 || /[\p{Cc}\p{Cs}]/u.test(title)) {
        throw new TypeError('Thread title must be at most 120 characters with no control characters.');
    }
    return title;
}

export function assertPlainRecord(value: unknown, label: string): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be a plain JSON object.`);
    }
    return value as Record<string, unknown>;
}

export function buildReviewBody(
    options: ReviewOptions,
    clientTurnId: string,
    wantEvents: boolean,
): Record<string, unknown> {
    if (options.instructions !== undefined && options.target !== undefined) {
        throw new TypeError('Provide either instructions or target for startReview, not both.');
    }
    const body: Record<string, unknown> = { clientTurnId };
    if (options.instructions !== undefined) {
        assertSafeText(options.instructions, 16_384, true);
        body.instructions = options.instructions;
    }
    if (options.target !== undefined) {
        body.target = assertPlainRecord(options.target, 'target');
    }
    if (wantEvents) body.events = true;
    return body;
}

export function checkReplySize(reply: string): void {
    if (reply.length > 1024 * 1024 || utf8Encoder.encode(reply).length > 1024 * 1024) {
        throw new NearcordError('Reply exceeds 1 MiB.', { code: 'response_too_large' });
    }
}
