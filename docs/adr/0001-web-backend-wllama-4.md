# 0001. Web backend on wllama 4.0.0

- Status: Accepted
- Date: 2026-12-08

## Context

The web implementation (`src/web.ts`) must run Cantoo Scribe's word prediction on GPT-2 GGUFs (French,
Portuguese, distilgpt2) in Chrome and Safari. It was built on `@wllama/wllama` 2.2.1, whose embedded llama.cpp
cannot load these models: GPT-2 ties the output projection to the token embeddings, and that llama.cpp predates
the fallback from `output.weight` to `token_embd`, so loading fails with `missing tensor 'output.weight'` (masked
in the browser by `RangeError: Invalid typed array length`, the "GLUE" magic read as a length). 2.2.1 also had a
broken `getVocab`, a softmax without max subtraction and no `n_probs` cap. Electron (node-llama-cpp) and native
(llama.rn-derived `cpp/`) load the same files fine.

Since v3, wllama runs llama-server's `server-context` inside its wasm worker. The low-level API (`decode`,
`samplingInit/Sample/Accept`, `getLogits`, `getVocab`) is gone; generation goes through `createCompletion` /
`createChatCompletion`, whose JSON body reaches llama-server's completion schema, so its native parameters
(`n_probs`, `cache_prompt`, `logit_bias` as `[[id, bias|false]]`, token-array prompts, `post_sampling_probs`, ...)
work even where the TS types do not list them. 4.0.0 embeds llama.cpp `b12637-0b51bb2` (2026-11-22).

## Decision

- Depend on `@wllama/wllama` and `@wllama/wllama-compat`, both pinned to exactly `4.0.0` (JS and wasm versions
  must match, otherwise wllama fails with `version_mismatch`).
- `wasmPaths?: { wasm: string; compatWasm?: string }` replaces the old single/multi-thread pair. `wasm` is the URL
  of `@wllama/wllama/esm/wasm/wllama.wasm` (`new Wllama({ default: wasm })`), else `WasmFromCDN` (jsdelivr, same
  version). `compatWasm` is the URL of `@wllama/wllama-compat/wasm/wllama.wasm`, the build wllama switches to on
  browsers without JSPI or wasm relaxed SIMD (Safari), passed to `setCompat`; when absent, wllama's default CDN
  compat build is used. Consumers that self-host must copy both files.
- `model: string | Blob`: a Blob goes to `loadModel([blob])`, a URL to `loadModelFromUrl` (with `readFromCache`).
  Native platforms require a string path; Electron rejects a Blob with "Blob models are only supported on web".
- One context per wllama instance with `n_parallel: 1` (one sequence, like native). `n_ctx`, `n_batch`,
  `n_threads`, `n_gpu_layers` (undefined: all layers on WebGPU when available), `embedding` and KV cache types are
  forwarded (`iq4_nl` cache types dropped: unsupported).
- Raw prompts are sent as strings (llama-server tokenizes them like native); completions are streamed with
  `cache_prompt: true` so consecutive word-prediction calls reuse the KV prefix.
- If anything fails after the instance is created, it is `exit()`ed and nothing is registered.
- `detokenize` and `getVocab` are built from `tokenize(ids, { withPieces: true })` (one call, ~50 ms for 50k
  tokens), because wllama's own `detokenize` crashes on non-UTF-8 pieces (see ADR 0003).

## Alternatives considered

- **Stay on wllama 2.2.1 with workarounds** (low-level decode/sample loop, JS-side vocab slicing and `n_probs`
  clamp): implemented first, then dropped. It cannot load tied-embedding GPT-2 GGUFs, and patching the embedded
  llama.cpp means maintaining a wllama fork.

## Consequences

- Breaking for web consumers: `wasmPaths` changed shape and the wasm files to copy changed (no more
  `single-thread/` / `multi-thread/` files). To be released as a breaking minor (e.g. `0.2.0`).
- Web behaviour is now llama-server's: tokenization, KV reuse and errors (`WllamaError` types such as
  `inference_error`) match native much more closely, but the API surface is OAI-style JSON, not a token loop.
- llama.cpp pads `n_ctx` (64 becomes 256) while `getLoadedContextInfo().n_ctx` still reports 64; a too-long prompt
  only rejects above the padded size (documented C6 exception, ADR 0002).
- `modelInfo.gpu` is always `false` on web (wllama does not report the backend; `reasonNoGPU` explains it) and
  `nParams` is `0`.
- Measured on the conformance page: the full word-prediction sequence has p95 ~41 ms in Chromium and ~97 ms in
  Safari (compat build), single-threaded, against a 300 ms target.
