# 0003. Masked post-sampling probabilities on web

- Status: Accepted
- Date: 2026-12-08

## Context

On wllama 4.0.0, `createCompletion` with `n_probs` returns llama-server's OAI-style probabilities
(`choices[0].logprobs.content[i] = { id, token, bytes, logprob, top_logprobs }`, pre-sampling, natural log,
sorted). With `n_probs: 2000` and the French GPT-2 model, about 23% of real prompts (e.g. `'Bonjour, je'`,
`"Aujourd'hui il fait"`) reject with `WllamaError('[json.exception.type_error.316] invalid UTF-8 byte ...')`;
`n_probs: 60000` always fails. Cause: wllama's `get_result` (`cpp/wllama-context.h`) serializes with a plain
`dump()`, where llama-server uses `error_handler_t::replace`. GPT-2 has 192 tokens whose piece is not valid UTF-8
on its own (lone lead/continuation bytes, mostly the starts of accented letters), and any of them in the top-N
crashes the response. A `logit_bias` ban does not help in pre-sampling mode. The same bug breaks wllama's own
`detokenize`. The model stays usable after the error.

## Decision

- When `n_probs > 0`, the raw completion runs in a **masked post-sampling mode**: `post_sampling_probs: true`
  with a neutral sampler chain (`temperature: 1, top_k: 0, top_p: 1, min_p: 0`) and
  `logit_bias: maskedIds.map(id => [id, false])`. With that chain, "post-sampling" is the full distribution minus
  the masked tokens, renormalized: same order as pre-sampling (max relative difference 4e-4 measured).
- `maskedIds` are the ids whose piece from `tokenize(allIds, { withPieces: true })` is a byte array, computed
  once per context together with the vocabulary and cached until release.
- The user's sampling params (`temperature`, `top_k`, `top_p`, `min_p`, penalties) and `logit_bias` are ignored in
  that mode; the next token is sampled at temperature 1 from the masked distribution. With `n_probs` 0 or
  undefined they are forwarded as usual (penalties mapped to llama-server names; `penalty_last_n: -1` becomes
  `n_ctx`, since llama-server rejects negatives).
- Byte-array pieces in `tok_str` and `getVocab` are rendered like native's `tokens_to_output_formatted_string`:
  a one-byte piece with the high bit set becomes `byte: \xNN` (lowercase hex); other partial pieces are decoded
  with replacement characters.
- The chat path does not forward `n_probs` (same crash) and returns no probabilities.
- End-of-generation steps are recognized with `isTokenEOG(id)` in masked mode. Without probabilities the stream
  chunks carry no id, so each chunk is held back one step and dropped only when the final chunk is
  `finish_reason: 'stop'` and its text is an EOG piece (`''` or e.g. `'frey'`, the French GGUF's wrong EOS).

## Alternatives considered

- **Pre-sampling probabilities** (the contract's C2 as written): crash on ~23% of prompts; no client-side
  workaround, since the response fails before it reaches JS.
- **Patch wllama** (`dump()` with the replace handler): needs a wllama fork and rebuilt wasm; kept as an upstream
  report instead.

## Consequences

- Documented C2 exception on web: at most `min(n_probs, n_vocab - n_masked)` items, the 192 partial-byte tokens
  never appear, and every `prob` is scaled by `1 / (1 - m)`, `m` being the masked mass of that step. In the
  measured GPT-2 runs `m` was negligible (web and Electron agree to 4 digits, e.g. French `'Le chat est'` →
  `' un'` 0.1309), but it can grow when a partial-byte token is likely, so absolute thresholds may differ slightly
  from native.
- The generated `text` varies between runs when `n_probs > 0` (temperature 1). Irrelevant for the consumer
  (`n_predict: 1`, only the probabilities are read).
- C7 with probabilities cannot be tested on web: forcing an EOG needs `logit_bias`, which masked mode ignores. The
  conformance page runs C7 with `n_probs: 0` on web and marks `C7-probs` "not testable on web"; the
  `isTokenEOG` branch is covered only by code review.
- Cost: one vocabulary build per context (~50 ms, done on the first raw completion even without probabilities,
  for the EOG pieces) and, in the probe, a sequence mean of 139 ms vs 109 ms pre-sampling (single thread, standalone
  probe); well under the 300 ms target.
- Once wllama fixes the serialization, drop the mode and honour the sampling params again (follow-up).
