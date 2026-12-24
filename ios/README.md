# NearcordSDK for iOS & macOS

Native Swift 6 SDK (`iOS 16+`, `macOS 13+`) with **Post-Quantum End-to-End Encryption** (`X25519 + ML-KEM-768`, `Ed25519 + ML-DSA-65`, `ChaCha20-Poly1305`) for connecting Apple apps to a local **Nearcord Desktop Bridge** and Codex harness over LAN (Bonjour) or Zero-Knowledge Relay v2.

Threads and workspace artifacts stay on the user's computer. The SDK handles pairing, LAN/Relay routing, encryption, RPC framing, and event streaming; your app provides the SAS confirmation UI, prompts, chat UI, and WebRTC audio path for Live voice.

Shared Android and Swift capabilities include pairing, chat, voice, interactive approvals, and workspace files. The native `GameStream` (`NCST2`) receiver is Android TV–only.

- **Documentation & Cookbook:** https://nearcord.com/docs#ios-quickstart
- **Downloads & Status:** https://nearcord.com/download
- **AI Agent Integration Skill (`SKILL.md`):** https://nearcord.com/skill.md
- **Formal Security Verification:** https://nearcord.com/verification

## Installation

Add the package through **Swift Package Manager** in Xcode (**File → Add Package Dependencies…**) using:

```text
https://github.com/verycode-lab/nearcord-ios.git
```

Or add the dependency in `Package.swift`:

```swift
dependencies: [
    .package(url: "https://github.com/verycode-lab/nearcord-ios.git", from: "0.1.1"),
],
targets: [
    .target(
        name: "MyApp",
        dependencies: [
            .product(name: "NearcordSDK", package: "nearcord-ios"),
        ]
    ),
]
```

The package bundles an Apple-signed `NearcordProto.xcframework` for iPhone (`ios-arm64`), iOS Simulator (`arm64`/`x86_64`), and macOS (`arm64`) with zero external Swift dependencies.

SwiftPM verifies the downloaded ZIP's SHA-256 against the `checksum` pinned in `Package.swift`. Release builds additionally verify the publisher signature before and after archiving.

Use a stable registered `appId` and a QR-independent trusted Relay configuration. The `X-Nearcord-Bundle` header is automatically populated from your app's bundle identifier.

### Required `Info.plist` keys for LAN & Bonjour

Add both keys inside the root `<dict>` of your **app target's `Info.plist`**. iOS displays `NSLocalNetworkUsageDescription` when first requesting local network permission, and `NSBonjourServices` declares the service type discovered by the SDK. [Apple Technical Note TN3179](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy)

```xml
<key>NSLocalNetworkUsageDescription</key>
<string>This app discovers your computer running Nearcord on the local network to connect directly.</string>
<key>NSBonjourServices</key>
<array>
    <string>_nearcord._tcp</string>
</array>
```

### Privacy Manifest & App Privacy

SwiftPM embeds `PrivacyInfo.xcprivacy` inside the SDK resource bundle:
- `C617.1` covers reading executable file size metadata during Rust stack symbolization.
- `35F9.1` covers local RPC timeouts and reconnect intervals. ([Apple Required Reason APIs](https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacyaccessedapitypes/nsprivacyaccessedapitype))

For cloud Relay usage, the SDK manifest declares **Device ID** (`Linked = false`, `Tracking = false`, purpose: **App Functionality**). In `X-Nearcord-Device`, the SDK sends a hash derived from `appId` and the installation's public key. For registered apps, Control stores this hash per billing period solely to count active installations and enforce quotas.

When completing **App Privacy** in App Store Connect, reflect your actual transport path: if your app operates strictly over LAN without `RelayAppCredentials` and all connections go directly to a local Bridge, `X-Nearcord-Device` only reaches the user's own Bridge and never reaches Nearcord servers. With `relayCredentials: nil`, the SDK can still fall back to a Relay if a Relay URL is configured. ([Apple App Privacy Details](https://developer.apple.com/app-store/app-privacy-details/))

### Export Compliance

`NearcordProto.xcframework` includes a Rust end-to-end encryption implementation (`X25519`, `ML-KEM-768`, `Ed25519`, `ML-DSA-65`, and `ChaCha20-Poly1305`). When uploading builds to TestFlight or the App Store, complete the **Export Compliance** questionnaire in App Store Connect based on this library, your app's purpose, and target countries, and set `ITSAppUsesNonExemptEncryption` in your app's `Info.plist` accordingly. `NO` applies only when all encryption used by your app qualifies for an exemption. [App Store Connect Export Compliance](https://developer.apple.com/help/app-store-connect/manage-app-information/overview-of-export-compliance/) · [Apple `ITSAppUsesNonExemptEncryption` reference](https://developer.apple.com/documentation/bundleresources/information-property-list/itsappusesnonexemptencryption)

## First Chat in SwiftUI

This model restores an existing pairing or accepts a QR v4 invitation / 9-digit pairing code. Show `sas` alongside instructions to verify the 6 digits on the user's computer; approval happens on the desktop. `onSas` should return after displaying the code so the SDK can proceed with the pairing request.

```swift
import SwiftUI
import NearcordSDK

@MainActor
final class ChatModel: ObservableObject {
    @Published var sas = ""
    @Published var answer = ""
    private var session: NearcordSession?
    private var threadId: String?

    func connect(input: String, credentials: RelayAppCredentials?) async throws {
        let appId = "com.studio.reader"
        let client: NearcordSession
        if let saved = try await NearcordSession.restore(appId: appId, relayCredentials: credentials) {
            switch try await saved.verifyPairing() {
            case .connected: client = saved
            case .offline:
                session = saved
                throw NearcordError("bridge_offline")
            case .revoked: throw NearcordError("pairing_revoked")
            }
        } else {
            let display: @Sendable (String) async -> Void = { [weak self] value in
                await MainActor.run { self?.sas = value }
            }
            if input.hasPrefix("nearcord://pair?") {
                client = try await NearcordSession.pair(
                    invitation: input,
                    appId: appId,
                    projectName: "Reader",
                    access: .workspace,
                    relayCredentials: credentials,
                    onSas: display
                )
            } else {
                client = try await NearcordSession.pairCode(
                    input,
                    appId: appId,
                    projectName: "Reader",
                    access: .workspace,
                    relayCredentials: credentials,
                    onSas: display
                )
            }
        }
        session = client
        threadId = try await client.newThread(ThreadOptions(title: "First chat", access: .workspace))
        sas = ""
    }

    func send(_ text: String) async throws {
        guard let session, let threadId else { return }
        answer = ""
        let (deltas, sink) = AsyncStream<String>.makeStream()
        let render = Task { for await token in deltas { answer += token } }
        defer { sink.finish() }
        do {
            let reply = try await session.send(
                threadId: threadId,
                text: text,
                onDelta: { sink.yield($0) }
            )
            sink.finish()
            await render.value
            answer = reply
        } catch {
            sink.finish()
            await render.value
            throw error
        }
    }
}
```

Pairings are persisted in Keychain with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` under separate records per `appId`. `detach()` closes the transport while keeping the pairing for `restore`. `disconnect()` removes the local grant and requests revocation on the Bridge. `NearcordSession.forget(appId:)` also clears corrupted entries. The installation's persistent identity survives re-pairing. For isolated tests, pass a shared `InMemoryPairingStore` instance to both `pair` and `restore`.

QR v4 pins the combined Ed25519 + ML-DSA-65 Bridge key fingerprint. The SDK verifies this pin before sending a token or re-pairing with the same Bridge; a pin mismatch halts reconnection. During re-pairing, the SDK writes the new grant to Keychain before confirming on the Bridge; custom stores must atomically verify the expected `grantId` on write (and only insert when empty if `expecting: nil`).

On `.offline`, keep the restored session open. While the app runs, the SDK retries with 2–60 s backoff and uses Bonjour to rediscover changed LAN endpoints, authenticating them against the pinned Bridge key. If Keychain is temporarily unavailable after reboot, retry after first unlock. Only return to pairing when no pairing exists or `.revoked` is confirmed; transient network drops and WebSocket `4403` never erase a saved grant.

## Operations Reference

| Task | API |
| --- | --- |
| Discover runtime capabilities | `capabilities()` (including `liveSpeech` and `liveFunctions`), `modelCatalog(harnessId:)`, `listProjects`, `collaborationModes`, `skills`. Take harness, model, and effort IDs from desktop responses. |
| Request and check access | `requestAccess(_:onSas:)`, `grantedAccess`, `AccessLevel.permits(_:)`. Pass an `onSas` handler when upgrading access. Set per-thread access in `ThreadOptions.access` and read existing thread access via `history(threadId:).access`. |
| Resume chats and background threads | `listChats(cursor:harnessId:)`, `openChat(_:)`, `history(threadId:cursor:)`, `newBackgroundThread(_:)` (creates a thread without changing `currentThreadId`, even during Live voice); manage threads with `renameChat`, `archiveChat`, and `openOnComputer`. |
| Attachments and structured JSON | `SendOptions(attachments:outputSchema:)`, `try Attachment.pdf(data, filename: "report.pdf")`, and `Attachment(mediaType:bytes:filename:)`. Up to 4 attachments / 8 MiB total per turn: single PDF up to 8 MiB, image/audio up to 4 MiB, text/JSON/CSV up to 256 KiB. Codex extracts up to 256 KiB text from PDFs up to 512 pages; scans require an image-capable model and count toward the 4-image limit. Fetch generated images with `readImage`. |
| Workspace artifacts | `.workspace` reads the isolated thread directory; `.fullAgent` uses the project working directory. `listWorkspaceFiles` returns paths, sizes, and `truncated`. `readWorkspaceFile` verifies SHA-256 (`0...8 MiB`); `readWorkspaceFileIfChanged` returns `nil` when unchanged. |
| Agentic and concurrent turns | `send`, `startTurn` (`TurnHandle`: up to 4 concurrent turns on distinct threads with independent `result()` and `cancel()`), `steerTurn`, `compactThread`, `startReview`; `onEvent` delivers typed `TurnEvent` values and `.raw(method:payload:)`. |
| Interactive approvals | `pendingInteractions(threadId:id:)` recovers pending requests after disconnects and pages large details. Send user decisions with `respondInteraction(threadId:id:response:)`. In `.permissions`, `strictAutoReview: true` requires reviewing every subsequent command in the turn. Explicit empty `availableDecisions` is preserved. |
| Cancellation | `Task.cancel()`, `handle.cancel()`, `cancelCurrentTurn()`. For a Stop button, capture `await session.captureCurrentTurnCancellation()` and call `await handle?.cancel()` later. With concurrent turns, `cancelCurrentTurn()` targets `currentThreadId`. After app restart, cancel a background review by thread ID via `try await session.cancelReview(threadId: id)`. |

Access levels: `.chat` provides chat, attachments, and voice (when supported by the runtime); `.workspace` adds isolated thread files; `.fullAgent` uses local agent capabilities with interactive approvals. Both installation access and per-harness capabilities are enforced by the Bridge.

Observe transport state with `for await state in await session.observeConnection()`. `pairingProof()` returns the SAS and 32-byte handshake transcript. Across Relay reconnects, the SDK resumes in-flight requests on the same tunnel while the Relay retains the session, or opens a fresh tunnel on `4410 session_expired`. Switching between LAN and Relay preserves the pairing and `threadId`. After a LAN socket loss or Relay session expiry, inspect started turns via `history` and `pendingInteractions` rather than blindly re-sending user mutations.

`NearcordError` exposes `code`, `httpStatus`, `wsCode`, and `mediaType` (for example, `file_too_large` with HTTP `413`, `thread_busy` with HTTP `409`, or `bridge_offline` with WebSocket `4404`). A non-nil `httpStatus` confirms a terminal response from the Bridge.

## Live Voice and Client Functions (`LiveFunctions`)

Your app manages the WebRTC peer connection, audio-only SDP offer, remote track playback, and microphone state. The SDK handles signaling, `speakLive` spoken prompts, client tool execution via `LiveFunctions`, and transcript retrieval.

```swift
let functions = try LiveFunctions(maxConcurrentCalls: 2)
try functions.register(
    name: "mark_sold_out",
    description: "Marks a menu item as sold out on the storefront display",
    parameters: ["item_id": "Menu item identifier"]
) { call in
    let itemId = call.arguments["item_id"] ?? ""
    return try .success(["item_id": .string(itemId), "applied": .bool(true)])
}

// Declare the function catalog when creating the thread (immutable for existing threads).
_ = try await session.newThread(ThreadOptions(mode: "voice", access: .chat, liveFunctions: functions))
let sessionId = UUID().uuidString.lowercased()
let sdp = try await session.startLive(
    sessionId: sessionId,
    offerSdp: offerSdp,
    options: LiveStartOptions(
        instructions: "You are a cafe storefront voice controller.",
        clientManagedHandoffs: true,
        liveFunctions: functions,
        functionSpeech: { call, result, _ in
            guard call.name == "mark_sold_out", result.success else { return nil }
            return "Marked as sold out on the storefront screen."
        }
    )
)
// Apply `sdp` as the remote answer on your WebRTC peer connection.
try await session.speakLive(sessionId: sessionId, text: "The storefront menu has been updated.")
let transcripts = try await session.stopLive(sessionId: sessionId)
```

For SwiftUI Previews and App Store Review Demo Mode, construct `MockNearcordSession(access: .workspace, reply: "Done", workspaceFiles: ["index.html": Data("<html></html>".utf8)])` and pass its `.session` into your app. The mock supports live file updates (`setWorkspaceFile`), simulated function calls (`enqueueLiveFunctionCall`), `spokenLivePhrases` recording, and exercises the full public API in memory.

Pass the same `LiveFunctions` catalog to `newThread` and `startLive` when mocking Live voice without a microphone or network audio. Pass `liveAnswerSDP: nil` to test voice-unavailable fallback. Pass `threadId` to `setWorkspaceFile` to update a single thread, or omit it to update both the default template and existing thread workspaces.

For `outputSchema` turns, provide a `turnHandler` accepting `MockTurnRequest` (which carries text, attachments, schema, turn options, and any `interactionResponses` from `enqueueInteraction`). Without a handler, structured requests fail with `mock_fixture_required`:

```swift
let demo = MockNearcordSession(access: .workspace, turnHandler: { request in
    if request.outputSchema != nil {
        return MockTurnOutcome(reply: #"{"title":"Menu"}"#)
    }
    return MockTurnOutcome(reply: "Done")
})
```

In `MockTurnOutcome`, pass Bridge event payloads in `events` and per-thread file mutations in `updatedFiles` / `deletedPaths`. With `backgroundReviews: true`, reviews remain active until `await demo.finishReview(threadId: threadId, turnId: turnId)`, cancellation, or revocation (stale review IDs return `false`).

## Building & Testing

Run from the package checkout on Apple Silicon macOS with Xcode 16+ / Swift 6:

```sh
swift test
xcodebuild -scheme NearcordSDK -destination 'generic/platform=iOS' build
xcodebuild -scheme NearcordSDK -destination 'generic/platform=iOS Simulator' build
```

The Swift test suite (including `ParityTests.swift`) verifies wire spec §6.1 test vectors and commit-reveal through the C ABI, local PQ WebSocket handshakes, upload ACK windows, disconnect recovery, large chunked Codex events, QR and 9-digit pairing, interactive approvals, concurrent `TurnHandle`, `newBackgroundThread`, `LiveFunctions` (`oncePerTurn`, `callId` idempotency, concurrency limits `1...8`, `remainingMs` deadlines, `speakLive`), and workspace SHA-256 integrity.

## License

MIT — Copyright (c) 2026 Verycode Lab, SAS.
