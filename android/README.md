# Nearcord Android SDK

Android apps connect to Codex on the user's computer through `com.nearcord.sdk.NearcordSession`. One session instance manages the device pairing to a computer. To send a message, the app passes the target thread ID explicitly.

During QR v4 pairing, the SDK pins the fingerprint of both the Ed25519 and ML-DSA-65 identity keys. When pairing with a 9-digit code, the user verifies a 6-digit SAS on both screens. On session restore and re-pairing to the same Bridge, the SDK verifies both keys before sending any credentials. A changed IP address or rotated TLS certificate does not change the pinned trust keys. If a key fingerprint mismatches, preserve the existing record and surface an error.

Each installation stores two independently generated signing secrets. After upgrading from a legacy test build, pair again. During re-pairing, the SDK writes the replacement credential to local storage first and confirms it on Bridge afterward. If connectivity drops, restore the stored session rather than clearing it. See the [recovery and revocation rules](https://nearcord.com/docs/protocol.md).

Game streaming is available on Android TV only. During pairing and restoration, the SDK inspects the device form factor via the Android `Context`. A session created via `fromTransport` without a `Context` does not expose game streaming. To open the stream, call `stream.openChannel(socket)` on a connected socket. The channel mutually authenticates both peers and encrypts video, audio, and input commands with AES-256-GCM. Always close `GameStreamChannel` and `GameStreamSession` with `use`. See the [protocol contract and limits](https://nearcord.com/docs/protocol.md).

## Installation and First Chat

Add the dependency from **Maven Central** in `app/build.gradle.kts` (ensure `mavenCentral()` is present in `repositories`; minimum Android API is 26):

```kotlin
// app/build.gradle.kts
dependencies {
    implementation("com.nearcord:sdk:0.1.1")
}
```

The AAR bundles a manifest declaring `INTERNET` and `ACCESS_NETWORK_STATE`, Kotlin classes, and native JNI libraries for `arm64-v8a`, `armeabi-v7a`, and `x86_64`. Maven pulls `org.jetbrains.kotlin:kotlin-stdlib:2.1.21` transitively, including for Java projects.

> **Local `.aar` (fallback / offline build):** if needed, copy `nearcord-sdk.aar` into `app/libs/` and depend on `implementation(files("libs/nearcord-sdk.aar"))`. For a local AAR without a POM, also add `implementation("org.jetbrains.kotlin:kotlin-stdlib:2.1.21")` if your build does not apply the Kotlin plugin. The public SDK mirror source is available on [GitHub](https://github.com/verycode-lab/nearcord-sdk).

Start with the [runnable Kotlin quickstart](https://nearcord.com/public/nearcord-quickstart.kt) (full documentation: [nearcord.com/docs](https://nearcord.com/docs)). It demonstrates restoring a pairing, pairing by QR or 9-digit code, selecting a thread, and rendering a streaming reply. The app owns the UI, persistence of the selected `threadId`, and worker threads. Always run `pair`, `send`, and other blocking calls off the Android main thread, and dispatch UI updates back to the main thread.

From the public mirror source tree, run `cd android && ./build.sh aar`. For a reproducible build, use JDK 21, Kotlin 2.1.21, and Android SDK Platform 35 with `ANDROID_HOME` and `KOTLIN_HOME` set. The mirror includes prebuilt JNI shared libraries with checksums. Host JNI checks and full Bridge integration tests run inside the monorepo.

Building the AAR and running local tests from the monorepo root:

```sh
bash sdks/android/build.sh aar
bash sdks/android/build.sh test sdks/android/build/nearcord-sdk.aar
```

## Pairing and Networking

- Pass your registered `appId` (for example `com.studio.myapp`) on every call to `pair`, `restore`, and `forget`. By default, the SDK uses `context.packageName`.
- `NearcordSession.restore(context, appId)` loads the local pairing (`null` means no pairing exists). `verifyPairing()` verifies it with the computer. On `OFFLINE`, keep the session open and observe `session.observeConnection`. On `REVOKED`, show the pairing UI. App registration, bearer token, or quota errors throw `NearcordException`.
- For first-time pairing, pass the QR URI or 9-digit code to `NearcordSession.pair(...)` / `pairCode(...)`. The SDK discovers the computer, establishes the encrypted channel, and persists the pairing. When pairing with a 9-digit code, or via QR with elevated access (`WORKSPACE` or `FULL_AGENT`), `onSas` receives the 6-digit verification code on a worker thread. Display it so the user can compare it with the Nearcord window on the computer.
- If Relay requires a per-app Bearer token for your app, pass `RelayAppCredentials(trustedRelayUrl, bearerToken)` to `pair`, `pairCode`, `restore`, and optionally `forget`. Provide the trusted `wss://` URL from your app configuration; the SDK scopes the token strictly to that Relay host and port.
- `session.observeConnection` returns an `AutoCloseable` subscription. `CONNECTED_LAN` indicates a direct LAN connection; `CONNECTED_RELAY` indicates an end-to-end encrypted Relay channel. Network handoffs preserve the active thread ID. Close the subscription on teardown. Call `detach()` on a worker thread when releasing the session without forgetting the computer. `disconnect()` deletes the local pairing and attempts to revoke it on the computer — call it only for an explicit user "Forget" action.

### After Restart

1. Call `restore` and `verifyPairing()` on a worker thread. If secure storage is temporarily unavailable (for example before first unlock), retry after the device unlocks. Never call `forget` inside an error handler.
2. During an extended outage, an open session probes `/v1/session` with exponential backoff from 2 to 60 seconds while the app can execute. If the computer's IP changes, the SDK rediscovers the same Bridge via Android NSD and verifies the pinned identity key inside the PQ channel. After reconnecting, refresh granted access and thread state; do not automatically replay a previous command or message.
3. WebSocket close code `4403` and unauthenticated Relay messages never delete a stored pairing. Only show a fresh pairing screen on `REVOKED`, `PairingRevokedException`, or when no stored pairing exists.
4. Pairing state lives in `noBackupFilesDir`, encrypted with an Android Keystore key. The SDK maintains dual redundant copies of both the payload and a tombstone control record. If the primary file is missing or partially written, the SDK validates the surviving copy before restoring. A deletion marker in either control record prevents resurrecting revoked access. Clearing app data or losing the Keystore key may require pairing again.

## Thread Addressing, History, and Results

| Action | Kotlin API |
| --- | --- |
| Start a new thread | `val threadId = session.newThread(ThreadOptions(...))`. Save the returned ID as part of the selected thread state. |
| List threads | `session.listChats()` returns `chats` and `nextCursor`. Pass the cursor to fetch the next page of the same list. |
| Read or paginate history | `session.history(threadId, cursor)` reads a page without changing the active thread selection. |
| Open a thread in the UI (including for Live) | `session.openChat(threadId)` reads the first page and selects the thread once Bridge responds. |
| Send text or attachments | `session.send(threadId = threadId, text = text, options = options)`. Capture `threadId` at user action time so async work targets the same thread. |
| Reconcile final reply text in UI | `send` returns the authoritative final string. Stream intermediate deltas from a single listener (such as `onDelta`), then replace the accumulated draft with the return value of `send`. `MessageDelta` events also carry response chunks. |
| Request structured JSON output | Pass `SendOptions(outputSchema = schema)` to a runtime with `structuredOutput`. Parse the returned string as JSON matching your schema. |
| Download thread artifacts | `session.listWorkspaceFiles(threadId)` lists files. `session.readWorkspaceFile(threadId, path)` returns file bytes and SHA-256. `session.readWorkspaceFileIfChanged(threadId, path, sha256)` returns the updated file or `null` if unchanged. |

## Installation Access, Thread Access, and Runtime Capabilities

| Level | What the app can do (when supported by the runtime) | Initial pairing |
| --- | --- | --- |
| `AccessLevel.CHAT` | Text chat, model selection, attachments, structured output, Live voice, and Codex cloud capabilities such as web search and image generation. Local host tools are disabled. | Single-scan QR. Manual 9-digit code requires SAS verification. |
| `AccessLevel.WORKSPACE` | Everything in `CHAT`, plus an isolated per-thread workspace directory on the computer for reading and writing artifacts. Terminal, MCP, and host networking are disabled. | SAS verification and explicit approval on the computer. |
| `AccessLevel.FULL_AGENT` | The computer owner's native Codex environment with its tools, projects, MCP servers, skills, and interactive approvals. | SAS verification and explicit approval on the computer. |

`session.grantedAccess` reflects the confirmed installation access level (it may be `null` after local restore until verified). `session.requestAccess(nextLevel)` changes installation permissions without losing chat history. Downgrading takes effect immediately and cancels turns requiring higher access. When upgrading, call `session.requestAccess(nextLevel) { sas -> showCode(sas) }` so the user verifies the current session's SAS code and approves the upgrade on the computer. After an app restart, `session.cancelReview(threadId)` cancels an in-flight native review on that thread. When a pairing is revoked, observers receive `ConnectionState.PAIRING_REVOKED`.

Each thread has its own fixed access level exposed in `ChatHistoryPage.access`. Bridge locks it when the thread is created; it defaults to the current installation level and can be narrowed via `ThreadOptions(access = ...)`. After upgrading installation permissions, create or open a `FULL_AGENT` thread to run agent operations. `approvalPolicy` and `sandboxPolicy` are controlled solely by the computer owner.

In an `AccessLevel.WORKSPACE` thread, the agent writes artifacts inside an isolated directory. In a `FULL_AGENT` thread, the root is that thread's working directory. Reading files requires installation access at or above the thread's level. `CHAT` receives `403 access_denied`, and a runtime without workspace file support returns `501 workspace_unavailable`. `workspace_unavailable` can also occur for directories located on certain external or network volumes on macOS (see [nearcord.com/docs/access.md](https://nearcord.com/docs/access.md)).

`listWorkspaceFiles(threadId, prefix = "assets", limit = 500, includeHidden = false)` returns `files` and a `truncated` flag. Every returned path is relative to the thread root, even when `prefix` is supplied. An empty or omitted prefix refers to the root; specify subdirectories without a trailing slash. `limit` accepts 1–2000 (default 500). If `truncated` is `true`, narrow `prefix`. Pass `entry.path` to `readWorkspaceFile`, which returns `bytes`, `size`, `mtimeMs`, `mediaType`, and `sha256`. Empty files and files up to 8 MiB inclusive are supported; larger files return `413 file_too_large`. If Bridge returns `429 busy`, retry once in-flight downloads finish.

Inspect `session.capabilities()`. Choose an available runtime from `harnesses` by `id`, `enabled`, `status`, and `capabilities`. Pass the chosen `id` to `ThreadOptions(harnessId = id)` when creating a thread (if omitted, Bridge uses `defaultHarness`). Each thread remembers its runtime. To keep lists, models, voices, projects, skills, and modes aligned with that runtime, pass the same `harnessId` to `listChats`, `modelCatalog`, `voiceCatalog`, `selectVoice`, `listProjects`, `skills`, and `collaborationModes`, and preserve both `harnessId` and `cursor` across pages.

| Operation | Preconditions to check |
| --- | --- |
| `listProjects()`, `skills()` | Installation has `FULL_AGENT` and the runtime supports the capability. `CodexProject.roots` contains host paths; create a `FULL_AGENT` thread to pass `ThreadOptions(cwd = ...)`. |
| `collaborationModes()`, `SendOptions(collaborationMode = ...)` | The catalog is readable at any access level, while passing a chosen mode to `send` requires a `FULL_AGENT` thread. Bridge adapts the catalog entry to Codex's wire format. |
| `startReview(threadId, ...)` | `FULL_AGENT` thread and a runtime that supports native reviews. Pass either `target` or `instructions`. |
| `pendingInteractions`, `respondInteraction` | `FULL_AGENT` thread. For approvals during normal turns, the runtime must support `interactiveAgent`. |
| Attachments and model selection | MIME type must be in the runtime's `acceptedMediaTypes`. A model's `inputModalities` may be `null` if unreported; when present, check for `"image"` before sending photos. |
| Additional turn options | `SendOptions` accepts `selection`, `attachments`, `outputSchema`, `personality`, `summary`, and `serviceTier`. Verify support on the selected runtime. |

`send` and `steer` accept up to 4 attachments and 8 MiB total raw bytes. A single `Attachment.pdf(bytes, "report.pdf")` may use up to 8 MiB. Images and audio are capped at 4 MiB per file; plain text, JSON, and CSV are capped at 256 KiB. The SDK validates magic bytes and filenames. For Codex, PDF text is extracted locally on the computer; non-empty pages without a text layer are rendered as images (up to 4 total images combined with regular photos, requiring an image-capable model). Codex enforces limits of 512 pages and 256 KiB of extracted text per PDF. Embedded illustrations on text pages are not sent separately.

## Offline Demo Without a Computer

`MockNearcordSession` implements `NearcordSession`. Pass it into the same controller you use with a live paired computer, and continue running blocking operations off the UI thread.

```kotlin
import com.nearcord.sdk.*

fun preview(): String = MockNearcordSession(access = AccessLevel.WORKSPACE) { input ->
    MockTurnOutcome("Done", mapOf("note.txt" to input.text.toByteArray()))
}.use { session ->
    val id = session.newThread(ThreadOptions(access = AccessLevel.WORKSPACE))
    session.send(id, "Test")
}
```

For structured turns, return JSON conforming to `input.outputSchema`. For interactive approvals, call `enqueueInteraction` on a `FULL_AGENT` thread (an empty `availableDecisions` list remains empty). For Live voice tests, create a thread with `ThreadOptions(mode = "voice", liveFunctions = functions)` and start the call with the same catalog. Use `enqueueLiveFunctionCall` to test your handler, then inspect `liveFunctionResult`, `spokenLivePhrases`, `steeredLiveTexts`, and `functions.diagnostics()`. The SDP is synthetic; microphone, networking, and audio playback are not used. Setting `liveAnswerSdp = null` disables voice.

Your mock handler receives interactive responses via `input.interactionResponses`. Populate `events` in `MockTurnOutcome` to emit turn events, and `updatedFiles` / `deletedPaths` to mutate files in that thread's workspace. Outside a turn, call `setWorkspaceFile(threadId, path, data)` (pass `null` to delete).

By default, reviews return immediately. With `backgroundReviews = true`, a review remains active until completed via `finishReview(threadId, turnId)`, cancelled, or revoked. Use `setConnectionState` to simulate connection drops and recovery. Calling `finishReview` with a stale `turnId` returns `false` and does not affect a newer review.

## Codex Events and Turn Control

Provide `SendOptions(onEvent = ...)` for a single turn or set `session.eventListener` for the whole session (the per-turn listener takes precedence). Keep streaming enabled (`stream = true`, the default) to receive events. Deltas and events are invoked on the thread that called `send`. Capture `threadId` in the per-turn callback to bind events cleanly to your screen state.

- `TurnStarted`, `MessageDelta`, `ReasoningDelta`, `PlanDelta`, and `PlanUpdated` report turn progress and output.
- `ItemStarted` and `ItemCompleted` preserve Codex item types and payloads, including shell commands, file changes, MCP calls, web search, image generation, reviews, and context compaction. Completed `imageGeneration` items expose `imageId`, `mediaType`, and `revisedPrompt`; download images up to 8 MiB via `session.readImage(threadId, imageId)` on a separate worker thread. Image IDs are also available in history via `ChatMessage.imageIds`.
- `CommandOutputDelta`, `TerminalInteraction`, `FileChangeOutputDelta`, `PatchUpdated`, `DiffUpdated`, and `McpToolProgress` describe tool activity. `TokenUsage`, `ModelRerouted`, `AutoApprovalReview`, `HookEvent`, and `Warning` carry lifecycle metadata. Unknown notifications are delivered as `Raw`.
- `session.steerTurn(threadId, text, attachments)` steers an active turn when supported by the runtime. `session.compactThread(threadId)` requests context compaction.
- In a `FULL_AGENT` thread, pass a skill returned by `session.skills()` as `CodexInputItem(CodexInputKind.SKILL, skill.getString("name"), skill.getString("path"))` using `SendOptions(inputItems = listOf(item))` or `session.steerTurn(threadId, null, inputItems = listOf(item))`. Mentions work identically with `CodexInputKind.MENTION`.
- For a Stop button, call `session.captureCurrentTurnCancellation()` **at the moment the user taps Stop**, then execute the returned `Runnable` (if non-null) on a separate worker thread. It targets the captured turn or pending background review. If your app already created a `TextTurnCancellation` for the turn, pass the same instance to `send` and `cancelCurrentTurn`. Across a transport drop, the SDK preserves the ability to cancel an active background review.
- `NearcordException` exposes `code` and `httpStatus`. For example, `409 thread_busy` indicates another operation is still running on that thread. Transport disruptions have `httpStatus == null`.

## Codex Approvals and Interactive Requests

Handle `InteractionRequested` keyed by `(threadId, interaction.id)`. Submit the user's explicit choice via `session.respondInteraction(threadId, id, response)` on a worker thread, which may run **concurrently** with a blocked `send`. Your app owns the UI. Keep the prompt open until answered, resolved via `InteractionResolved`, or expired at `expiresAt`. When a patch is replaced, `InteractionResolved(id, "superseded")` closes the old request and a new request arrives with its own ID.

For `COMMAND` and `FILE_CHANGE`, render action buttons **strictly from** `data.availableDecisions` of the full request. When `availableDecisions` is `[]`, display the information without decision buttons. Preserve policy amendment objects as JSON and display their details before the user chooses. Submit the exact chosen value without substituting defaults. Dismissing a dialog must never fabricate approval or denial. See the [compilable Kotlin approval example](https://nearcord.com/public/nearcord-approvals.kt).

| `InteractionKind` | What to display | How to respond after user choice |
| --- | --- | --- |
| `COMMAND` | `actionKind`, `command`, `cwd`, `commandActions`, `reason`, requested permissions, and proposed policy amendments from `data` | `InteractionResponse.CommandDecision(selected)` where `selected` is the chosen string or JSON object. |
| `FILE_CHANGE` | Files and diffs from `changes`, plus `grantRoot` and `reason` if present. Indicate `truncated` when the patch summary exceeds 128 KiB. | `InteractionResponse.FileChangeDecision(selected)` with the chosen string. |
| `PERMISSIONS` | Requested filesystem and network permissions, reason, and duration scope | Submit the user's choice, scope, and permissions via `PermissionsDecision`. Set `strictAutoReview = true` if the user wants every subsequent command in the turn reviewed before execution. |
| `USER_INPUT` | Questions, `options`, `isOther`, `isSecret` | `UserInputAnswers` mapping question IDs to strings or lists of strings. |
| `MCP_ELICITATION` | `serverName`, `message`, form built from `requestedSchema`, or an HTTPS URL in `url` mode | `McpElicitationResponse` with the user's action and form payload if applicable. |

If an event arrives with `data.detailsTruncated == true`, call `session.pendingInteractions(threadId, id)` **before** displaying decision buttons (an empty result means the request is already resolved). After reconnecting, restore open prompts via `session.pendingInteractions(threadId)`. If the local event buffer overflows, the SDK emits `TurnEvent.Warning(kind = "nearcord_event_omitted", ...)` with `source = "android_sdk"` and `count`; when `recoverPendingInteractions == true`, re-fetch pending interactions and reconcile your open dialogs. Host-internal requests such as Codex login checks are handled on the computer.

## Live Voice

Your app owns the `RECORD_AUDIO` permission, audio capture and playback, audio routing, the WebRTC peer connection, and background/screen-lock lifecycle. The SDK exchanges SDP through Bridge, manages the Live session on the selected thread, and returns final transcript lines. Languages, interpreter prompts, and UI presentation are defined by your app.

1. Verify `voiceLive` and `liveTransport` on the chosen runtime. Open an existing thread with `openChat(threadId)` or create a new one with `newThread(ThreadOptions(mode = "voice"))`. Generate a fresh `UUID.randomUUID().toString()` per call and retain that `sessionId` until `stopLive` is confirmed.
2. Create a peer connection in your WebRTC library, attach the microphone audio track, and route the incoming remote audio track to playback. For `openai-webrtc-sdp`, create an ordered data channel named `oai-events` and subscribe to incoming messages for live partial and final transcripts. See the reference voice interpreter overview in the [app documentation](https://nearcord.com/docs/tv-and-apps.md).
3. Create an SDP offer, set it as the local description, and wait for ICE gathering to finish. Pass the local SDP to `session.startLive(sessionId, offerSdp, options)` on a worker thread, then apply the returned string to the same peer as a remote `answer` description. To update language or instructions mid-call, call `appendLiveText(sessionId, text, role)` with `"developer"` or `"user"`. See [SDK examples](https://nearcord.com/docs/examples.md#android-live-actions) for SDP exchange and Live function patterns.
4. When ending a call, stop the microphone and playback, release tracks, data channel, and peer connection, then call `session.stopLive(sessionId)`. If the stop reply is lost due to a network drop, keep `sessionId` and retry `stopLive` with the same ID after reconnecting. After a failed start, check `session.activeLiveSessionId` to see whether a call still needs to be stopped. A confirmed `stopLive` returns `List<LiveTranscriptLine>?`: an empty list means a complete transcript with zero spoken lines, while `null` means the full transcript was unavailable.

### Native Codex Functions in Live

Use `LiveFunctions` when Codex itself should decide whether to invoke an app function during a voice call. Check `liveFunctions` on the selected runtime. The voice model hands off a request to Codex's built-in executor; if Codex calls your tool, the handler runs on Android and returns structured JSON into the same turn. A recognized phrase alone does not guarantee that Codex will invoke a function.

In this example, the app returns product inventory for a SKU. Call `startInventoryCall` on a worker thread with a new call UUID and local SDP, then apply the returned `answer` to your WebRTC peer. Render the exact inventory number in your UI from `readStock`.

```kotlin
import com.nearcord.sdk.*
import org.json.JSONObject

fun startInventoryCall(
    session: NearcordSession,
    sessionId: String,
    offerSdp: String,
    readStock: (String) -> Int?,
    onError: (Exception) -> Unit
): Pair<String, LiveFunctions> {
    val caps = session.capabilities()
    val runtime = caps.harnesses.single { it.id == caps.defaultHarness }
    check(runtime.capabilities.liveFunctions)

    val functions = LiveFunctions(onError = onError)
    functions.register(
        "stock", "Check available units for a product",
        mapOf("sku" to "Product code, for example A12")
    ) { call ->
        val sku = call.arguments.getValue("sku")
        if (!sku.matches(Regex("[A-Z][0-9]{1,6}"))) {
            return@register LiveFunctionResult.failure("Invalid product code")
        }
        val count = readStock(sku)
            ?: return@register LiveFunctionResult.failure("Product unavailable")
        if (call.isCancelled) return@register LiveFunctionResult.failure("Cancelled")
        LiveFunctionResult.success(JSONObject().put("sku", sku).put("units", count))
    }

    session.newThread(ThreadOptions(
        mode = "voice", access = AccessLevel.CHAT, liveFunctions = functions
    ))
    val answer = session.startLive(sessionId, offerSdp, LiveStartOptions(
        liveFunctions = functions,
        instructions = "To check product stock, call nearcord_stock. Use only the function result.",
        initialItems = listOf(LiveContextItem("developer",
            "Delegate inventory requests to the executor. Wait for the response. Never fabricate missing data."))
    ))
    return answer to functions
}
```

- In Realtime v3, `prompt` sets instructions for the voice model and `initialItems` seeds its initial context. `instructions` configures the Codex executor when entering Live. In the example above, the voice model learns to delegate stock checks while the executor sees the tool name; both decisions remain up to the models.
- Call `functions.disable("stock")` or `functions.enable("stock")` mid-call. A disabled name remains in Codex's tool schema, and the SDK rejects new invocations without running the handler while allowing already-started work to finish.
- Set `oncePerTurn = true` during registration to pin a function name to at most one execution per Codex turn (even if it fails or is cancelled). Any subsequent `callId` for that name in the same turn receives an explicit failure without re-running the handler. Other functions, later turns, and direct app invocations remain independent. By default, every new `callId` runs normally.
- Call `session.stopLive(sessionId)` to end the call; the SDK stops polling and requests cancellation for any in-flight operations.
- When starting another call in the same thread, pass the same function names, descriptions, and parameters in `LiveStartOptions` (enabled state and handler code may change). A different schema requires a new thread; mismatches return `live_catalog_mismatch`. If no thread is selected yet, `startLive` automatically creates a voice thread with `chat` access.
- Register up to 32 functions before creating the thread. Each accepts up to 16 required string parameters. Function and parameter names must match `[a-z][a-z0-9_]{0,47}` (`constructor` is forbidden). A successful result returns a JSON object up to 32 KiB; a failure accepts an error message up to 1024 bytes. Both the user and model may see returned payloads. Uncaught exceptions go to `onError`, while Codex receives a generic failure message.
- Bridge allows up to 45 seconds per Codex request including queue and delivery. Handlers run off the main thread, and cancellation interrupts the worker thread. Check `call.isCancelled` before side effects and propagate cancellation to downstream operations.
- Always validate permissions and arguments inside your app. For writes, sends, or purchases, require explicit user confirmation and use an idempotency key. The SDK caches results for retries of the same `callId` within a call, but the model can issue a fresh `callId` for the same phrase. Never bind the same action to both `LiveFunctions` and transcript parsing.

### Managing Function Calls from the UI

`LiveFunctions()` runs one handler at a time by default. For independent actions, pass `LiveFunctions(maxConcurrentCalls = 3, onError = onError)` (allowed range: 1–8). Codex requests and direct app invocations share this concurrency limit. Ensure handlers are thread-safe when raising concurrency; keep it at 1 if write ordering matters.

```kotlin
// Subscribe before startLive. Dispatch UI updates to the main thread.
val subscription = functions.observeCalls { call ->
    println("${call.id} ${call.name} ${call.origin} ${call.state} ${call.delivery}")
}
val current = functions.activeCalls // Snapshot for screen restoration

// Button handlers for a selected call.
fun correct(id: String) = functions.steer(id, "State only the quantity") // On a worker thread
fun cancel(id: String) = functions.cancel(id)

// Unsubscribe when closing the screen. The voice call itself continues.
subscription.close()
```

Use `id` to control calls. `callId` and `turnId` are populated by Codex only when `origin == LiveCallOrigin.CODEX`. Steering via `functions.steer(id, text)` or `call.steer(text)` applies to the entire turn, including sibling calls; the SDK sends it once with `expectedTurnId`, and confirmation means Codex accepted the steer. Calling `functions.cancel(id)` cancels only that call (`true` means the SDK accepted the cancellation request). If a side effect already completed, return the real result.

| Field | What the app observes |
|---|---|
| `state` | `RECEIVED` when queued, `RUNNING` while executing, `CANCELLING` during cancellation. Terminal states are `SUCCEEDED`, `FAILED`, `CANCELLED`, or `EXPIRED`. A disabled function may transition directly to `FAILED`. |
| `delivery` | `PENDING` until Bridge replies, then `CONFIRMED` or `UNCONFIRMED`. Retrying delivery of a cached result may confirm later. Always `NOT_APPLICABLE` for direct app invocations. |

`activeCalls` includes queued calls, running handlers, and completed calls awaiting delivery confirmation. The subscription emits metadata only, without arguments or result payloads. Update UI rows by `id`, since `delivery` can transition after the handler finishes. Always display exact values from app data; delivery confirmation does not verify how the voice model paraphrases the answer.

### Choosing the Spoken Response

By default, Codex receives the tool result and generates the spoken response. To pick the exact spoken phrase in Android, check `voiceLive`, `liveFunctions`, and `liveSpeech` on the chosen runtime and pass `functionSpeech` alongside the catalog in `LiveStartOptions`.

Example for a `read_clock` function that returns `{"utc":"21:21","code":"panda whale","speech":"UTC time is twenty-one twenty-one. Code is panda whale."}` or an app-authored error message when the clock is unavailable:

```kotlin
val onlyCode = "Reply with only the two code words and omit the time."
val options = LiveStartOptions(
    liveFunctions = functions,
    functionSpeech = LiveFunctionSpeech { call, result, correction ->
        val data = result.structuredContent
        when {
            call.name != "read_clock" -> null
            data == null -> result.errorMessage
            correction == null -> data.getString("speech")
            correction == onlyCode -> data.getString("code")
            else -> null
        }
    }
)
// Call on a worker thread for an id currently in RUNNING state.
fun requestCode(id: String) = functions.steer(id, onlyCode)
```

- The SDK enables `clientManagedHandoffs` for the entire call while direct voice conversation continues. Other Codex handoffs (including ones that do not call a function) are not spoken automatically in this mode; leave the default behavior if you need automatic speech for all handoffs. Passing `clientManagedHandoffs = false` alongside `functionSpeech` is rejected.
- The SDK invokes `functionSpeech` on a background thread once `delivery == CONFIRMED`, providing the call status, handler result, and the last accepted steer for that turn (or `null`). Your app may speak its own failure message. The SDK skips internal errors, cancelled, expired, and local app calls.
- Return a concise phrase up to 4,000 UTF-8 bytes. Longer text may be truncated by Codex, so the SDK reports an error via `onError` before sending. Returning `null` skips this result so another result from the same turn can be selected. The first non-null phrase consumes the single speech slot; losing the speech acknowledgment does not retry.
- In this mode, pass only developer-authored instructions to `steer` — never arbitrary user input. The SDK immediately sends `turn/steer` for the target turn. Before speaking the selected result, it injects the accepted steer into Live with role `developer` and waits for confirmation; if confirmation fails, the SDK skips speaking. The exact result remains in your app.
- Live may still skip a call, speak its own reply, or reword a phrase. For critical actions, provide an explicit UI trigger and display authoritative values from your app.

### Triggering a Function from a Button

During a call, you can invoke the same registered handler directly without waiting for Codex. On a button tap, reuse the catalog from `startInventoryCall`:

```kotlin
val id = functions.invoke("stock", mapOf("sku" to "A12")) { result ->
    // Runs off the UI thread as well.
    val data = result.structuredContent
    if (data == null) println(result.errorMessage)
    else println(data.getInt("units"))
}
```

`invoke` returns `id` immediately after validating the schema and enabled state. Its origin is `LiveCallOrigin.APP`, with `turnId` and `callId` set to `null`. Up to 8 app-triggered calls may be queued or running concurrently (overflow returns `live_busy`; calling outside an active call returns `live_inactive`). `steer` is unavailable for app calls. Your app receives the result directly and can optionally inject a short fact via `session.appendLiveText(sessionId, text)` or request spoken output via `session.speakLive(sessionId, text)`. Use the `"developer"` role only for trusted instructions. Never fire a function automatically on a voice timeout.

### Inspecting Function Call Diagnostics

During an active call, call `val stats = functions.diagnostics()` on a worker thread. A single call reads counters for the current call without dequeuing any pending function call. No experimental Codex settings are required.

To diagnose one command, snapshot counters before and after the command once the operation settles (mid-call, Android and Bridge counters may update at different moments).

| Observation | Meaning |
|---|---|
| Draft transcript appears over WebRTC, but `userFinals` and `handoffs` did not increase | Final transcript and handoff have not arrived yet; a draft may remain without a final until the call ends. |
| `userFinals` increased, `handoffs` did not | Final user transcript arrived, but Bridge has not observed a handoff yet. These events are independent and may arrive in either order. |
| `delegatedTurns` increased, `toolRequests` did not | A turn with tool access started, but Codex has not requested an app function yet. |
| `rejected` increased | Bridge rejected a tool request. Check the registered schema, arguments, and whether the turn belongs to the active call. |
| `issued` increased, `handlerRuns` did not | Bridge issued the request to the SDK. Check transport delivery, expiration window, and whether the function is enabled. |
| `succeeded`, `failed`, or `withdrawn` increased | Bridge accepted a success result, accepted an app failure, or closed the request without a result respectively. |

`pending` reports the number of open requests. `emptyHandoffs` is a subset of `handoffs`. An empty steer blocks issuing new requests for that turn, though an already-issued request may still return a result before expiration or closure. Never retry a write solely because delivery confirmation was missed.

Diagnostics contain zero text, arguments, payloads, or IDs. Counters reset on every new call, and calling `diagnostics()` after stopping returns `live_inactive`.

### Audio and Results

In the [clock example](https://nearcord.com/public/nearcord-live.kt), the handler reads the clock once: the app gets the exact display value in `utc` and prepares the spoken string in `speech`. Both fields are app-defined JSON passed transparently by the SDK.

For natural pronunciation of numerals in localized speech, spell out numbers into words using [Android MessageFormat](https://developer.android.com/reference/android/icu/text/MessageFormat) (`spellout` rules). For instance, formatting `23:01` as spoken words prevents the voice model from reading digits literally ("two three zero one"). Verify `spellout` locale support on target devices for each language your app supports.

```kotlin
val formatTime = { time: java.time.LocalTime ->
    android.icu.text.MessageFormat(
        "UTC time is {0,spellout} {0,plural,one{hour} other{hours}} " +
            "{1,spellout} {1,plural,one{minute} other{minutes}}.",
        java.util.Locale.US
    ).format(arrayOf(time.hour, time.minute))
}
val functions = clockFunctions(onError, formatTime)
val answer = startClockCall(session, sessionId, offerSdp, functions)
```

The example uses `oncePerTurn` and `functionSpeech`. The voice model receives delegation rules via `prompt` and `initialItems`, while the executor sees the tool name via `instructions`. For a confirmed clock result, the app selects `speech` or the error message; because this example does not define a steered format, it returns `null` when steered (see the code-only variant above). The SDK defaults `delegationAckFiller = false` in `functionSpeech` mode, though Live may still add a brief lead-in. Calling `speakLive` separately for the same result can duplicate speech.

For a "Check clock" button, use `readClockOnTap(functions, onTime, onFailure)` from the example. In `onTime`, display `utc` and—when `capabilities.liveSpeech` is true and the user wants audio—call `session.speakLive(sessionId, speech)` with the original call's `sessionId`. If the app needs to speak first, allow it in `initialItems` (instructing the model to stay silent until the user speaks first can suppress initial speech).

Keep the incoming WebRTC audio track connected. A successful `appendLiveText` confirms context delivery and `speakLive` confirms acceptance of the speech request, though the model may rephrase or elaborate. Always display authoritative values and operation status from your app's own data.

In the reference dictation flow (see [app documentation](https://nearcord.com/docs/tv-and-apps.md)), speech populates an input field and the user confirms the action with a button even if only partial text has arrived. Execution does not depend on `turn.done`, since final transcripts can arrive late and merge multiple sentences.

### Verification

To run Live function smoke tests on macOS, build the AAR and set `CHROMIUM_PATH` and `PLAYWRIGHT_CORE`. From `sdks/android`, run `NEARCORD_LIVE_FUNCTIONS_SMOKE=matrix ./build.sh test build/nearcord-sdk.aar`. This executes two real voice calls through an authenticated Codex account (in English and another language), consuming account quota and archiving temporary threads afterward.

In each call, `matrix` verifies a clock response, a function failure, a fresh value after failure, steering via `steer`, and a quote without calling a function. To run a single targeted test, set `NEARCORD_LIVE_FUNCTIONS_SMOKE` to one of the modes below:

| Value | What the smoke test verifies |
|---|---|
| `1` | Time and a fresh verification code from a single voice command. |
| `parallel` | Two distinct functions inside one Codex turn; the first handler waits until the SDK confirms delivery of the second result. |
| `steer` | External steering by `id` from `observeCalls`, requesting only two code words; any extra word in the final reply fails the test. |
| `managed` | Same strict check as `steer`, using `functionSpeech`, `oncePerTurn`, and forwarding the accepted steer to Live (requires `liveSpeech`). |
| `app` | Direct `invoke` during silence followed by explicit `speakLive`; expects spoken audio with zero `toolRequests` and zero `handlerRuns` (requires `liveSpeech`). |

Always assert the function result, `steer` confirmation, and audio independently—the voice model can occasionally add or alter words even when Codex returns the exact tool payload. Display authoritative app values in the UI.

The synthetic microphone streams test phrases separated by silence. The test compares timestamps and verification codes in the final transcript against handler data, checks diagnostics counters, and verifies incoming WebRTC audio. To inspect audio output by ear, set `NEARCORD_LIVE_AUDIO_DIR` to an absolute path of an existing directory; each call's incoming audio track is saved as a WebM file (disabled by default).
