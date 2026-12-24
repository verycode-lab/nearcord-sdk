import { utf8Encoder } from './encoding.ts';
import type { CodexInteraction } from './types.ts';

type Fields = Record<string, unknown>;
function record(x: unknown): x is Fields {
    return x !== null && typeof x === 'object' && !Array.isArray(x);
}

export function canonicalEqual(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true;
    if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
    if (Array.isArray(a) || Array.isArray(b)) {
        return (
            Array.isArray(a) &&
            Array.isArray(b) &&
            a.length === b.length &&
            a.every((value, idx) => canonicalEqual(value, b[idx]))
        );
    }
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA);
    const keysB = Object.keys(recB);
    return (
        keysA.length === keysB.length &&
        keysA.every((key) => Object.hasOwn(recB, key) && canonicalEqual(recA[key], recB[key]))
    );
}

const execTag = 'acceptWithExecpolicyAmendment';
const netTag = 'applyNetworkPolicyAmendment';

/** Resolve defaults only for omitted lists. Never infer a decision for an empty list. */
export function mockInteraction(offer: CodexInteraction): CodexInteraction {
    const snapshot = structuredClone(offer);
    const { kind, data } = snapshot;
    if (kind !== 'command' && kind !== 'file_change') return snapshot;
    if (data.availableDecisions !== undefined) {
        if (!Array.isArray(data.availableDecisions)) throw new TypeError('Expected availableDecisions array.');
        return snapshot;
    }
    const choices: unknown[] = ['accept'];
    if (kind === 'file_change') choices.push('acceptForSession', 'decline');
    else if ((data.actionKind ?? data.kind) !== 'humanCommand') {
        if (data.networkApprovalContext !== undefined && data.networkApprovalContext !== null) {
            choices.push('acceptForSession');
            const amendments = data.proposedNetworkPolicyAmendments;
            const allow = Array.isArray(amendments) && amendments.find((x) => record(x) && x.action === 'allow');
            if (allow) choices.push({ [netTag]: { network_policy_amendment: allow } });
        } else if (!data.additionalPermissions && Array.isArray(data.proposedExecpolicyAmendment)) {
            choices.push({ [execTag]: { execpolicy_amendment: data.proposedExecpolicyAmendment } });
        }
    }
    choices.push('cancel');
    data.availableDecisions = choices;
    return snapshot;
}

function allowed(data: Fields, choice: unknown, command: boolean) {
    const offered = data.availableDecisions;
    if (!Array.isArray(offered)) return false;
    if (typeof choice === 'string') return offered.includes(choice);
    if (!command || !record(choice) || Object.keys(choice).length !== 1) return false;
    if (offered.some((candidate) => canonicalEqual(candidate, choice))) return true;
    const tag = Object.keys(choice)[0]!;
    if (!offered.includes(tag)) return false;
    const inner = choice[tag];
    if (!record(inner) || Object.keys(inner).length !== 1) return false;
    if (tag === execTag)
        return (
            Array.isArray(inner.execpolicy_amendment) &&
            canonicalEqual(inner.execpolicy_amendment, data.proposedExecpolicyAmendment)
        );
    return (
        tag === netTag &&
        record(inner.network_policy_amendment) &&
        Array.isArray(data.proposedNetworkPolicyAmendments) &&
        data.proposedNetworkPolicyAmendments.some((item) => canonicalEqual(item, inner.network_policy_amendment))
    );
}

function entriesSubset(got: Fields, requested: Fields) {
    if (!Array.isArray(got.entries) || !Array.isArray(requested.entries)) return false;
    if (
        got.entries.length &&
        typeof requested.globScanMaxDepth === 'number' &&
        got.globScanMaxDepth !== requested.globScanMaxDepth
    )
        return false;
    let cursor = 0;
    const kept = new Set<number>();
    for (const entry of got.entries) {
        if (!record(entry)) return false;
        while (cursor < requested.entries.length && !canonicalEqual(entry, requested.entries[cursor])) cursor++;
        if (cursor === requested.entries.length) return false;
        kept.add(cursor++);
    }
    return (
        got.entries.every((row) => row.access === 'deny') ||
        requested.entries.every((row, index) => row?.access !== 'deny' || kept.has(index))
    );
}

function listSubset(values: unknown, available: unknown) {
    return (
        values === null ||
        (Array.isArray(values) && Array.isArray(available) && values.every((value) => available.includes(value)))
    );
}
function permissionField(key: string, got: unknown, requested: unknown) {
    if (!['fileSystem', 'network'].includes(key)) return canonicalEqual(got, requested);
    if (got === null) return true;
    if (!record(got) || !record(requested)) return false;
    for (const [name, value] of Object.entries(got)) {
        if (!Object.hasOwn(requested, name)) return false;
        const offered = requested[name];
        if (key === 'network' && name === 'enabled') {
            if (value === true && offered !== true) return false;
        } else if (key === 'fileSystem' && ['read', 'write'].includes(name)) {
            if (!listSubset(value, offered)) return false;
        } else if (key === 'fileSystem' && name === 'entries') {
            if (value !== null && !entriesSubset(got, requested)) return false;
        } else if (!canonicalEqual(value, offered)) return false;
    }
    return true;
}

function validAnswers(data: Fields, answers: unknown) {
    if (
        !record(answers) ||
        !Array.isArray(data.questions) ||
        utf8Encoder.encode(JSON.stringify(answers)).length > 32 * 1024
    )
        return false;
    const ids = new Set(data.questions.map((q) => q.id));
    return Object.entries(answers).every(([id, val]) => {
        const values = record(val) ? val.answers : val;
        return (
            ids.has(id) &&
            (typeof val === 'string' || (Array.isArray(values) && values.every((v) => typeof v === 'string')))
        );
    });
}

function acceptsMcp(data: Fields, payload: Fields) {
    const { decision } = payload;
    const action = payload.action ?? (decision === 'answer' && data.mode !== 'url' ? 'accept' : decision);
    if (action === 'decline' || action === 'cancel') return true;
    if (action !== 'accept') return false;
    const content = payload.content ?? payload.answers ?? {};
    return data.mode === 'url' || (record(content) && utf8Encoder.encode(JSON.stringify(content)).length <= 32 * 1024);
}

export function acceptsInteraction(request: CodexInteraction, payload: Fields) {
    const { kind, data } = request;
    const { decision } = payload;
    if (kind === 'command' || kind === 'file_change') return allowed(data, decision, kind === 'command');
    if (kind === 'mcp_elicitation') return acceptsMcp(data, payload);
    if (
        kind === 'permissions' &&
        payload.strictAutoReview !== undefined &&
        payload.strictAutoReview !== null &&
        typeof payload.strictAutoReview !== 'boolean'
    )
        return false;
    if (decision === 'decline' || decision === 'cancel') return true;
    if (kind === 'user_input') return validAnswers(data, payload.answers);
    const requested = data.permissions;
    if (!record(requested)) return false;
    if (payload.permissions === undefined) return decision === 'accept';
    return (
        record(payload.permissions) &&
        Object.entries(payload.permissions).every(
            ([key, value]) => Object.hasOwn(requested, key) && permissionField(key, value, requested[key]),
        )
    );
}
