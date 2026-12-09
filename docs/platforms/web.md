# Web (`src/web.ts`)

## Files

- `src/web.ts`: `CapacitorLlamaWeb` on `@wllama/wllama`, pinned to exactly `4.0.0`, the same version as
  `@wllama/wllama-compat`.

## Rules

- With `n_probs > 0` the raw completion runs in masked post-sampling mode and ignores sampling params and
  `logit_bias` ([ADR 0003](../adr/0003-masked-post-sampling-probabilities-on-web.md)); keep that until wllama
  serializes non-UTF-8 pieces.
- Build `detokenize` / `getVocab` from `tokenize(ids, { withPieces: true })`.
- On a failure after `new Wllama(...)`, `exit()` the instance.
- Bump `@wllama/wllama` and `@wllama/wllama-compat` together to the same exact version.
- Context lifecycle (contract in the root `AGENTS.md`; `electron/src/index.ts` uses the same mechanism):
  - `initContext` checks `wllamas[id]` and `pendingInits` before its first `await`; a failed load frees everything.
  - `releaseContext` aborts the pending completion (it resolves with its partial result, C10), unregisters, then
    frees (`wllama.exit()`); concurrent releases share `pendingReleases`; `releaseAllContexts` also awaits
    `releasesInFlight`.
  - On an initializing id, `releaseContext` frees the id and aborts the load before its first `await`; the load
    checks the signal after its last `await`, before registering.
  - One completion per context; register its abort controller (`completionAbortControllers`) synchronously in
    `completion`.

## Verify

- `yarn verify:web` (= `yarn build`), plus the root lint and typecheck.
- Conformance page green on web: `summary.failedUnexpected` empty and sequence p95 ≤ 300 ms single-threaded.

## Gotchas

- wllama's own `detokenize` crashes on non-UTF-8 pieces (the reason for the `tokenize`-based rule above).

## Example app

- `yarn build` at the root, then `cd example-app && yarn start` (Vite). The model field takes a GGUF URL.

## See also

- [ADR 0001](../adr/0001-web-backend-wllama-4.md) (wllama 4, `wasmPaths`, model loading),
  [ADR 0003](../adr/0003-masked-post-sampling-probabilities-on-web.md) (probabilities),
  [ADR 0004](../adr/0004-context-lifecycle.md) (lifecycle),
  [ADR 0002](../adr/0002-cross-platform-completion-contract.md) (completion contract).
- Follow-ups: [Web](../follow-ups.md#web), [Web and Electron](../follow-ups.md#web-and-electron).
