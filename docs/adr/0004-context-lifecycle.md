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
  registered or still initializing (`pendingInits: Map<id, Promise>`, checked before the first `await`). A load
  failure leaves nothing loaded (web exits the wllama instance; Electron disposes the model) and the id free.
  `LlamaContext.from` reserves its id synchronously (`contextCounter++`) and passes it to the constructor, whose
  `id` parameter is optional. The web loader in `src/CapacitorLlama.ts` is memoized (cleared on rejection) so all
  calls share one `CapacitorLlamaWeb`.
- **One `Llama` per process (Electron).** `getLlama()` does not cache, so the promise is cached at module level,
  cleared if it rejects, and replaced if the resolved instance was disposed. Models and contexts are created from
  it; it is never disposed on release.
- **Release.** `releaseContext` aborts the pending completion (which resolves with its partial result, C10),
  unregisters the context, then frees it: web awaits `wllama.exit()`; Electron disposes the context, waits up to
  5 s for the aborted completion to build its result (it needs the model to detokenize), then disposes the model.
  Concurrent releases of one id share a promise and resolve once everything is freed. A release on an
  initializing id waits for the init and releases the context if it was created. `releaseAllContexts` releases
  registered and initializing ids and also awaits every release already in flight (`releasesInFlight`), including
  one whose memo was dropped by a re-init of the same id.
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

- **Last-wins on duplicate ids** (previous web/Electron behaviour): leaks the replaced model and diverges from
  native.
- **Build the partial result before disposal** instead of waiting for the aborted completion: would duplicate the
  result logic outside the completion; the bounded wait keeps it in one place. Unbounded waiting was rejected (a
  stuck completion would block release); past 5 s the completion rejects with `DisposedError`.
- **Timeout or cancel of an in-flight load on release**: not implemented; the wait is documented instead.

## Consequences

- A release during `initContext` waits for the whole load (on web, including the model download); documented in
  the JSDoc of `releaseContext` / `releaseAllContexts`.
- After `releaseAllContexts` resolves, nothing released or loaded before the call is still loaded (Electron VRAM
  measured back to ~1 MB per cycle; remaining RSS growth is library-side).
- `onToken` events of a released context can carry an id later reused by a new context (direct plugin users
  only; `LlamaContext` never reuses ids).
- These rules are web/Electron guarantees; native implements only the registered-id check.
