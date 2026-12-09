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

Contexts have the same problem: `LlamaContext` numbers them from 0 with a module counter, which restarts when the
renderer reloads (`win.reload()`, `location.reload()`) or a window is re-created, while the contexts stay alive in
the main process. Since ids are unique ([ADR 0004](0004-context-lifecycle.md)), the first `initContext` after a
reload rejected with "Context already exists" (before ADR 0004 it silently replaced the context and leaked its
model), and the previous page's models stayed loaded.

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
- **Contexts owned per `webContents`** in `setupCapacitorPlugins.js`, for plugin classes with `initContext` and
  `releaseContext`: the bridge records the id of each `initContext` for `event.sender` before the load (so a reload
  during the load is covered), forgets it if the init rejects (only if this call recorded it: a rejected duplicate
  init keeps the earlier owner), on `releaseContext` from that sender and, for every sender, on
  `releaseAllContexts` (which is global in the plugin). It releases the recorded contexts when the `webContents`
  starts a main-frame, cross-document navigation (`did-start-navigation`; reloads included; read from the details
  event, with a fallback to the deprecated positional arguments), when its renderer process is gone
  (`render-process-gone`) and when it is `destroyed`. Before its first `await`, the plugin unregisters a loaded
  context, or frees an initializing id by aborting its load ([ADR 0004](0004-context-lifecycle.md)), so the new
  page can reuse id 0 at once. Plugin and public API are unchanged.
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

- **Per-sender id translation** (the bridge maps each renderer's ids to unique plugin ids): would also let two
  live windows both use id 0, but rewrites ids in every call and in `onToken` events; not needed for reloads.
- **Release on `did-navigate`** (commit) instead of `did-start-navigation`: no release for a navigation that
  never commits, but it races with the new document's first calls.

## Consequences

- The IPC surface equals `CapacitorLlamaPlugin`; it can be checked by listing the prototype of the built
  `electron/dist/plugin.js`.
- Consumers that use `setupCapacitorPlugins.js` get the listener fix by upgrading the package; consumers with
  their own bridge do not.
- A reload, navigation, renderer crash or window close releases the contexts that renderer created (consumers
  using `setupCapacitorPlugins.js`; consumers with their own bridge do not get it). A main-frame navigation that
  starts but never replaces the document (download, 204, cancelled) still releases them.
- A reload during an `initContext` aborts that load: the id is free for the new page at once, and the old
  document's `initContext` rejects with `Context released while loading: N` (Electron logs the rejection of that
  handler in the main process, "Error occurred in handler for ..."; accepted).
- Two windows alive at the same time still collide: each numbers its contexts from 0, so the second window's
  `initContext({ id: 0 })` rejects, and its `releaseContext({ id: 0 })` releases the first window's context. Not
  solved (needs per-sender id translation, see alternatives).
- Verified in the Electron app: run, Cmd+R, run again → `onToken` counts equal to generated tokens, no duplicate.
- Known race (harmless): `event-remove-all-listeners` during a pending `addListener` leaves that handler
  untracked; it is guarded by `isDestroyed` and the preload never sends that channel.
- Upgrading Electron in the example app needs a build that passes Gatekeeper.
