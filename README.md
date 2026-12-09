# capacitor-llama

Capacitor implementation for llama models

## Install

```bash
npm i @cantoo/capacitor-llama
npx cap sync
```

## Electron

Electron has no native plugin bridge, so this package ships the two files needed to expose the plugin
to the renderer: a main process setup that maps the plugin methods to `ipcMain` handlers, and a preload
script that turns those handlers back into the Capacitor plugin API on `window.CapacitorCustomPlatform`.

In your Electron main process:

```js
const { BrowserWindow, app } = require('electron')
const { setupCapacitorElectronPlugins } = require('@cantoo/capacitor-llama/electron/setupCapacitorPlugins')

app.whenReady().then(() => {
  new BrowserWindow({
    webPreferences: {
      preload: require.resolve('@cantoo/capacitor-llama/electron/preload.js'),
    },
  })

  setupCapacitorElectronPlugins()
})
```

If your app already has its own preload script, require this one from it instead of passing it to
`webPreferences.preload`, since Electron only accepts a single preload script per window:

```js
require('@cantoo/capacitor-llama/electron/preload.js')
```

The preload works with `contextIsolation` both enabled (it exposes the api through `contextBridge`)
and disabled (it assigns it to `window` directly). If you scaffolded your app with
`@capacitor-community/electron`, this preload replaces the generated `src/rt/electron-rt.ts`, which
does the same job for the plugins listed in `src/rt/electron-plugins.js` — don't run both, since they
would try to expose `CapacitorCustomPlatform` twice.

## Architecture decisions

Design decisions are recorded as ADRs in [`docs/adr`](docs/adr/README.md):

- [0001. Web backend on wllama 4.0.0](docs/adr/0001-web-backend-wllama-4.md)
- [0002. Cross-platform contract for raw-prompt completion](docs/adr/0002-cross-platform-completion-contract.md)
- [0003. Masked post-sampling probabilities on web](docs/adr/0003-masked-post-sampling-probabilities-on-web.md)
- [0004. Context lifecycle on web and Electron](docs/adr/0004-context-lifecycle.md)
- [0005. Electron IPC surface and event bridge](docs/adr/0005-electron-ipc-surface-and-bridge.md)

Open work (native contract gaps, upstream reports, known limitations) is tracked in
[`docs/follow-ups.md`](docs/follow-ups.md).

## API

<docgen-index>

* [`initContext(...)`](#initcontext)
* [`completion(...)`](#completion)
* [`stopCompletion(...)`](#stopcompletion)
* [`releaseContext(...)`](#releasecontext)
* [`releaseAllContexts()`](#releaseallcontexts)
* [`tokenize(...)`](#tokenize)
* [`detokenize(...)`](#detokenize)
* [`getVocab(...)`](#getvocab)
* [`addListener('onToken', ...)`](#addlistenerontoken-)
* [`removeAllListeners()`](#removealllisteners)
* [Interfaces](#interfaces)
* [Type Aliases](#type-aliases)

</docgen-index>

<docgen-api>
<!--Update the source file JSDoc comments and rerun docgen to update the docs below-->

### initContext(...)

```typescript
initContext(options: ContextParams & { id: number; }) => Promise<NativeLlamaContext>
```

Load a model and create a context for it under `id`.

Ids are unique per live context: calling `initContext` with an id that is in use before `releaseContext`
rejects with "Context already exists" on every platform, without loading anything (on web and Electron, also
while a previous `initContext` with that id is still loading). After `releaseContext`, the id can be reused.
If loading fails, nothing stays loaded and the id is free.

On web and Electron, if the id is released (`releaseContext`, `releaseAllContexts`) while loading, the load is
cancelled, nothing stays loaded, and `initContext` rejects with `Context released while loading: N` (N: the id).

| Param         | Type                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`options`** | <code><a href="#omit">Omit</a>&lt;<a href="#nativecontextparams">NativeContextParams</a>, 'cache_type_k' \| 'cache_type_v' \| 'pooling_type'&gt; & { cache_type_k?: 'f16' \| 'f32' \| 'q8_0' \| 'q4_0' \| 'q4_1' \| 'iq4_nl' \| 'q5_0' \| 'q5_1'; cache_type_v?: 'f16' \| 'f32' \| 'q8_0' \| 'q4_0' \| 'q4_1' \| 'iq4_nl' \| 'q5_0' \| 'q5_1'; pooling_type?: 'none' \| 'mean' \| 'cls' \| 'last' \| 'rank'; } & { id: number; }</code> |

**Returns:** <code>Promise&lt;<a href="#nativellamacontext">NativeLlamaContext</a>&gt;</code>

--------------------


### completion(...)

```typescript
completion(options: { id: number; params: CompletionParams; }) => Promise<NativeCompletionResult>
```

Generate a completion from `params.messages` (chat) or from `params.prompt` (raw prompt).

The raw-prompt path follows the same contract on every platform (reference: android/iOS); the
values may differ between backends, the shape and semantics do not:

- **C1** `completion_probabilities` is always present; `[]` when `n_probs` is 0 or undefined,
  otherwise one entry per generated step.
- **C2** `probs` is the softmax over the full vocabulary before sampling, sorted by `prob` descending,
  `min(n_probs, n_vocab)` items, each in [0, 1].
- **C3** `text` is the concatenation of the generated pieces (no separators); `content === text` on a
  normal finish.
- **C4** `n_predict` undefined means no limit (until end of generation, end of context or stop).
- **C5** An empty prompt `''` generates from a start token (end-of-turn, else BOS), without error, and
  returns probabilities.
- **C6** A prompt that does not fit in `n_ctx` rejects: nothing is truncated silently. **The consumer
  must fit the prompt (plus `n_predict`) in `n_ctx`.**
- **C7** When an end-of-generation token is sampled, the step is included in
  `completion_probabilities` as `{ content: '', probs }`, nothing is added to `text`, and it is not
  sent through `onToken`.
- **C8** `onToken` events carry `completion_probabilities` only when `n_probs &gt; 0`.
- **C9** The prompt is tokenized like native: BOS added when the model asks for it, special-token text
  parsed.
- **C10** `stopCompletion()` makes the pending `completion` resolve (not reject) with what was
  generated so far.

Accepted exceptions:

- **web** C2: when `n_probs &gt; 0`, the probabilities come from a masked post-sampling mode (wllama
  cannot serialize pieces that are not valid UTF-8): those tokens (192 for GPT-2, partial-byte pieces,
  mostly the starts of accented letters) are excluded and the rest renormalized. With the neutral
  sampler chain used then, "post-sampling" equals pre-sampling minus the masked tokens: the order is
  unchanged and every `prob` is scaled by `1 / (1 - m)`, `m` being the masked mass of that step. In the
  measured GPT-2 runs `m` was negligible (web and Electron agree to 4 digits, e.g. French
  `'Le chat est'` → `' un'` 0.1309), but it can grow when a partial-byte token is likely, so absolute
  thresholds may differ slightly from native. The sampling params (`temperature`, `top_k`, `top_p`, `min_p`,
  penalties) and `logit_bias` are **ignored**: the next token is sampled from the full (masked)
  distribution with temperature 1. With `n_probs` 0 or undefined they are applied.
- **web** C6: llama.cpp pads `n_ctx` (64 is rounded up to 256), so the rejection happens only above the
  padded size. Consumers must still fit the prompt into the `n_ctx` they asked for.
- **electron** C2: probabilities are taken after the sampler chain and may be fewer than `n_probs`.
- **electron** C6: the context is shifted silently instead of rejecting.
- **electron** C9: no BOS is added and special-token text is not parsed.
- **electron** `tok_str`: special tokens are rendered as `''` and partial bytes as U+FFFD.

Known native (android/iOS) gaps, follow-ups not fixed yet:

- C6: a prompt that does not fit is truncated (context shift) or flagged `context_full` instead of
  rejecting. **Consumers must not rely on the C6 rejection on mobile.**
- C5: likely broken on models without BOS such as GPT-2 (the empty prompt decodes nothing).
- `content` is absent from the result after `stopCompletion`.
- `n_probs` persists between calls when a later call omits it.

Native-only fields (`timings`, `stopped_*`, `interrupted`, …) are not part of the contract.

One completion at a time per context: concurrent calls on the same context are unsupported on every
platform. On web and Electron, `stopCompletion()` targets the latest one (not verified on native).

| Param         | Type                                                                                   |
| ------------- | -------------------------------------------------------------------------------------- |
| **`options`** | <code>{ id: number; params: <a href="#completionparams">CompletionParams</a>; }</code> |

**Returns:** <code>Promise&lt;<a href="#nativecompletionresult">NativeCompletionResult</a>&gt;</code>

--------------------


### stopCompletion(...)

```typescript
stopCompletion(options: { id: number; }) => Promise<void>
```

| Param         | Type                         |
| ------------- | ---------------------------- |
| **`options`** | <code>{ id: number; }</code> |

--------------------


### releaseContext(...)

```typescript
releaseContext(options: { id: number; }) => Promise<void>
```

Release the context `id` and free its model.

On web and Electron: a pending completion resolves with what was generated so far (C10); concurrent calls on
the same id resolve together, once the model is freed. On an id whose `initContext` is still loading, it cancels
the load: the id is free at once (a new `initContext` with it passes), that `initContext` rejects, and the
release resolves once what the load had allocated is freed. Android/iOS register a context only once loaded: a
release during `initContext` is not supported there.

| Param         | Type                         |
| ------------- | ---------------------------- |
| **`options`** | <code>{ id: number; }</code> |

--------------------


### releaseAllContexts()

```typescript
releaseAllContexts() => Promise<void>
```

Release every context. On web and Electron, it also waits for the releases already in progress, and contexts
whose `initContext` is still loading are cancelled (their `initContext` rejects), so that nothing released or
loaded before the call stays loaded afterwards.

--------------------


### tokenize(...)

```typescript
tokenize(options: { id: number; text: string; specialTokens?: boolean; }) => Promise<{ tokens: number[]; }>
```

| Param         | Type                                                                |
| ------------- | ------------------------------------------------------------------- |
| **`options`** | <code>{ id: number; text: string; specialTokens?: boolean; }</code> |

**Returns:** <code>Promise&lt;{ tokens: number[]; }&gt;</code>

--------------------


### detokenize(...)

```typescript
detokenize(options: { id: number; tokens: number[]; }) => Promise<{ text: string; }>
```

| Param         | Type                                           |
| ------------- | ---------------------------------------------- |
| **`options`** | <code>{ id: number; tokens: number[]; }</code> |

**Returns:** <code>Promise&lt;{ text: string; }&gt;</code>

--------------------


### getVocab(...)

```typescript
getVocab(options: { id: number; }) => Promise<{ vocab: string[]; }>
```

| Param         | Type                         |
| ------------- | ---------------------------- |
| **`options`** | <code>{ id: number; }</code> |

**Returns:** <code>Promise&lt;{ vocab: string[]; }&gt;</code>

--------------------


### addListener('onToken', ...)

```typescript
addListener(eventName: 'onToken', listenerFunc: TokenCallback) => Promise<PluginListenerHandle>
```

| Param              | Type                                                    |
| ------------------ | ------------------------------------------------------- |
| **`eventName`**    | <code>'onToken'</code>                                  |
| **`listenerFunc`** | <code><a href="#tokencallback">TokenCallback</a></code> |

**Returns:** <code>Promise&lt;<a href="#pluginlistenerhandle">PluginListenerHandle</a>&gt;</code>

--------------------


### removeAllListeners()

```typescript
removeAllListeners() => Promise<void>
```

Removes all listeners

--------------------


### Interfaces


#### PluginListenerHandle

| Prop         | Type                                      |
| ------------ | ----------------------------------------- |
| **`remove`** | <code>() =&gt; Promise&lt;void&gt;</code> |


### Type Aliases


#### NativeLlamaContext

<code>{ model: { desc: string; size: number; nEmbd: number; nParams: number; nVocab: number; chatTemplates: { llamaChat: boolean; // Chat template in llama-chat.cpp minja: { // Chat template supported by minja.hpp default: boolean; defaultCaps: { tools: boolean; toolCalls: boolean; toolResponses: boolean; systemRole: boolean; parallelToolCalls: boolean; toolCallId: boolean; }; toolUse: boolean; toolUseCaps: { tools: boolean; toolCalls: boolean; toolResponses: boolean; systemRole: boolean; parallelToolCalls: boolean; toolCallId: boolean; }; }; }; metadata: <a href="#record">Record</a>&lt;string, unknown&gt;; isChatTemplateSupported: boolean; // Deprecated }; /** * Loaded library name for Android */ androidLib?: string; gpu: boolean; reasonNoGPU: string; }</code>


#### Record

Construct a type with a set of properties K of type T

<code>{ [P in K]: T; }</code>


#### ContextParams

<code><a href="#omit">Omit</a>&lt;<a href="#nativecontextparams">NativeContextParams</a>, 'cache_type_k' | 'cache_type_v' | 'pooling_type'&gt; & { cache_type_k?: 'f16' | 'f32' | 'q8_0' | 'q4_0' | 'q4_1' | 'iq4_nl' | 'q5_0' | 'q5_1'; cache_type_v?: 'f16' | 'f32' | 'q8_0' | 'q4_0' | 'q4_1' | 'iq4_nl' | 'q5_0' | 'q5_1'; pooling_type?: 'none' | 'mean' | 'cls' | 'last' | 'rank'; }</code>


#### Omit

Construct a type with the properties of T except for those in type K.

<code><a href="#pick">Pick</a>&lt;T, <a href="#exclude">Exclude</a>&lt;keyof T, K&gt;&gt;</code>


#### Pick

From T, pick a set of properties whose keys are in the union K

<code>{ [P in K]: T[P]; }</code>


#### Exclude

<a href="#exclude">Exclude</a> from T those types that are assignable to U

<code>T extends U ? never : T</code>


#### NativeContextParams

<code>{ /** * For **android**, **iOS** and **electron** the `model` is an absolute path. Example: `/path/to/my-model.gguf` * * For **web** the `model` is either an url or a `Blob` containing the GGUF file. * Example: https://huggingface.co/bartowski/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/Qwen2.5-0.5B-Instruct-Q5_K_S.gguf * * A `Blob` is only supported on **web**: native platforms require a string path. */ model: string | Blob; /** * **Note: This option is available only on web.** * * URLs of the wllama wasm files, to self-host them instead of loading them from a CDN. They must come * from the same wllama version as the one this plugin depends on. * * - `wasm`: URL of `@wllama/wllama/esm/wasm/wllama.wasm`. * - `compatWasm`: URL of `@wllama/wllama-compat/wasm/wllama.wasm`, used on browsers without JSPI or * wasm relaxed SIMD, such as Safari. When absent, it is loaded from the jsdelivr CDN. * * Defaults to the jsdelivr CDN of the same wllama version. */ wasmPaths?: { wasm: string; compatWasm?: string }; /** * **Note: This option is available only on web.** * * Controls whether to load the model from the browser cache. * * - If `true` (default), the model manager first tries to load the model from cache. * If it's not cached, it will download the model and cache it for future use. * * - If `false`, the model will always be downloaded, ignoring any cached versions. */ readFromCache?: boolean; /** * Chat template to override the default one from the model. */ chat_template?: string; reasoning_format?: string; is_model_asset?: boolean; use_progress_callback?: boolean; n_ctx?: number; n_batch?: number; n_ubatch?: number; n_threads?: number; /** * Number of layers to store in VRAM (iOS, web and electron). * * On **web**, undefined offloads all layers to WebGPU when available; `0` runs on the CPU only. * * On **electron**, it is node-llama-cpp's `gpuLayers` (undefined: node-llama-cpp's default, `auto`). */ n_gpu_layers?: number; /** * Skip GPU devices (iOS only) */ no_gpu_devices?: boolean; /** * Enable flash attention, only recommended in GPU device (Experimental in llama.cpp) */ flash_attn?: boolean; /** * KV cache data type for the K (Experimental in llama.cpp) */ cache_type_k?: string; /** * KV cache data type for the V (Experimental in llama.cpp) */ cache_type_v?: string; use_mlock?: boolean; use_mmap?: boolean; vocab_only?: boolean; /** * Single LoRA adapter path */ lora?: string; /** * Single LoRA adapter scale */ lora_scaled?: number; /** * LoRA adapter list */ lora_list?: { path: string; scaled?: number }[]; rope_freq_base?: number; rope_freq_scale?: number; pooling_type?: number; // Embedding params embedding?: boolean; embd_normalize?: number; }</code>


#### NativeCompletionResult

Result of `completion`. See `completion` for the cross-platform contract (C1–C10) of the raw-prompt
path.

<code>{ /** * Original text (Ignored reasoning_content / tool_calls). * * Raw prompt: the concatenation of the generated pieces, without separators and without the piece of * an end-of-generation token (C3, C7). */ text: string; /** * Reasoning content (parsed for reasoning model) */ reasoning_content: string; /** * Content text (Filtered text by reasoning_content / tool_calls). * * Raw prompt: equal to `text` on a normal finish (C3). */ content: string; /** * Raw prompt: always present; `[]` when `n_probs` is 0 or undefined, otherwise one entry per generated * step, including a final end-of-generation step (C1, C7). */ completion_probabilities?: NativeCompletionTokenProb[]; }</code>


#### NativeCompletionTokenProb

One generated step of a raw-prompt `completion` called with `n_probs &gt; 0`.

- `content`: the piece of the generated token; `''` for an end-of-generation step (C7).
- `probs`: the distribution of this step, sorted by `prob` descending, `min(n_probs, n_vocab)` items
  (C2). On **web**, tokens whose piece is not valid UTF-8 on its own are excluded and the rest is
  renormalized, so there are at most `min(n_probs, n_vocab - n_masked)` items (192 masked tokens for
  GPT-2) and every `prob` is scaled by `1 / (1 - m)`, `m` being the masked mass of that step (see the
  web C2 exception in `completion`). On **electron**, the probabilities are taken after the sampler chain
  and may be fewer than `n_probs`.

<code>{ content: string; probs: NativeCompletionTokenProbItem[]; }</code>


#### NativeCompletionTokenProbItem

<code>{ /** * Piece of the candidate token. On **android**, **iOS** and **web**, special tokens are rendered as their * text (e.g. `&lt;|endoftext|&gt;`) and a one-byte piece that is not valid UTF-8 on its own is rendered * `byte: \xNN` (lowercase hex). On **electron** (accepted exception), special tokens are rendered as `''` * and pieces that are not valid UTF-8 on their own as U+FFFD. */ tok_str: string; /** * Probability of the candidate, in [0, 1]. */ prob: number; }</code>


#### CompletionParams

<code><a href="#omit">Omit</a>&lt;<a href="#nativecompletionparams">NativeCompletionParams</a>, 'prompt'&gt; & <a href="#completionbaseparams">CompletionBaseParams</a></code>


#### NativeCompletionParams

<code>{ prompt: string; n_threads?: number; /** * JSON schema for convert to grammar for structured JSON output. * It will be override by grammar if both are set. */ json_schema?: string; /** * Set grammar for grammar-based sampling. Default: no grammar */ grammar?: string; /** * Lazy grammar sampling, trigger by grammar_triggers. Default: false */ grammar_lazy?: boolean; /** * Lazy grammar triggers. Default: [] */ grammar_triggers?: { type: number; value: string; token: number; }[]; preserved_tokens?: string[]; chat_format?: number; /** * Specify a JSON array of stopping strings. * These words will not be included in the completion, so make sure to add them to the prompt for the next iteration. Default: `[]` */ stop?: string[]; /** * Set the maximum number of tokens to predict when generating text. * **Note:** May exceed the set limit slightly if the last token is a partial multibyte character. * When 0,no tokens will be generated but the prompt is evaluated into the cache. Default: `-1`, where `-1` is infinity. */ n_predict?: number; /** * If greater than 0, the response also contains the probabilities of top N tokens for each generated token given the sampling settings. * Note that for temperature &lt; 0 the tokens are sampled greedily but token probabilities are still being calculated via a simple softmax of the logits without considering any other sampler settings. * Default: `0` */ n_probs?: number; /** * Limit the next token selection to the K most probable tokens. Default: `40` */ top_k?: number; /** * Limit the next token selection to a subset of tokens with a cumulative probability above a threshold P. Default: `0.95` */ top_p?: number; /** * The minimum probability for a token to be considered, relative to the probability of the most likely token. Default: `0.05` */ min_p?: number; /** * Set the chance for token removal via XTC sampler. Default: `0.0`, which is disabled. */ xtc_probability?: number; /** * Set a minimum probability threshold for tokens to be removed via XTC sampler. Default: `0.1` (&gt; `0.5` disables XTC) */ xtc_threshold?: number; /** * Enable locally typical sampling with parameter p. Default: `1.0`, which is disabled. */ typical_p?: number; /** * Adjust the randomness of the generated text. Default: `0.8` */ temperature?: number; /** * Last n tokens to consider for penalizing repetition. Default: `64`, where `0` is disabled and `-1` is ctx-size. */ penalty_last_n?: number; /** * Control the repetition of token sequences in the generated text. Default: `1.0` */ penalty_repeat?: number; /** * Repeat alpha frequency penalty. Default: `0.0`, which is disabled. */ penalty_freq?: number; /** * Repeat alpha presence penalty. Default: `0.0`, which is disabled. */ penalty_present?: number; /** * Enable Mirostat sampling, controlling perplexity during text generation. Default: `0`, where `0` is disabled, `1` is Mirostat, and `2` is Mirostat 2.0. */ mirostat?: number; /** * Set the Mirostat target entropy, parameter tau. Default: `5.0` */ mirostat_tau?: number; /** * Set the Mirostat learning rate, parameter eta. Default: `0.1` */ mirostat_eta?: number; /** * Set the DRY (Don't Repeat Yourself) repetition penalty multiplier. Default: `0.0`, which is disabled. */ dry_multiplier?: number; /** * Set the DRY repetition penalty base value. Default: `1.75` */ dry_base?: number; /** * Tokens that extend repetition beyond this receive exponentially increasing penalty: multiplier * base ^ (length of repeating sequence before token - allowed length). Default: `2` */ dry_allowed_length?: number; /** * How many tokens to scan for repetitions. Default: `-1`, where `0` is disabled and `-1` is context size. */ dry_penalty_last_n?: number; /** * Specify an array of sequence breakers for DRY sampling. Only a JSON array of strings is accepted. Default: `['\n', ':', '"', '*']` */ dry_sequence_breakers?: string[]; /** * Top n sigma sampling as described in academic paper "Top-nσ: Not All Logits Are You Need" https://arxiv.org/pdf/2411.07641. Default: `-1.0` (Disabled) */ top_n_sigma?: number; /** * Ignore end of stream token and continue generating. Default: `false` */ ignore_eos?: boolean; /** * Modify the likelihood of a token appearing in the generated text completion. * For example, use `"logit_bias": [[15043,1.0]]` to increase the likelihood of the token 'Hello', or `"logit_bias": [[15043,-1.0]]` to decrease its likelihood. * Setting the value to false, `"logit_bias": [[15043,false]]` ensures that the token `Hello` is never produced. The tokens can also be represented as strings, * e.g.`[["Hello, World!",-0.5]]` will reduce the likelihood of all the individual tokens that represent the string `Hello, World!`, just like the `presence_penalty` does. * Default: `[]` */ logit_bias?: [number, number | false][]; /** * Set the random number generator (RNG) seed. Default: `-1`, which is a random seed. */ seed?: number; emit_partial_completion: boolean; }</code>


#### CompletionBaseParams

<code>{ prompt?: string; messages?: LlamaOAICompatibleMessage[]; chat_template?: string; jinja?: boolean; tools?: <a href="#record">Record</a>&lt;string, unknown&gt;; parallel_tool_calls?: <a href="#record">Record</a>&lt;string, unknown&gt;; tool_choice?: string; response_format?: <a href="#completionresponseformat">CompletionResponseFormat</a>; }</code>


#### LlamaOAICompatibleMessage

<code>{ role: 'user' | 'system' | 'assistant'; content?: string; }</code>


#### CompletionResponseFormat

<code>{ type: 'text' | 'json_object' | 'json_schema'; json_schema?: { strict?: boolean; schema: object; }; schema?: object; // for json_object type }</code>


#### TokenCallback

<code>(event: <a href="#tokenevent">TokenEvent</a>): void</code>


#### TokenEvent

<code>{ contextId: number; tokenResult: <a href="#tokendata">TokenData</a>; }</code>


#### TokenData

<code>{ token: string; completion_probabilities?: NativeCompletionTokenProb[]; }</code>

</docgen-api>
