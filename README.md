# Nearcord Official SDKs (v0.1.1)

Native Android and Swift clients use local Wi-Fi or Relay v2. Browsers use Relay v2. A Node.js host can enable direct LAN with NodeLanAdapter. Only Android TV supports game streaming.

- **Documentation & Cookbook:** https://nearcord.com/docs
- **Downloads & Status:** https://nearcord.com/download
- **AI Agent Skill (`SKILL.md`):** https://nearcord.com/skill.md
- **Formal Security Verification:** https://nearcord.com/verification

## Quick Install

### TypeScript / Web / Node 22+ / Bun (`js/`)
```sh
npm install @nearcord/sdk
```

### Android & Android TV (`android/`, Kotlin API 26+)
```kotlin
// app/build.gradle.kts (with mavenCentral() in repositories)
dependencies {
    implementation("com.nearcord:sdk:0.1.1")
}
```

### iOS & macOS (`ios/`, Swift 6, iOS 16+ / macOS 13+)
```swift
.package(url: "https://github.com/verycode-lab/nearcord-ios.git", from: "0.1.1")
```

## Building this checkout

- In `js/`, run `npm ci` and `npm run check` with Node.js 22+. The SDK ships a verified WASM module.
- In `android/`, run `./build.sh aar` with JDK 21, Kotlin 2.1.21 and Android SDK 35. The mirror contains JNI libraries for three ABIs. The Maven dependency includes Kotlin stdlib. For a bare AAR add `org.jetbrains.kotlin:kotlin-stdlib:2.1.21` to the app.
- In `ios/`, use Swift Package Manager with the versioned XCFramework and its SHA-256 checksum. The Mac slice is arm64.

## License
MIT — Copyright (c) 2026 Verycode Lab, SAS.
