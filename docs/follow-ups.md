# Follow-ups

Open work left after the wllama 4 migration and the cross-platform completion contract
([ADR 0002](adr/0002-cross-platform-completion-contract.md)). The contract, its accepted exceptions and the known
native gaps are documented in the JSDoc of `completion` in `src/definitions.ts`.

## Native (Android/iOS; needs rebuilt native artifacts)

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
- A release during `initContext` waits for the whole model download; no cancel or timeout.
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

- Monorepo: truncate the prompt to fit `n_ctx` (C6 rejection is not reliable on Electron or mobile); copy
  `@wllama/wllama/esm/wasm/wllama.wasm` and `@wllama/wllama-compat/wasm/wllama.wasm` and pass
  `wasmPaths: { wasm, compatWasm }`.
- Release: review the PR, then `yarn release` as a breaking minor (e.g. `0.2.0`) for the web migration.
- Not started: a `scoreTokens` API.
