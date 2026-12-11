# 0004. Context lifecycle on web and Electron

- Status: Accepted
- Date: 2026-12-08

## Context

The consumer creates a context per model, cancels completions on almost every keystroke and switches models when
the language changes. On web and Electron this exposed lifecycle bugs: a `stopCompletion()` issued right after
`completion()` was lost, released Electron contexts kept their model loaded (~80–135 MB per switch), each
`initContext` created a new node-llama-cpp `Llama` (a `beforeExit` listener each, `MaxListenersExceededWarning`
after ~10), a duplicate id silently replaced (and leaked) a live context, and Capacitor's lazy web loader could
create two plugin instances when the first calls were concurrent. Native already rejects duplicate ids with
"Context already exists" (`CapacitorLlama.java`, `CAPLlama.mm`).

## Decision

- **Unique ids.** `initContext` rejects with "Context already exists", before loading anything, when the id is
  registered or still initializing (checked before the first `await`, see "State per id"). A load failure leaves
  nothing loaded (web exits the wllama instance; Electron disposes the model) and the id free. `LlamaContext.from`
  reserves its id synchronously (`contextCounter++`) and passes it to the constructor, whose `id` parameter is
  optional. The web loader in `src/CapacitorLlama.ts` is memoized (cleared on rejection) so all calls share one
  `CapacitorLlamaWeb`.
- **State per id.** `slots: Map<id, ContextSlot>` says what holds each id: `{ state: 'loading', promise, controller }`
  (an `initContext` in progress) or `{ state: 'ready', … }` (the loaded context, with its pending completion's
  controller). A successful load replaces its `loading` slot with the `ready` one, so an id is never in two states.
  Releases stay outside the slots (`pendingReleases`, `releasesInFlight`): a release frees the id before its first
  `await`, so it belongs to the old context while a new `initContext` may already hold the id.
- **One `Llama` per process (Electron).** `getLlama()` does not cache, so the promise is cached at module level,
  cleared if it rejects, and replaced if the resolved instance was disposed. Models and contexts are created from
  it; it is never disposed on release.
- **Release.** `releaseContext` aborts the pending completion (which resolves with its partial result, C10),
  unregisters the context, then frees it: web awaits `wllama.exit()`; Electron disposes the context, waits up to
  5 s for the aborted completion to build its result (it needs the model to detokenize), then disposes the model.
  Concurrent releases of one id share a promise and resolve once everything is freed.
- **Release cancels a load.** A release on an initializing id, before its first `await`, removes the id's
  slot (the id is free at once: a new `initContext` with it passes, which is what a window reload needs)
  and aborts the load through its `AbortController`; it resolves once the aborted load has unwound and freed what
  it allocated. The aborted `initContext` rejects with `Context released while loading: N` and never registers a
  context: the signal is checked after the last `await`, before registering, since the id may already belong to
  a new `initContext`. Electron passes the signal to node-llama-cpp (`loadSignal`, `createSignal`; it frees what
  it loaded) and disposes the model if the abort comes after; web aborts the download (`signal` of
  `loadModelFromUrl`) and calls `wllama.exit()`, which terminates the worker and rejects the load (also for a
  `Blob`, whose load takes no signal). `releaseAllContexts` releases registered ids, cancels initializing ones and
  also awaits every release already in flight (`releasesInFlight`), including one whose memo was dropped by a
  re-init of the same id.
- **Stops are not lost.** Electron registers the abort controller synchronously in `completion`. In
  `LlamaContext.completion({ onToken })`, the listener is registered before the plugin call (no token missed), and
  `stopCompletion()` / `release()` wait for a per-instance `pendingDispatch` promise so they reach the plugin after
  the completion. This relies on in-order delivery of plugin calls (Capacitor web proxy; Electron
  `ipcRenderer.invoke` → `ipcMain.handle`). A failing `removeListener()` is swallowed.
- **One completion per context** on every platform; on web and Electron `stopCompletion()` targets the latest.
- **No mutation of caller params** (the Electron chat path used `messages.pop()`; it now slices).
- Electron rejects calls on unknown ids with "Context not found: N" (web message); `stopCompletion` on an unknown
  id is a no-op.

## Alternatives considered

- **One record per field** (`contexts[id]`, `pendingInits`, `completionAbortControllers`, …; the first
  implementation): each release had to clear every record, and a loaded id was in both `contexts` and
  `pendingInits` until its `initContext` returned.
- **A `releasing` slot state** instead of `pendingReleases`: `initContext` would have to treat it as a free id and
  overwrite it, which moves the complexity rather than removing it.
- **Last-wins on duplicate ids** (previous web/Electron behaviour): leaks the replaced model and diverges from
  native.
- **Build the partial result before disposal** instead of waiting for the aborted completion: would duplicate the
  result logic outside the completion; the bounded wait keeps it in one place. Unbounded waiting was rejected (a
  stuck completion would block release); past 5 s the completion rejects with `DisposedError`.
- **Wait for the load on release** (previous behaviour): the load is wasted, the id stays taken for seconds (a
  reloaded window's first `initContext` rejected with "Context already exists"), and a context could be
  registered after `releaseAllContexts` had resolved its wait.
- **The Electron bridge waits for the release before forwarding the init**: the old load still runs to the end, a
  later `releaseAllContexts` misses the queued init, and it helps neither other bridges nor web.

## Consequences

- A release during `initContext` returns the id at once and frees the load's resources once the abort has
  unwound; documented in the JSDoc of `initContext` / `releaseContext` / `releaseAllContexts`.
- `initContext` can reject because of a concurrent release (`Context released while loading: N`); callers that
  release during a load must expect it.
- No timeout on releasing an initializing id: the release waits for the abort to unwind (bounded by the parts of
  the load that cannot be interrupted, see `docs/follow-ups.md`).
- After `releaseAllContexts` resolves, nothing released or loaded before the call is still loaded (Electron VRAM
  measured back to ~1 MB per cycle; remaining RSS growth is library-side).
- `onToken` events of a released context can carry an id later reused by a new context (direct plugin users
  only; `LlamaContext` never reuses ids).
- These rules are web/Electron guarantees; native implements only the registered-id check.
