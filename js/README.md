# `@nearcord/sdk`

Zero-dependency **Post-Quantum End-to-End Encrypted** (`X25519 + ML-KEM-768 + Ed25519 + ML-DSA-65 + ChaCha20-Poly1305`) TypeScript/WASM SDK for **Nearcord**.

Works natively across **Browser (Vite / React / Next.js / Capacitor / Ionic)**, **Node.js 22+**, **Bun**, **Electron**, and **Steam Deck (Decky Loader / CEF)**.

Browsers use Relay v2, including on the same Wi-Fi network. Node.js can opt into authenticated LAN pairing and automatic Relay fallback with `NodeLanAdapter`. Without this adapter both QR v4 and nine-digit codes use Relay.

## Features

- **Zero runtime dependencies** (`dependencies: {}`) — pure Web APIs (`WebSocket`, `fetch`, `crypto.getRandomValues`, `WebAssembly`).
- **Post-Quantum E2E encryption** via bundled `wasm/nearcord_proto.wasm` (`X25519 + ML-KEM-768`, mandatory Ed25519 and ML-DSA-65 signatures, a pin covering both public keys, 6-digit SAS verification, SHA-256 transcript binding).
- **3-level hierarchical access model** (`'chat' | 'workspace' | 'full_agent'`) with QR 1-scan auto-approval for `chat`, mandatory desktop SAS confirmation for `workspace`/`full_agent`, and in-session `session.requestAccess(...)` upgrade/downgrade.
- **Codex streaming.** `TurnEvent` carries text deltas, item lifecycle events, reasoning, tool output, approvals, and raw notifications. Bridge chunks structured events up to 256 KiB. A `warning` with kind `nearcord_event_omitted` reports when a wire limit affects delivery. For an approval marked `detailsTruncated`, call `thread.pendingInteractions({id})` to retrieve its details before presenting it.
- The SDK handles `command`, `file_change`, `permissions`, `user_input`, and `mcp_elicitation` requests. `pendingInteractions()` recovers them after a transport disconnect and downloads large details in pages. Pass the user's choice with `respondInteraction(...)`. A permissions response may set `strictAutoReview: true` to require review of every subsequent command in the current turn.
- **Full agent power surface**: mid-turn `turn.steer(...)`, `listProjects()`, `collaborationModes()`, `skills()`, `thread.compact()`, `thread.startReview(...)`, `thread.readImage(...)`, `thread.openOnComputer()`.
- **Attachments** (JPEG, PNG, WebP, WAV, MPEG audio, MP4/M4A audio, Ogg audio, PDF, plain text, CSV and JSON) with magic-byte validation, filename sanitization, immutable copies, and size caps.
- **Strict ACK flow control (`<= 1 MiB` unacked window)** so multi-megabyte attachments stream cleanly without Relay backpressure drops, plus seamless `resume` and `4410` recovery.

Send up to four attachments per message or steer, with an 8 MiB total before base64 encoding. `Attachment.pdf(bytes, { filename: 'report.pdf' })` accepts up to 8 MiB. Images and audio allow 4 MiB each. Plain text, CSV and JSON allow 256 KiB each. Check `acceptedMediaTypes`. The Codex adapter extracts PDF text locally and renders non-empty pages without a text layer as images. Scans require image input. Each turn allows four scans and ordinary images combined. The Codex adapter accepts up to 512 pages and 256 KiB of extracted text per PDF. Figures on pages containing text are not rendered separately. Split the document on HTTP 413.

## Installation

```bash
npm install @nearcord/sdk
```

## Quickstart (Browser / React / Vite / Decky Loader)

Use your application's registered lowercase reverse-DNS `appId` in place of `com.nearcord.example`. For a hosted Relay, register the web app's origin in its application policy.

If the host knows its form factor, pass `deviceKind` as `'tv'`, `'phone'`, or `'tablet'` to `NearcordClient`. The Bridge uses it for the paired device icon. Omit the option for a general-purpose browser. Calling `verifyPairing()` on a restored session also updates the icon.

```ts
import { Attachment, NearcordClient } from '@nearcord/sdk';

const client = new NearcordClient({
  appId: 'com.nearcord.example',
  appName: 'Example App',
  defaultAccess: 'chat', // 'chat' | 'workspace' | 'full_agent'
  // Browser clients automatically persist credentials in encrypted IndexedDB.
  // Optional: pass bundled WASM URL in Vite/Webpack:
  // wasmSource: new URL('@nearcord/sdk/wasm/nearcord_proto.wasm', import.meta.url),
});

// 1. Restore existing pairing or pair with 9-digit code (with 6-digit SAS) or QR v4 URI:
let session = await client.restoreSession();
if (!session) {
  session = await client.pairByCode('482-917-305', {
    access: 'workspace',
    onSasCode: (sas) => {
      // Display `sas` (e.g. "123-456") so the user confirms it matches Nearcord Desktop
      console.log('Confirm SAS code on desktop:', sas);
    },
  });
}

// 2. Discover harnesses, access ceiling, & models:
const caps = await session.capabilities();
const catalog = await session.models();
console.log('Default harness:', caps.defaultHarness, 'Granted access:', session.grantedAccess);
console.log('Models:', catalog.models.map((m) => `${m.displayName} (${m.id})`));

// 3. Optionally select a PDF from <input id="report" type="file" accept="application/pdf">.
const file = document.querySelector<HTMLInputElement>('#report')?.files?.[0];
const active = caps.harnesses.find((runtime) => runtime.id === caps.defaultHarness);
const media = active?.capabilities.acceptedMediaTypes ?? [];
if (file && !media.includes('application/pdf')) throw new Error('Choose a runtime that accepts PDF.');
if (file && file.size > 8 * 1024 * 1024) throw new RangeError('Split the PDF before sending.');
const attachments = file
  ? [Attachment.pdf(new Uint8Array(await file.arrayBuffer()), { filename: file.name })]
  : [];

// 4. Stream a turn with Codex events.
const thread = await session.createThread({
  title: 'Engine Diagnosis',
  access: 'workspace',
});
const turn = thread.send({
  text: file ? 'Summarize this diagnostic report.' : 'What does OBD-II code P0300 mean?',
  events: true,
  attachments,
});

for await (const ev of turn.events) {
  if (ev.type === 'delta') console.log(ev.text);
  if (ev.type === 'item_started') console.log('\n[item]', ev.item.type);
  if (ev.type === 'done') console.log('\nFinal reply:', ev.reply);
  if (ev.type === 'error') console.error('Turn error:', ev.error);
}
```

## Restore after an outage

Each installation generates independent signing seeds for Ed25519 and ML-DSA-65. Re-pairing with the same Bridge verifies its stored two-key fingerprint before sending the installation credential. When replacing an existing grant, the SDK saves the new token before confirming it. Restore the saved pairing after a failed confirmation. An explicit revocation on Bridge cancels the active and proposed tokens together.

In a secure browser context the default adapter writes encrypted records to IndexedDB. Keep the same origin, `appId` and `storageKey` across reloads. `WebStorageAdapter` uses AES-256-GCM, a fresh non-extractable Web Crypto key for each record, and Web Locks across tabs. The key is stored with its ciphertext as a `CryptoKey`. A non-extractable key still allows scripts on the same origin to decrypt records. Isolate the origin and prevent XSS.

The SDK reads only the encrypted IndexedDB record. It never imports plaintext from localStorage. Pair once again when upgrading from a single-seed build. The new default storage key is `device-v5:${appId}`. Choose a fresh name if you override it. Incompatible records, quota errors, unavailable APIs and denied storage permissions surface as errors. Keep the existing data and retry when access is restored. Clearing site data, private browsing and browser storage eviction can remove credentials.

Pass `storage: new MemoryStorage()` for an explicitly temporary browser client. Server runtimes without a browser or IndexedDB use memory by default. For a single POSIX writer, import the optional Node adapter and supply a stable, non-extractable AES-256-GCM `CryptoKey` with `encrypt` and `decrypt` usages from your host's key store.

```ts
import { NearcordClient } from '@nearcord/sdk';
import { NodeFileStorage } from '@nearcord/sdk/node';

export function createClient(privateDirectory: string, key: CryptoKey) {
    return new NearcordClient({
        appId: 'com.nearcord.example',
        appName: 'Example App',
        storage: new NodeFileStorage(privateDirectory, key),
    });
}
```

Give each tenant a separate directory and key. Use mode `0700` for the directory. Encrypted files use `0600` and atomic replacement. A newly generated key on each launch cannot open earlier records. For multiple processes, supply a storage adapter that serializes changes across writers.

Call `restoreSession()` and then `session.verifyPairing()`. Keep the session open on `'offline'` and observe `session.onConnectionState(...)`. The SDK retries the grant check with a delay of 2 to 60 seconds after a failed offline launch or an exhausted resume window. Call `session.close()` to stop retries and preserve credentials. Reserve `disconnect()` and `forget()` for an explicit user action.

Show pairing when there is no stored grant or verification returns `'revoked'`. A WebSocket close code, including `4403`, cannot remove a saved pairing. Handle a storage error separately from a missing grant. Never recreate the device or replay a user operation automatically after an ambiguous failure.

## Downloading workspace artifacts

For `workspace` and `full_agent` threads, files are addressed relative to the thread's working directory. Call these methods after the agent generates files. The grant must cover the thread's access level.

```ts
const { files, truncated } = await thread.listWorkspaceFiles({ prefix: 'assets', limit: 500 });
for (const entry of files) {
  const file = await thread.readWorkspaceFile(entry.path);
  // file.bytes is a fresh Uint8Array. Cache file.sha256 alongside your local copy.
}
const update = await thread.readWorkspaceFileIfChanged('index.html', cachedSha256);
if (update) await saveLocalCopy(update.path, update.bytes, update.sha256);
```

Omit `prefix` or pass `''` for the root. Paths use POSIX separators and have no trailing slash. Entries expose `path`, `size`, `mtimeMs`, and `mediaType`. `limit` ranges from 1 to 2000 and defaults to 500. Hidden entries are skipped unless `includeHidden: true`. To inspect `.git` or `node_modules`, explicitly address that directory with `prefix`. When `truncated` is true, narrow the prefix. Each read supports 0 through 8 MiB and verifies the content SHA-256. In browsers, serve the app from a secure context such as HTTPS or localhost for Web Crypto digest verification. A matching conditional read returns `null`. Larger files reject with `NearcordError` carrying `status: 413` and `code: 'file_too_large'`. A chat-only thread returns `403 access_denied`. A runtime without workspace access returns `501 workspace_unavailable`. On `429 busy`, retry after active downloads finish. On macOS, Bridge returns `501 workspace_unavailable` if an external or network volume cannot expose its directory identity through `/.vol/<dev>/<ino>`. To read project files in this case, start a thread with a workspace on a local APFS volume.

For Review Mode, supply the optional `workspaceFiles(threadId)` callback to `MockNearcordSession`. Return an array of fixtures with `path`, `bytes` and optional `mtimeMs`. The mock calls it on each list or read, so later requests can observe edits made by your mock responder.

## Access Levels & Mid-Session Upgrade

| Access level | What it unlocks | Pairing UX |
|---|---|---|
| `'chat'` | Streaming chat, attachments, structured JSON, voice, read-only threads | QR: instant 1-scan auto-approve; 9-digit code: SAS confirm |
| `'workspace'` | The agent creates artifacts in an isolated thread directory. The app can list and download them. | QR & code: SAS confirmation on Nearcord Desktop |
| `'full_agent'` | Native agent operations and interactive decisions when the runtime advertises `interactiveAgent` | QR & code: SAS confirmation on Nearcord Desktop |

Upgrade or downgrade access on an already-paired session without re-scanning:

```ts
// Upgrade prompts Nearcord Desktop for approval; downgrade applies immediately.
const granted = await session.requestAccess('full_agent', { onSasCode: showCode });
const agentThread = await session.createThread({
  title: 'Refactor Repo',
  access: 'full_agent',
  cwd: '/Users/me/projects/demo',
});

// Mid-turn steering, project/skill discovery, compaction, and code review:
const projects = await session.listProjects(); // roots: string[]
const modes = await session.collaborationModes(); // presets pass directly into send({ collaborationMode })
const skills = await session.skills();
const review = await agentThread.startReview({ target: { type: 'uncommittedChanges' } }); // or { instructions: '...' }
```

`turn.cancel()` and `turn.steer(...)` address the turn returned by that particular `send()`. After a network interruption, the original review's `AbortSignal` can still stop it when the session reconnects. After reopening the client, call `session.openThread(threadId).cancelReview()` to stop the active native review in that chat. A session can track up to 64 review requests with an `AbortSignal` whose outcomes are still pending or unknown. If a new request returns `too_many_requests` at that limit, reconnect and call `cancelReview()` on an affected thread to cancel its review or confirm it already ended.

In a `full_agent` turn, present each `interaction_requested` to the user. The app supplies `askUser`, which renders the interaction kind and its data and resolves with the user's explicit response. For command and file-change prompts, display the supplied `data.availableDecisions`, including structured choices. An empty list offers no selectable decision.

```ts
const work = agentThread.send({ text: 'Review the current changes.', events: true });
for await (const event of work.events) {
  if (event.type === 'interaction_requested') {
    const request = event.interaction.data.detailsTruncated
      ? (await agentThread.pendingInteractions({id: event.interaction.id}))[0]
      : event.interaction;
    if (request) {
      const response = await askUser(request);
      if (response !== undefined) await agentThread.respondInteraction(request.id, response);
    }
  }
}
await work.result();
```

For just the final answer, call `turn.result()`. To consume every event, start iterating `turn.events` when you send the turn. A consumer that falls behind the bounded queue receives `event_buffer_overflow`; the turn result stays available. A Bridge response of `409 thread_busy` means a previous operation is still active in that chat.

### Voice Live

Check `voiceLive` and `liveTransport` on the selected runtime. The app owns microphone access, the WebRTC peer, audio tracks, and playback. The SDK exchanges signaling and returns the completed transcripts on Stop. Use one UUID per call and retain it across a connection loss so you can retry Stop.

```ts
// peer is an audio-only RTCPeerConnection with its local offer prepared.
const voice = await session.createThread({ mode: 'voice' });
const sessionId = crypto.randomUUID();
const sdp = await voice.startLive(sessionId, peer.localDescription!.sdp);
await peer.setRemoteDescription({ type: 'answer', sdp });
await voice.appendLiveText(sessionId, 'Translate into French.', 'developer');
// When the user ends the call, close the app's audio tracks and peer.
const transcripts = await voice.stopLive(sessionId); // null when a complete transcript is unavailable
```

`WebStorageAdapter(prefix)` accepts an optional namespace. Use a distinct namespace for independent stores. Every stored grant requires a verified fingerprint for both signing keys. A different fingerprint stops the handshake, even when the Ed25519 routing key is unchanged.

### Native functions in Live

Check `voiceLive` and `liveFunctions` on the selected runtime. The example also needs `liveSpeech`. Use the same catalog for the voice thread and the WebRTC call. Codex decides whether to request a function. A transcript alone never invokes it. In Realtime v3, `prompt` sets the voice instructions and `initialItems` adds context. The `instructions` field guides Codex when it handles the delegated request.

```ts
import { LiveFunctions } from '@nearcord/sdk';

// Use a prepared audio-only peer.
const offerSdp = peer.localDescription?.sdp;
if (!offerSdp) throw new Error('Set the local WebRTC offer before starting Live.');
const liveFunctions = new LiveFunctions({ maxConcurrentCalls: 2, onError: console.error });
liveFunctions.register(
  { name: 'read_clock', description: 'Read the UTC clock.', parameters: {} },
  () => {
    const utc = new Date().toISOString().slice(11, 16);
    return { success: true, structuredContent: { utc, speech: 'The UTC time is ' + utc + '.' } };
  },
  { oncePerTurn: true },
);
const unsubscribe = liveFunctions.observeCalls(({ id, name, state, delivery }) => {
  console.log(id, name, state, delivery);
});
const voiceThread = await session.createThread({ mode: 'voice', access: 'chat', liveFunctions });
const sessionId = crypto.randomUUID();
const sdp = await voiceThread.startLive(sessionId, offerSdp, {
  liveFunctions, includeStartupContext: false,
  prompt: "You are the voice of an app. Speak the user's language. For each direct request to check the app " +
    "clock, including repeats, immediately delegate that request to the backend. Only the backend can " +
    "access this clock. Stay silent until a fresh app reply arrives. Speak that reply once, " +
    "preserving its values. If the check cannot run, say that the clock is unavailable. Never guess a " +
    "value or reuse an earlier reading. Answer ordinary conversation directly. A quoted example is " +
    "not a request.",
  functionSpeech(call, result, correction) {
    if (call.name !== 'read_clock' || correction !== null) return null;
    if (!result.success) return result.errorMessage;
    const { speech } = result.structuredContent;
    return typeof speech === 'string' ? speech : null;
  },
  instructions: 'Call nearcord_read_clock once per device time request. On success return only ' +
    'the speech field unless corrected. On failure report unavailability without an earlier time.',
  initialItems: [{ role: 'developer', text:
    'Delegate each device time request. Wait for the new reply and repeat it in full. ' +
    'Read explicit app speech updates even before the user speaks. Never guess.' }],
});
await peer.setRemoteDescription({ type: 'answer', sdp });

// Call from a button handler during the call. The app decides whether to request speech.
async function onClockTap() {
  const { id, result } = liveFunctions.invoke('read_clock');
  const reading = await result;
  if (reading.success) console.log(id, reading.structuredContent.utc);
  else console.warn(id, reading.errorMessage);
}

async function endCall() {
  unsubscribe();
  peer.close();
  await voiceThread.stopLive(sessionId);
}
```

#### Selecting the spoken result

Leave out `functionSpeech` for standard Live handoffs. Providing it sets `clientManagedHandoffs: true` for the whole call and defaults `delegationAckFiller` to false. Normal voice conversation can continue. Other delegated replies, including those without a tool call, lose automatic narration in this mode. If you need that narration, use the standard mode. A plain array of definitions or explicit `clientManagedHandoffs: false` cannot be combined with this callback.

- After Bridge confirms a native handler result, the callback gets frozen call metadata, a private copy of that result and the last accepted correction for this turn (or `null`). An explicit handler failure can supply a user-facing phrase. SDK errors, expired or cancelled calls and app actions skip selection.
- Return a short trusted string, or `null` to skip this result and allow a sibling to provide one. A promise is supported. Keep selection fast. The first valid phrase wins, with a limit of 4,000 UTF-8 bytes to avoid truncation. No SDK speech request is sent for a skipped result.
- In this mode, use only developer-authored instructions with `steer`. Never promote a transcript or arbitrary user input. The SDK first steers the owning Codex turn. With a selected phrase it sends the accepted correction as Live developer context, then requests speech once. A missing steering or context acknowledgement suppresses that reply. A failed speech request goes to `onError` without replaying the action.
- This controls the SDK's requests. The voice model may speak independently, omit a call, rephrase a result or miss a reply. Always display confirmed app data and retain an explicit action for essential operations.

#### Controlling calls

- A `LiveFunctions` catalog owns one call. The SDK runs one handler at a time by default. Choose `maxConcurrentCalls` from 1 to 8 if your handlers are safe to run together. Native requests and app actions share this limit. Call `liveFunctions.disable('read_clock')` or `enable('read_clock')` to change availability during a call.
- Use `liveFunctions.activeCalls` for a current snapshot. The observer publishes immutable metadata for each `id`. Execution moves from `received` to `running` and may pass through `cancelling`. Terminal states are `succeeded`, `failed`, `cancelled` and `expired`. A disabled handler fails before running.
- Track `delivery` separately. A native result starts as `pending`. The Bridge acknowledgement changes it to `confirmed`. A missing or rejected acknowledgement gives `unconfirmed`, which can change if the Bridge later accepts the cached result. A confirmed delivery says nothing about the exact spoken words.
- `liveFunctions.cancel(id)` requests cancellation of just that operation. Pass `call.signal` into async work, check it before committing a change, and report a success if the operation already committed. Codex requests have a deadline of up to 45 seconds including queue time. Use `await liveFunctions.steer(id, text)` or `await call.steer(text)` during a running native handler. A correction applies to the whole owning turn. Sibling calls can share a turn.
- `liveFunctions.invoke(name, args)` returns an ID and a result promise during Live. App calls have `origin: 'app'`, `delivery: 'not_applicable'`, and null `turnId` and `callId`. They cannot steer. A ninth outstanding app action fails with `live_busy`. The SDK sends no speech or tool reply for an app action.
- Managed handlers return a success object or `{ success: false, errorMessage: 'Unavailable' }`. The SDK reuses a saved result when the same Codex `callId` arrives again. With `{ oncePerTurn: true }` the first native handler start consumes that function name for the turn, even on failure or cancellation. A new `callId` for the same name in that turn gets a visible failure. App actions and later turns remain independent. Confirm writes in the app and use a durable operation key across turns.
- For manual control, pass a plain array of definitions to both methods and use one `await voiceThread.nextLiveFunction(sessionId, signal)` loop. Reply with `await call.respond(result, signal)`, caching results by `callId` yourself. Manual polling with an attached managed catalog fails with `live_busy`.
- During a managed call, `await liveFunctions.diagnostics()` adds `handlerRuns` to the Bridge counters. This client counts a run when it starts a handler for Codex. App actions and replayed results do not increment the count.
- Compare `handoffs`, `delegatedTurns`, `toolRequests`, `issued` and `succeeded` with `await voiceThread.liveFunctionDiagnostics(sessionId)`. This read leaves the queue untouched. Counters exclude app actions and contain no speech, arguments or results. A blank handoff prevents new dispatch in that turn and still allows an issued request to return its result until cancellation or expiry.
- The app supplies `speech` as ordinary JSON. Use a trusted template in the language of the call and the same reading you display. Spell out ambiguous numbers and check the audio. The transcript can show the right digits even when the voice mispronounces them.
- `delegationAckFiller: false` asks Live to skip the initial acknowledgement while Codex works. The caller may still hear a short introduction. Avoid an additional `speakLive` for a result already handled by `functionSpeech`.
- On a deliberate tap, show the reading from `result`. With `liveSpeech` available, validate `typeof reading.structuredContent.speech === 'string'` on success and use `await voiceThread.speakLive(sessionId, reading.structuredContent.speech)` to request a spoken update. The acknowledgement confirms submission only. Never repeat an action because the voice was silent. Use `appendLiveText` for context and reserve the developer role for trusted instructions.

## Structured JSON Output

```ts
interface Diagnosis {
  component: string;
  severity: 'low' | 'medium' | 'high';
}

const result = await thread.sendStructured<Diagnosis>({
  text: 'Classify the fault.',
  outputSchema: {
    type: 'object',
    properties: {
      component: { type: 'string' },
      severity: { type: 'string', enum: ['low', 'medium', 'high'] },
    },
    required: ['component', 'severity'],
  },
});
```

For structured agent turns, supply `onEvent` on the request or subscribe with `session.onTurnEvent((event, threadId) => …)` to present pending interactions while awaiting the JSON result.

## Node.js 22+ / Bun / Electron

Node 22+ and Bun ship built-in `WebSocket`, `fetch`, and `crypto` — the exact same code runs unmodified. If you want header-based WebSocket auth with a custom client library (e.g. `ws` or `undici`), pass `authMode: 'headers'` and `webSocketFactory`:

```ts
const client = new NearcordClient({
  appId: 'com.nearcord.cli',
  appName: 'Nearcord CLI',
  authMode: 'headers',
  webSocketFactory: (url, headers) => createCustomWs(url, headers),
});
```

> **Security note:** If you supply `appBearerToken`, the SDK binds that credential strictly to the origin of `config.relayUrl` and never sends it to a foreign relay origin encountered via QR URI, pair-code override, restored binding, or `ROUTE_HINT`.

## Direct LAN in Node.js

The optional Node entry point accepts host-supplied factories. For this example install `ws` and `multicast-dns` and their TypeScript definitions in your app. Keep these imports in a Node process.

```ts
import WebSocket from 'ws';
import multicastDns from 'multicast-dns';
import { NearcordClient } from '@nearcord/sdk';
import { NodeLanAdapter } from '@nearcord/sdk/node';

const client = new NearcordClient({
  appId: 'com.nearcord.example',
  appName: 'Local reader',
  lan: new NodeLanAdapter({
    webSocket: (url, options) => new WebSocket(url, options),
    multicastDns,
  }),
});
```

Pass every supplied TLS and WebSocket option unchanged. A QR with a LAN address can work without multicast. Nine-digit discovery uses `_nearcord._tcp.local`. Compare the SAS on both devices. Direct connections publish `connected_lan`. Relay connections publish `connected_relay`. When both routes are available, an idle Relay session can return to LAN on a subsequent request after 30 seconds. A change of transport starts a new authenticated session. Check the thread history before retrying an interrupted operation. Configure durable storage separately as described above.

## Testing & Review Mode

Pass `MockNearcordSession` via `reviewSession` for UI previews, automated tests, or App Store / Web review flows without a live desktop bridge:

```ts
import { MockNearcordSession, NearcordClient } from '@nearcord/sdk';

const client = new NearcordClient({
  appId: 'com.nearcord.example',
  appName: 'Example App',
  reviewSession: new MockNearcordSession({ access: 'workspace' }),
});
```

For a request with `outputSchema`, provide a `responder` that returns a JSON string matching that schema. Without a fixture the mock returns `mock_fixture_required`. For example, a title-only object can use `new MockNearcordSession({ responder: () => JSON.stringify({ title: 'Menu' }) })`.

The `responder` receives `interactionResponses` for queued questions. It can return a string or `{ reply, events, updatedFiles, deletedPaths }`. Only `reply` is required. File updates are scoped to one thread. Use `mock.setWorkspaceFile(threadId, path, bytes)` outside a turn and pass `null` to delete a file.

Reviews normally finish immediately. Set `backgroundReviews: true` to keep a review active until `mock.finishReview(threadId, turnId)`, cancellation or loss of access. A stale ID returns `false` and leaves a newer review intact.

The mock also supports Live signaling, voice transcripts, speech requests, steering and the production LiveFunctions scheduler. Its default synthetic audio-only SDP is for testing the SDK. It does not negotiate a WebRTC peer, capture a microphone or play audio. Pass `liveAnswerSdp: null` to test an unavailable voice runtime.

```ts
import { MockNearcordSession } from '@nearcord/sdk';

const mock = new MockNearcordSession();
const voice = await mock.createThread({ mode: 'voice' });
const id = crypto.randomUUID();
try {
  await voice.startLive(id, 'v=0\r\nm=audio 9 RTP/AVP 0\r\n');
  await voice.appendLiveText(id, 'Hello', 'user');
  await voice.speakLive(id, 'Welcome');
  console.log(mock.spokenLivePhrases(voice.id));
  console.log(await voice.stopLive(id));
} finally {
  mock.close();
}
```

For functions, pass the same `liveFunctions` when creating the voice thread and when starting Live. Inject a request with `mock.enqueueLiveFunctionCall(voice.id, name, args)`. Inspect `mock.liveFunctionResult(voice.id, requestId)` after the handler finishes, then check `await liveFunctions.diagnostics()`.

### Local WebRTC audio in a browser

Use `liveAudio` with an `onSpeech(text, signal)` callback to play clips offline. The mock supplies the text. Your app supplies the audio and decides which clip to play. A failed or aborted handler does not add a transcript line. Stop ongoing work when the signal is aborted.

The following preview plays one prerecorded greeting. Start it from a user gesture in a secure context. Pass an HTML audio element and an already decoded sample. The default runs without a microphone, network or WebRTC peer.

```ts
import { MockNearcordSession } from '@nearcord/sdk';

export async function beginPreview(player: HTMLAudioElement, clip: AudioBuffer, testWebRTC = false) {
  const peer = testWebRTC ? new RTCPeerConnection({ iceServers: [] }) : undefined;
  const audio = new AudioContext();
  const destination = audio.createMediaStreamDestination();
  const track = destination.stream.getAudioTracks()[0]!;
  const onSpeech = () => {
    const sample = audio.createBufferSource();
    sample.buffer = clip;
    sample.connect(destination);
    sample.start();
  };
  const mock = new MockNearcordSession({
    liveAudio: () => peer ? { peer, track, onSpeech } : { onSpeech },
  });
  const close = async () => {
    mock.close();
    peer?.close();
    track.stop();
    player.srcObject = null;
    await audio.close();
  };
  try {
    await audio.resume();
    player.srcObject = destination.stream;
    player.controls = true;
    let receiver: MediaStream | undefined;
    const thread = await mock.createThread({ mode: 'voice' });
    const id = crypto.randomUUID();
    if (peer) {
      peer.addTransceiver('audio', { direction: 'recvonly' });
      await peer.setLocalDescription(await peer.createOffer());
      const sdp = await thread.startLive(id, peer.localDescription!.sdp);
      await peer.setRemoteDescription({ type: 'answer', sdp });
    } else {
      await thread.startLive(id, 'v=0\r\nm=audio 9 RTP/AVP 0\r\n');
    }
    return {
      async speak() {
        const remote = peer?.getReceivers()[0]?.track;
        // A connected receiver can stay muted until it gets its first sample.
        const connected = peer?.connectionState === 'connected' && remote?.readyState === 'live';
        if (connected && receiver?.getAudioTracks()[0] !== remote) receiver = new MediaStream([remote]);
        const stream = connected && receiver ? receiver : destination.stream;
        if (player.srcObject !== stream) player.srcObject = stream;
        await Promise.all([player.play(), thread.speakLive(id, 'Welcome')]);
        return stream === receiver ? 'webrtc' : 'local';
      },
      async stop() {
        try { return await thread.stopLive(id); }
        finally { await close(); }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
```

Call `speak()` from a button to play the clip and `stop()` to read the transcript and release the resources. For a WebRTC test, pass `true` as the third argument. This adds a second peer in the same page. Both peers use local ICE candidates. If the peer has not connected or the receiver has ended, the example plays the local track and reports `'local'`. Only `'webrtc'` exercises the receiver. If browser policy forbids ICE gathering entirely, use the default offline mode. Do not combine `liveAudio` with `liveAnswerSdp`.

## Development

```bash
npm run check   # typecheck, oxlint, oxfmt, build, knip, SDK tests and package audit
```

In the full Nearcord monorepo, run `npm run smoke:browser` with Elixir, the Bridge development dependencies, and Chrome or Chromium installed to check browser pairing and restore against a local Relay and Bridge. The test stops its own headless browser abruptly after pairing and after revocation. Each new process opens the same temporary profile to check that the active grant survives and a revoked grant stays revoked. Set `CHROME_BIN` to select a browser executable.

Run the real Bridge contract suite from `bridge/` with `node --import tsx --test test/sdk-js-contract.test.ts`.
