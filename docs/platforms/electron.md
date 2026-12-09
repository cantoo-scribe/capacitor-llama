# Electron (`electron/`)

## Files

- `electron/src/index.ts`: `ElectronLlama` on node-llama-cpp, built to `electron/dist/plugin.js`.
- `electron/setupCapacitorPlugins.js` (main process) and `electron/preload.js` (renderer): the shipped IPC bridge.

## Rules

- **Prototype = IPC surface.** The bridge exposes every method of `ElectronLlama.prototype` to the renderer, TS
  `private` included. Keep the prototype equal to `CapacitorLlamaPlugin`: helpers are module-level functions taking
  the plugin as first argument (`getContext(plugin, id)`), state lives in instance fields.
- **node-llama-cpp import.** At runtime, load it only through `loadNLC()`, which memoizes
  `Function('return import("node-llama-cpp")')()` (the bundle is CJS, the library ESM-only); use `import type`
  otherwise.
- **One `Llama` per process** (`getSharedLlama`): dispose models and contexts, never the `Llama`.
- **Context lifecycle** (contract in the root `AGENTS.md`; `src/web.ts` uses the same mechanism):
  - `initContext` checks `contexts[id]` and `pendingInits` before its first `await`; a failed load frees
    everything.
  - `releaseContext` aborts the pending completion (it resolves with its partial result, C10), unregisters, then
    frees (`performRelease`: context, then model); concurrent releases share `pendingReleases`;
    `releaseAllContexts` also awaits `releasesInFlight`.
  - On an initializing id, `releaseContext` frees the id and aborts the load before its first `await`; the load
    checks the signal after its last `await`, before registering.
  - One completion per context; register its abort controller (`completionAbortControllers`) synchronously in
    `completion`.
- **Bridge context ownership.** `setupCapacitorPlugins.js` records the context ids each `webContents` creates and
  releases them on reload/navigation, renderer crash and close. It relies on `releaseContext` unregistering a
  loaded context, or freeing an initializing id, before its first `await`: keep that ordering.

## Verify

- `yarn build-electron` builds the Electron plugin only; plus the root lint and both typechecks.
- Conformance page green on Electron (`summary.failedUnexpected` empty), in the example app below.

## Gotchas

- Renderers restart context ids at 0 after a reload, while the main process keeps the old contexts: hence the
  bridge's per-`webContents` release.

## Example app

- `yarn sync:electron` (in `example-app/`) rewrites tracked files and installs the **published** plugin. Follow
  `example-app/README.md`, section "Electron (testing this branch)": restore the files with `git checkout`, symlink
  `electron/node_modules/@cantoo/capacitor-llama` to the repo root, check Electron is `31.4.0`. Repeat after every
  sync; then `yarn open:electron`.
- The renderer loads a copy of the page in `example-app/electron/app`: after changing the page
  (`src/js/conformance.js`), run `yarn build && rm -rf electron/app && cp -R dist electron/app` in `example-app/`.
- Electron stays pinned to `31.4.0` in `example-app/electron/package.json` (Gatekeeper blocks 31.7.7); upgrade
  only to a build that passes Gatekeeper.
- The model field takes an absolute GGUF path (prefill: root `AGENTS.md`, `example-app/`).

## See also

- [ADR 0005](../adr/0005-electron-ipc-surface-and-bridge.md) (IPC surface, bridge, Electron pin),
  [ADR 0004](../adr/0004-context-lifecycle.md) (lifecycle, shared `Llama`),
  [ADR 0002](../adr/0002-cross-platform-completion-contract.md) (completion contract, Electron exceptions).
- Follow-ups: [Electron](../follow-ups.md#electron), [Web and Electron](../follow-ups.md#web-and-electron),
  [example-app](../follow-ups.md#example-app).
