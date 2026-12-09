# 0002. Cross-platform contract for raw-prompt completion

- Status: Accepted
- Date: 2026-12-08

## Context

Cantoo Scribe's word prediction (`llamaWordPrediction.ts` in the monorepo) runs the same code on web, Electron,
Android and iOS, on a context with `n_ctx: 64`. Per keystroke: one `completion({ n_predict: 1, prompt, n_probs:
2000 })` read from `completion_probabilities[0].probs` (prompt `''` at a paragraph start), up to ~15
`n_probs: 3` calls to expand start tokens into words, and `stopCompletion()` / `release()` on cancel.

The backends (wllama 4, node-llama-cpp 3.22.4, the llama.rn-derived `cpp/`) run different llama.cpp snapshots
and had drifted: Electron joined `text` with commas and always returned probabilities, the empty prompt generated
nothing on web, end-of-generation steps were dropped or leaked into `text`, stop rejected on some paths.

## Decision

Define the contract of the raw-prompt `completion` (no `messages`), native Android/iOS being the reference. The
JSDoc of `completion` in `src/definitions.ts` (rendered in `README.md`) holds the full rules, the accepted
exceptions and the known native gaps, and is the source of truth; the summary below is only an index.

- C1: `completion_probabilities` always present, `[]` without `n_probs`, else one entry per generated step.
- C2: `probs` is the pre-sampling softmax over the vocabulary, sorted desc, `min(n_probs, n_vocab)` items.
- C3: `text` is the concatenation of the pieces, no separators; `content === text` on a normal finish.
- C4: `n_predict` undefined means no limit.
- C5: `''` generates from a start token (end-of-turn, else BOS) and returns probabilities.
- C6: a prompt that does not fit `n_ctx` rejects; the consumer truncates.
- C7: an end-of-generation step is kept as `{ content: '', probs }`, adds nothing to `text`, no `onToken`.
- C8: `onToken` carries `completion_probabilities` only when `n_probs > 0`.
- C9: prompt tokenized like native (BOS when the model asks for it, special-token text parsed).
- C10: `stopCompletion()` resolves the pending completion with what was generated so far.

C5 prefers end-of-turn because the French GGUF's BOS is wrong (`bos = eos = 50256`, `'frey'`; `<|endoftext|>` is
0). Native-only fields (`timings`, `stopped_*`, ...) are out of the contract; one completion per context.

Accepted exceptions (details in the JSDoc): web C2 (masked post-sampling probabilities, ADR 0003) and web C6
(rejection only above the padded `n_ctx`); Electron C2 (post-sampler-chain probabilities, possibly fewer than
`n_probs`), C6 (silent context shift), C9 (no BOS, no special parsing; irrelevant for GPT-2) and `tok_str`
rendering (specials `''`, partial bytes U+FFFD).

**Gate.** The example app's conformance page (`example-app/src/js/conformance.js`; how to run it in
`example-app/README.md`) runs one check per rule plus `C7-probs` and `C10-probs` (the consumer's stop case) and
times the simulated word-prediction sequence. A platform passes when `summary.failedUnexpected` is empty
(expected exceptions are marked per platform; C9 is informative) and, on web, the sequence p95 is ≤ 300 ms
single-threaded. Models: French `gpt2-french-small-q8_0`, `distilgpt2-q4_k_m`, Portuguese
`fine-tuned-gpt2-portuguese-q8_0`. Required: Chrome and Safari macOS, Electron; Android/iOS and cross-platform
top-1 equality are informative.

## Alternatives considered

- **Numeric parity between platforms**: not a goal; backends, llama.cpp versions and GPU use differ by design.
- **Fixing Electron C2/C6/C9 too**: deferred; they do not affect the consumer (GPT-2 has no BOS, the consumer
  truncates, Electron's post-sampler-chain list returned the full 2000 items in every run).

## Consequences

- Any change to `web.ts` or `electron/src/index.ts` must keep the conformance page green on that platform.
- Consumers must truncate prompts to `n_ctx` everywhere (C6 rejection is unreliable on Electron and mobile).
- Native is not fully conformant yet (C5, C6, `content` after stop, `n_probs` persistence; see
  `docs/follow-ups.md`); fixing it needs rebuilt native artifacts.
