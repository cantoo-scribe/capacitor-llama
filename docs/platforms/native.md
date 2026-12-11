# Native (Android, iOS)

Sections that differ per platform are split into **Shared** (both platforms), **Android** and **iOS**, keeping only
the parts with content; the other sections apply to both.

## Files

- **Shared**
  - `cpp/`: llama.cpp mirror plus llama.rn-derived `rn-*` wrappers shared by Android and iOS (see `cpp/README.md`).
  - `scripts/`: native builds (`build-android.sh`, `build-ios.sh`), llama.cpp sync (`bootstrap.sh`, `patches/`),
    artifact release (`gh-release.sh`).
- **Android**
  - `android/`: Java plugin (`CapacitorLlamaPlugin.java` → `CapacitorLlama.java` → `LlamaContext.java`) and JNI
    (`jni.cpp`).
  - `install/download-native-artifacts.js` (postinstall): downloads the prebuilt Android `jniLibs` from a GitHub
    release, checked against `install/native-artifacts.json`.
- **iOS**
  - `ios/Sources/CapacitorLlamaPlugin/`: Swift plugin → `CAPLlama.mm` → `LlamaContext.mm`.
  - `capllama.xcframework` comes from `CantooCapacitorLlama.podspec` (downloaded from the release).

## Rules

- **Shared**
  - Files in `cpp/` that mirror llama.cpp are synced by `scripts/bootstrap.sh` (symbols prefixed `LM_`/`lm_`); to
    patch one, edit it and add a patch under `scripts/patches/` so the next sync reapplies it.
  - Apps use prebuilt binaries: a change in `cpp/` or `android/src/main/jni*.cpp` takes effect only after
    `yarn buildLib:*` and a new artifact release, whose tag (`v0.0.4`) is hard-coded in
    `install/download-native-artifacts.js`, `scripts/gh-release.sh` (`VERSION`) and `CantooCapacitorLlama.podspec`.
- **iOS**
  - Swift and `CAPLlama.mm`/`LlamaContext.mm` are compiled by the app's pod, so they ship with the npm package (no
    artifact release).
  - Keep a change in `ios/Sources` minimal: without `yarn buildLib:ios` it cannot be built here (see Verify).

## Verify

- **Shared**: `yarn buildLib:android` (NDK), `yarn buildLib:ios` (Xcode) rebuild the native libraries from `cpp/`.
- **Android**: `yarn verify:android` (Gradle build + test).
- **iOS**: `yarn verify:ios` (xcodebuild) needs binary slices in the repo's `capllama.xcframework`, which has none
  unless you run `yarn buildLib:ios` first (apps get them from the `v0.0.4` release); the example app has no Pods
  either. Without them, for a change in `ios/Sources`:
  1. Run swiftlint (`yarn lint`). Install the binary first (`brew install swiftlint`): without it node-swiftlint
     exits 0 and skips Swift silently. Fix lint by hand: `yarn fmt` re-indents whole Swift files.
  2. Typecheck the Swift against the prebuilt Capacitor/Cordova xcframeworks of `capacitor-swift-pm` (`-F` to their
     simulator slices; stubs mirroring Capacitor and `CAPLlama.h` if those are unavailable):

     ```sh
     xcrun -sdk iphonesimulator swiftc -typecheck -target arm64-apple-ios14.0-simulator \
       -import-objc-header ios/Sources/CapacitorLlamaPlugin/CapacitorLlamaPlugin-Bridging-Header.h \
       -F <simulator slices> <Swift files>
     ```

  3. Typecheck the unchanged file too, to prove the setup.
  4. Real validation is Xcode on the example app (`yarn sync:ios`, `pod install`, xcframework from the release).

## Gotchas

- The context lifecycle of ADR 0004 is a web/Electron guarantee; native only rejects registered ids with
  `Context already exists` (gaps in follow-ups, Native).

## Example app

- In `example-app/`: `yarn sync:android|ios`, then `yarn open:android|ios`. The model field takes an absolute GGUF
  path (prefill: `.env.local`, see `example-app/README.md`).

## See also

- [ADR 0002](../adr/0002-cross-platform-completion-contract.md) (completion contract; native is the reference),
  [ADR 0004](../adr/0004-context-lifecycle.md) (context lifecycle).
- Follow-ups: [Native](../follow-ups.md#native-androidios-needs-rebuilt-native-artifacts).
