# AGENTS.md

`@cantoo/capacitor-llama`: a Capacitor plugin exposing llama.cpp through one TypeScript API on four backends:
Android/iOS (native llama.cpp), web (wllama 4) and Electron (node-llama-cpp). Its main consumer is Cantoo Scribe's
word prediction (raw-prompt `completion` with `n_probs`, `n_ctx: 64`, a cancel on almost every keystroke).

## Before changing code

Read the guide of the path you touch:

- [web.md](docs/platforms/web.md): `src/web.ts`, `src/CapacitorLlama.ts`.
- [electron.md](docs/platforms/electron.md): `electron/**`, `example-app/electron/**`, `src/CapacitorLlama.ts`.
- [native.md](docs/platforms/native.md): `android/**`, `ios/**`, `cpp/**`, `scripts/**`, `install/**`,
  `example-app/{android,ios}/**`, `*.podspec`, `Package.swift`.
- All three: `src/definitions.ts`, when the API or the contract changes.

The why of each area is in [`docs/adr/`](docs/adr/README.md): read its ADR before changing it. Log any gap you leave
in [`docs/follow-ups.md`](docs/follow-ups.md).

## Writing code

- Write boring code: the plainest construct that keeps the behaviour, in the existing structure. Web and Electron
  mirror each other (`slots`, `performRelease`, `pendingReleases`): a lifecycle change goes to both.
- Comments give the why in a line or two. The contract lives in the JSDoc of `src/definitions.ts` and in the ADRs:
  point to it instead of restating it.
- A method added or changed touches every backend: `src/definitions.ts`, `src/web.ts`, `electron/src/index.ts`,
  `src/LlamaContext.ts` if wrapped, `CapacitorLlamaPlugin.java` (`@PluginMethod`) and `CapacitorLlamaPlugin.swift`
  (`pluginMethods`).
- A change to `completion` behaviour updates its JSDoc (rules C1–C10, the single source of truth), the matching check
  in `example-app/src/js/conformance.js` and, for an expected exception, `example-app/README.md`.
- Caller params are read-only: copy before adjusting.

## Verify

- `yarn eslint`, `yarn prettier --check`, `yarn tsc --noEmit` and `yarn tsc --noEmit -p electron/tsconfig.json`.
- `yarn build` also regenerates the README API section from the JSDoc (docgen): edit the JSDoc, not the README.
- No unit tests: runtime behaviour is checked on the conformance page of `example-app/` (see its README and the
  guide), green on the platform you changed (`summary.failedUnexpected` empty).

## Commits and release

Conventional commits with a scope when useful (`feat(web)!:`, `fix(electron):`). Release:
[`docs/release.md`](docs/release.md).
