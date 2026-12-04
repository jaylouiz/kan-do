# ADR 023: Apple Intelligence through a static Swift library built by `build.rs`

## Status

Accepted (#948, D1). The ADR number was taken as the next free one on `next` and may be renumbered at merge.

## Context

"Unterteilen" (#948) asks the on-device model of Apple Intelligence for a few small steps of a task. The model is reached through Apple's Foundation Models framework (macOS 26 and later), which has a Swift API only: no Objective-C classes, so the `objc2` route of ADR 022 cannot call it. The app is a Rust crate (Tauri), built by the release job on a GitHub `macos-15` runner and locally by `npm run next:install`; not every Xcode on those machines has the macOS 26 SDK.

## Decision

- **One Swift file, compiled by `src-tauri/build.rs`** into a static library (`swiftc -emit-library -static`) and linked into the app binary. It exports two C functions (`@_cdecl`): `kd_ai_availability` and `kd_ai_suggest`, which answers once through a C callback with a JSON array of titles or a fixed error name. Rust wraps them in the Tauri commands `ai_subtasks_available` and `ai_subtasks_suggest` (`src-tauri/src/apple_intelligence.rs`).
- **Never break a build**: `build.rs` compiles the Swift file only on macOS when the active SDK contains `FoundationModels.framework`, and sets `cfg(kd_foundation_models)`. Otherwise (another OS, an older Xcode, `KANDO_NO_APPLE_INTELLIGENCE=1`) the Rust module compiles a stub whose commands answer `unsupported` / `unavailable`, and the web side shows no action.
- **Never break a launch**: `FoundationModels` is weak-linked (autolink disabled, `-weak_framework`), and every use is behind `#available(macOS 26.0, *)`.
- **The prompt is per app language** (`de` or `en`): English instructions answered German titles in English and tripped the guardrail on harmless German titles on macOS 27.
- Nothing native writes a task: the web side adds the steps through its one sub task writer.

Rejected: a Swift helper binary bundled as a sidecar (a second binary to sign and notarize, a second build step; ADR 022 rejected it for the same reason), the `swift-rs` crate (a new build dependency for what a few `build.rs` lines do).

## Consequences

- Swift joins the desktop build toolchain (Xcode's `swiftc`, which the Tauri build already requires through the Xcode command line tools). The binary links the Swift runtime from `/usr/lib/swift` (`libswift_Concurrency` needs macOS 12 or later): the Swift library targets macOS 12, and `bundle.macOS.minimumSystemVersion` says 12.0 so macOS 11 refuses the app instead of crashing at launch (#990 hardening).
- A release built with an SDK older than macOS 26 ships without the feature, silently. The release job therefore selects the runner's newest Xcode 26 or later (`xcode-select`) and fails when none has FoundationModels (#990 hardening; the `macos-15` image defaults to Xcode 16.4).
- `cargo test --lib apple_intelligence` covers the pure parts; `-- --ignored` calls the real model on a Mac with Apple Intelligence switched on.
