## Created with Capacitor Create App

This app was created using [`@capacitor/create-app`](https://github.com/ionic-team/create-capacitor-app),
and comes with a very minimal shell for building an app.

### Running this example

To run the provided example, you can use `npm start` command.

```bash
npm start
```

### Conformance

The page has a collapsible **Conformance** section that checks the cross-platform contract (C1-C10, see
the JSDoc of `completion` in `src/definitions.ts`) of the raw-prompt `completion` and measures the latency of
the word prediction workload of Cantoo Scribe (1 `completion` with `n_probs: 2000` followed by the word
expansion calls with `n_probs: 3`), with `n_ctx: 64`.

1. Pick the language (`fr`, `en` or `pt`; it selects the prompt set and the model preset).
2. Model: on **web** it is a GGUF url, downloaded into a `Blob` and passed to the plugin; on **electron** and
   native it is the absolute path of the GGUF file. To prefill it, create `example-app/.env.local` (not
   committed) with the folder where the models were downloaded, then rebuild (`yarn build` or
   `yarn sync:electron`):

   ```
   VITE_LOCAL_MODELS_DIR=/absolute/path/to/models
   ```

   The file names are in `LOCAL_MODEL_FILES` in `src/js/conformance.js`. Without the variable the field
   starts empty.
3. Set `n_threads` (default `1`), `n_gpu_layers` (empty = platform default) and the number of latency runs
   (default `20`, after one warm-up run; `0` skips the latency part), then press **Run conformance**. Progress
   is shown while it runs; the JSON is shown on the page and can be saved with **Download JSON**.

The JSON has `platform`, `runtimeVersions`, `userAgent`, `crossOriginIsolated`, `n_threads`, `n_gpu_layers`,
`modelInfo`, `summary` (counts and the ids of unexpected failures), `checks`, `top5` and `latency`:

- `runtimeVersions` has the plugin version and, on web, the `@wllama/wllama` version: the one resolved by the
  example app and the one pinned in the plugin's dependencies (they differ when `node_modules` has a stale copy).

- `checks[]` is `{ id, pass, expectedException, detail }`. A failing check does not stop the others. `pass: null`
  means the check was not run. `expectedException` is set where the plan accepts a divergence (electron: C2, C6,
  C9; web: C7 with probabilities, `not testable on web`); `C9` is informative. `C7` forces an end-of-generation
  token with a `logit_bias` (on electron every other token is banned instead, because node-llama-cpp ignores biases
  on EOG tokens); on web the masked mode ignores `logit_bias` when `n_probs > 0`, so `C7` runs with `n_probs: 0` only.
  `C4` is bounded (32 tokens or 10 s) because electron never ends without `n_predict`. `C6` passes only when the
  rejection is the context-size error (`exceeds the available context size`). `C10` and `C10-probs` stop after the
  first `onToken` with `n_probs: 0` and `n_probs: 3` (the consumer's case; one `completion_probabilities` entry per
  step is expected).
- `L1` (run last, it loads the model a second time) checks the context lifecycle with the plugin and a reserved
  id (9000): `initContext`, `releaseContext` 300 ms later on web (right after it on Electron, where a local
  GGUF loads in ~200 ms), then `initContext` with the same id at once. It passes
  when the second `initContext` resolves (no "Context already exists"), the first rejects with
  `Context released while loading: 9000`, the release resolves and nothing is left after releasing the second
  context. If the first load finished before the release, the cancel path did not run and L1 reports
  `pass: null` (`note: 'not exercised: ...'`). `detail` has `releaseMs` and `loadMs` (second load). On android/iOS it
  is not run (`pass: null`): native registers a context only once loaded, so a release during `initContext` is not
  supported there.
- `top5[]` has the top-5 tokens (`tok_str` and `prob`) of a `n_probs: 2000` call per prompt, to compare platforms
  (informative).
- `latency.summary` and `latency.prompts[]` have p50/p95 (ms) per call and per sequence; target:
  `latency.summary.sequence.p95 <= 300` single-threaded on web.

```bash
npm start            # web
yarn sync:electron   # then: yarn open:electron
```

### Electron (testing this branch)

`yarn sync:electron` runs `cap sync`, which rewrites `electron/package.json`, `electron/package-lock.json` and
`electron/src/rt/electron-plugins.js`, and installs the **published** `@cantoo/capacitor-llama` from npm into
`electron/node_modules`. The Electron main process loads the plugin from there, so without the steps below it runs
the npm version, not this repository. To test the local plugin:

```bash
# from the repository root: build the plugin (electron/dist/plugin.js)
yarn build
cd example-app
yarn sync:electron
git checkout electron/package.json electron/package-lock.json electron/src/rt/electron-plugins.js
rm -rf electron/node_modules/@cantoo/capacitor-llama
ln -s ../../../.. electron/node_modules/@cantoo/capacitor-llama   # -> the repository root
grep -c rawCompletion electron/node_modules/@cantoo/capacitor-llama/electron/dist/plugin.js   # must be > 0
cat electron/node_modules/electron/dist/version   # must be 31.4.0
yarn open:electron
```

Rebuild with `yarn build` at the repository root after changing the plugin; the symlink picks it up. The
renderer loads a copy of the page in `electron/app`, written by `cap sync`: after changing the page
(`src/js/conformance.js`), run `yarn build && rm -rf electron/app && cp -R dist electron/app` here, or the full
sequence above. Repeat the
`git checkout` and symlink steps after every `yarn sync:electron`. On Electron the model field takes the absolute
path of a local GGUF file (URLs and `Blob`s are not supported).
