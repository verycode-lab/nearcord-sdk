#!/usr/bin/env node
/**
 * Optional manual smoke test against a live Nearcord Relay (`wss://relay.nearcord.com`).
 *
 * Usage:
 *   npm run build
 *   # Mode A: Quick live relay health + WASM PQ sanity check (no bridge needed):
 *   node scripts/live-smoke.mjs
 *
 *   # Mode B: Pair & chat with a live Nearcord Desktop bridge via QR URI:
 *   NEARCORD_QR="nearcord://pair?v=4&..." node scripts/live-smoke.mjs
 *
 *   # Mode C: Pair with a live Nearcord Desktop bridge via 9-digit code:
 *   NEARCORD_CODE="482-917-305" node scripts/live-smoke.mjs
 */
import { pathToFileURL } from 'node:url';

const relayUrl = process.env.NEARCORD_RELAY_URL ?? 'wss://relay.nearcord.com/v2/client';
const appId = process.env.NEARCORD_APP_ID ?? 'com.nearcord.smoke';
const appName = process.env.NEARCORD_APP_NAME ?? 'Nearcord JS Smoke';
const access = process.env.NEARCORD_ACCESS ?? 'chat';
const qrUri = process.env.NEARCORD_QR;
const pairCode = process.env.NEARCORD_CODE;

export async function reportTurn(turn) {
    for await (const event of turn.events) {
        if (event.type === 'error') throw event.error;
        if (event.type === 'delta') process.stdout.write(event.text);
        else if (event.type !== 'done') console.log(`\n[smoke:event] ${event.type}`);
    }
    await turn.result();
    console.log('\n[smoke] Done.');
}

async function main() {
    const { Attachment, NearcordClient, loadNearcordProto } = await import('../dist/index.js');
    const proto = await loadNearcordProto();
    const id = proto.generateIdentity();
    console.log('[smoke] WASM PQ core loaded. Sample bridgeId:', proto.bridgeIdFromPublicKey(id.publicKey));

    const healthUrl = relayUrl
        .replace(/^wss:/, 'https:')
        .replace(/^ws:/, 'http:')
        .replace(/\/v2\/client$/, '/healthz');
    const res = await fetch(healthUrl);
    if (!res.ok) {
        throw new Error(`Relay health check failed (${res.status}) at ${healthUrl}`);
    }
    console.log('[smoke] Relay /healthz:', await res.json());

    if (!qrUri && !pairCode) {
        console.log('[smoke] Set NEARCORD_QR or NEARCORD_CODE to run a full E2E pairing + streaming turn.');
        return;
    }

    const client = new NearcordClient({
        appId,
        appName,
        relayUrl,
        defaultAccess: access,
    });

    const session = qrUri
        ? await client.pairByUri(qrUri, {
              access,
              onSasCode: (sas) => console.log(`[smoke] Confirm 6-digit SAS on Desktop: ${sas}`),
          })
        : await client.pairByCode(pairCode, {
              access,
              onSasCode: (sas) => console.log(`[smoke] Confirm 6-digit SAS on Desktop: ${sas}`),
          });

    try {
        const caps = await session.capabilities();
        console.log(
            '[smoke] Bridge capabilities:',
            caps.bridgeVersion,
            'defaultHarness:',
            caps.defaultHarness,
            'grantedAccess:',
            session.grantedAccess,
        );
        const thread = await session.createThread({ title: 'SDK JS Live Smoke', access });
        const turn = thread.send({
            text: 'Reply with OK and confirm the attached JSON diagnostic count.',
            events: true,
            attachments: [Attachment.json({ dtc: ['P0300'], source: 'sdk-js-smoke' }, { filename: 'smoke.json' })],
        });
        process.stdout.write('[smoke] Stream: ');
        await reportTurn(turn);
    } finally {
        await session.disconnect();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((err) => {
        console.error('[smoke] FAILED:', err);
        process.exitCode = 1;
    });
}
