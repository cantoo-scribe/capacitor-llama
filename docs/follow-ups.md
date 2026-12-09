# Follow-ups

Open work left after the wllama 4 migration and the cross-platform completion contract
([ADR 0002](adr/0002-cross-platform-completion-contract.md)). The contract, its accepted exceptions and the known
native gaps are documented in the JSDoc of `completion` in `src/definitions.ts`.

## Native (Android/iOS; needs rebuilt native artifacts)

- A release during `initContext` is unsupported (a context is registered only once loaded): Android resolves
  without doing anything and the load registers its context later (leak); iOS throws "Context not found". Both
  have an `interruptLoad`: a loading placeholder in the registry would allow the web/Electron contract (cancel,
  id free at once, `Context released while loading`).
- **C5**: an empty prompt on a model without BOS (GPT-2) decodes zero tokens and samples undefined logits. Start
  from end-of-turn, else BOS, like web and Electron.
- **C6**: an over-long prompt is truncated with context shift or flagged `context_full` (`cpp/rn-completion.cpp`
  `loadPrompt`) instead of rejecting with "exceeds the available context size"; the conformance C6 check fails on
  mobile until then.
- **`content` after stop**: absent from the result after `stopCompletion` (C3/C10 expect `content === text`).
- **`n_probs` persistence**: a later call that omits `n_probs` keeps the previous value (C1 expects `[]`).
- **`n_predict: 0`** differs per platform: native evaluates the prompt only, Electron generates without limit,
  web (llama-server) generates one token. Decide the contract and align.
- Run the conformance page on Android/iOS (so far only web and Electron were gated); confirm that
  `stopCompletion()` targets the latest completion there.
- iOS: `CAPLlama.mm` signals errors with `@throw NSException` ("Context not found" in `completion`,
  `getFormattedChat`, `stopCompletion`, `tokenize`...; "Context is busy" in `completion`; the completion's
  `@catch` on the background queue rethrows after rejecting). Swift's `catch let error as NSException` never
  catches them (the compiler flags those `catch` blocks unreachable): the app crashes instead of rejecting, e.g.
  a new `completion` while the previous one still runs, or `stopCompletion` on an unknown id (no-op elsewhere).
  Fix: `@try/@catch` in `CAPLlama.mm` returning an error to the call, no rethrow. Compiled by the app's pod: no
  artifact release needed.
- iOS chat `completion` (`params.messages`): the force cast of the formatted prompt became a reject
  (`Invalid result format from CapacitorLlamaPlugin.getFormattedChat`, e.g. a Jinja prompt that is not valid
  UTF-8). Typechecked against the Capacitor 7 xcframework and run against stubs only, never on a device: validate
  a chat `completion` with `messages` on iOS in Xcode.

## Web

- Report upstream to wllama: `get_result` in `cpp/wllama-context.h` serializes with plain `dump()` (llama-server
  uses `error_handler_t::replace`), so non-UTF-8 pieces crash probabilities and `detokenize`. Once fixed, drop the
  masked mode ([ADR 0003](adr/0003-masked-post-sampling-probabilities-on-web.md)) and honour sampling params with
  `n_probs > 0`.
- `modelInfo.gpu` is always `false` and `nParams` is `0` (wllama reports neither the backend nor a parameter
  count).
- `model instanceof Blob` misses Blobs from another realm (iframe, worker); such a Blob is treated as a URL.
- Without probabilities, a held-back regular token whose text equals an EOG piece (e.g. `'frey'` in the French
  GGUF) is dropped if the completion is aborted right after it.
- wllama logs a harmless "Failed to cancel request" when a context is released during a completion.
- A release during `initContext` that lands between the end of the download and wllama creating its worker
  cannot stop the load: `exit()` does nothing yet, the load finishes, then the check before registering exits the
  instance (no leak, the release is just slower). An aborted download leaves no valid cache entry (wllama 4.0.0
  writes the final metadata only after a complete download; the partial file is resumed or re-fetched), checked by
  reading the code, not at runtime.
- Multi-threading needs COOP/COEP in the consuming app (`crossOriginIsolated`); all measurements so far are
  single-threaded.

## Electron

- Accepted contract exceptions, not fixed: C2 (post-sampler-chain probabilities), C6 (silent context shift), C9
  (no BOS, no special-token parsing), `tok_str` rendering.
- The raw path always requests `probabilities: true` from node-llama-cpp, building a full-vocab map per token even
  with `n_probs: 0`.
- `n_predict` 0 or negative is unbounded; combined with context shift, a completion without EOG never ends.
- The abort signal is not passed to `evaluateWithMetadata`: a stop takes effect at the next token.
- A completion that does not settle within 5 s after `releaseContext` rejects with `DisposedError`.
- The chat path returns no `completion_probabilities` (TODO in `runCompletion`).
- `getVocab` detokenizes every token on each call (not cached, unlike web).
- Bridge race: `event-remove-all-listeners` during a pending `addListener` leaves that handler untracked (guarded,
  never throws; the preload never sends that channel).
- Two windows alive at the same time collide on context ids (each `LlamaContext` counter starts at 0): the
  second window's `initContext` rejects with "Context already exists" and its `releaseContext` can release the
  other window's context. Pre-existing (main silently replaced the context and leaked its model); fixing it needs
  per-sender id translation in the bridge ([ADR 0005](adr/0005-electron-ipc-surface-and-bridge.md)).
- A release during `initContext` cannot interrupt the dynamic `import("node-llama-cpp")` nor the first
  `getLlama()` (the signal is checked after them), and node-llama-cpp aborts a context creation only before or
  after its native init: the release waits for those parts.
- The bridge releases a window's contexts on any main-frame `did-start-navigation`, including one that never
  commits (download, 204).
- RSS still grows ~10 MB per init/release cycle with VRAM freed; it also happens with plain node-llama-cpp
  (library-side), worth re-checking on upgrades.

## Web and Electron

- `onToken` events of a released context can carry an id later reused by a new context (direct plugin users
  only; `LlamaContext` never reuses ids).

## example-app

- `src/js/example.js` writes model output into `innerHTML` (example-only XSS).
- Prettier fails on `src/index.html`, `src/js/example.js` and `README.md` (root prettier ignores `example-app`).
- The Electron flow needs a manual `git checkout` and symlink after every `yarn sync:electron`
  (`example-app/README.md`); a script could do it.
- Electron is pinned to 31.4.0 because Gatekeeper blocks the official 31.7.7 build; upgrade only to a build that
  passes Gatekeeper.

## Consumer (cantoo-monorepo) and release

- `loadPredictionModel` in `llamaWordPrediction.ts` has no in-flight dedupe: each keystroke during the first load
  starts another `LlamaContext.from` with a new id, and all but the last leak. Fix: memoize the loading promise.
- Monorepo: truncate the prompt to fit `n_ctx` (C6 rejection is not reliable on Electron or mobile); copy
  `@wllama/wllama/esm/wasm/wllama.wasm` and `@wllama/wllama-compat/wasm/wllama.wasm` and pass
  `wasmPaths: { wasm, compatWasm }`.
- Release: `GITHUB_TOKEN=$(gh auth token) npm run release -- minor` (breaking minor, `0.2.0`) for the web
  migration (npm, not yarn: see [release.md](release.md)).
- Not started: a `scoreTokens` API.
