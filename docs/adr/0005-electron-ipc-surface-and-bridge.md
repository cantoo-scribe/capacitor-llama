# 0005. Electron IPC surface and event bridge

- Status: Accepted
- Date: 2026-12-08

## Context

On Electron the plugin (`ElectronLlama`, `electron/src/index.ts`, bundled to `electron/dist/plugin.js`) runs in
the main process. Consumers wire it with two files shipped by this package: `electron/setupCapacitorPlugins.js`
(main process, adapted from `@capacitor-community/electron`) and `electron/preload.js` (renderer). Both walk
`Object.getOwnPropertyNames(<class>.prototype)`: every prototype method becomes an `ipcMain.handle` channel and a
renderer function. TS `private` methods are still prototype methods, so helpers such as `rawCompletion`,
`loadContext`, `performRelease` or `getContext` were callable from any renderer.

Events go the other way: the preload sends `event-add-<Class>` once per event type, and the main side registered
a new plugin listener per message and never removed it (its `event-remove-…` path called a `removeListener` the
plugin does not have, and the preload never sent it). After a renderer reload (same `webContents`, preload runs
again) each `onToken` was delivered twice; after a window closed, every event threw "Object has been destroyed".

## Decision

- **Only the public plugin API on the prototype**: `addListener`, `removeAllListeners`, `completion`,
  `stopCompletion`, `initContext`, `releaseContext`, `releaseAllContexts`, `tokenize`, `detokenize`, `getVocab`.
  Helpers are module-level functions taking the plugin as first argument; state stays in public instance fields
  (not on the prototype, so not exposed). New helpers must follow the same rule.
- **One main-side listener per (`webContents` id, class, event type)** in `setupCapacitorPlugins.js`: a repeated
  `event-add` (reload) reuses it; the `PluginListenerHandle` is kept and `remove()`d when the `webContents` emits
  `destroyed`; the handler checks `sender.isDestroyed()` before sending. The dead `event-remove-<class>-<type>`
  path is removed; `event-remove-all-listeners` also forgets the bridge map so a later `event-add` registers
  again; a failing `addListener` is logged and dropped so the next `event-add` retries. `preload.js` is unchanged
  (it already dedupes per type on the renderer side).
- **Electron 31.4.0 pinned in the example app** (`example-app/electron/package.json`). macOS Gatekeeper blocked
  the official 31.7.7 build (revoked CDHash, binary verified identical to upstream); the pin avoids it. Do not
  bypass Gatekeeper to use a newer build.
- The example app's Electron flow (`cap sync` installs the published plugin and rewrites tracked files; the
  local plugin is tested through a symlink to the repository) is documented in `example-app/README.md`, section
  "Electron (testing this branch)".

## Alternatives considered

- **ES `#private` methods**: rejected; at the ES2017 target tsc downlevels them to WeakMap helpers, more code for
  the same effect as module functions.
- **Dedupe only in the preload**: already the case, and insufficient: a reload re-runs the preload, so the main
  side must own the dedupe and the cleanup.

## Consequences

- The IPC surface equals `CapacitorLlamaPlugin`; it can be checked by listing the prototype of the built
  `electron/dist/plugin.js`.
- Consumers that use `setupCapacitorPlugins.js` get the listener fix by upgrading the package; consumers with
  their own bridge do not.
- Verified in the Electron app: run, Cmd+R, run again → `onToken` counts equal to generated tokens, no duplicate.
- Known race (harmless): `event-remove-all-listeners` during a pending `addListener` leaves that handler
  untracked; it is guarded by `isDestroyed` and the preload never sends that channel.
- Upgrading Electron in the example app needs a build that passes Gatekeeper.
