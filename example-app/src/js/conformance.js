// @ts-check
import { Llama, LlamaContext } from '@cantoo/capacitor-llama';
import pluginPackage from '@cantoo/capacitor-llama/package.json';
import { Capacitor } from '@capacitor/core';
import wllamaPackage from '@wllama/wllama/package.json';

/**
 * Contract conformance page of the raw-prompt `completion` (checks C1-C10, see the JSDoc of
 * `completion` in src/definitions.ts) plus the latency of the word prediction workload of Cantoo Scribe
 * (llamaWordPrediction.ts). Runs on web (wllama), electron (node-llama-cpp) and, informatively,
 * android/iOS. L1 checks the context lifecycle (release during initContext, web and electron only).
 */

const platform = Capacitor.getPlatform();
const isWeb = platform === 'web';
const isElectron = platform === 'electron';

const N_CTX = 64;
const WARMUP_RUNS = 1;
const DEFAULT_RUNS = 20;

/** A hung call must not block the page. */
const CALL_TIMEOUT_MS = 60_000;
const RELEASE_TIMEOUT_MS = 15_000;
/** C4: with `n_predict` undefined electron never ends (context shift), so the check is bounded. */
const C4_MAX_TOKENS = 32;
const C4_MAX_MS = 10_000;
/** C6: llama.cpp pads n_ctx 64 to 256 on web, so the prompt must be well beyond that. */
const C6_PROMPT_TOKENS = 600;
/** C6: the rejection must be the context-size error (web, native), not any error. */
const C6_REJECTION = /exceeds the available context size/i;
/** C2 on web: upper bound of masked non-UTF-8 tokens (192 for GPT-2), with some margin. */
const WEB_MAX_MASKED_TOKENS = 256;
const N_PROBS_START = 2000;
/** L1: a reserved context id, far from the ids of LlamaContext's counter. */
const L1_ID = 9000;
/**
 * L1: how long the load runs before it is released. Electron loads a local GGUF in ~200 ms: release right after the
 * initContext is sent (IPC keeps the order), so the release lands during the load. Web loads a Blob in ~400-500 ms:
 * 300 ms lets wllama start its worker, so the release exercises `exit()`.
 */
const L1_RELEASE_AFTER_MS = isElectron ? 0 : 300;

// Same constants as llamaWordPrediction.ts
const MAX_START_TOKENS = 3;
const MAX_TOKENS_PER_WORD = 5;
const CONTINUATIONS_PER_STEP = 3;
const MAX_LIVE_BRANCHES = 2;
const MIN_BRANCH_PROBABILITY = 0.001;

const PROMPTS = {
  fr: ['', 'Le chat est', 'Je voudrais aller à la', 'Il fait très'],
  en: ['', 'The cat is', 'I would like to go to the'],
  pt: ['', 'O gato está', 'Eu gostaria de ir para a'],
};

const PRESETS = {
  fr: 'https://huggingface.co/Matheusrdsantos/gpt2-french-small-GGUF/resolve/main/gpt2-french-small-q8_0.gguf',
  en: 'https://huggingface.co/deepshika/distilgpt2-Q4_K_M-GGUF/resolve/main/distilgpt2-q4_k_m.gguf',
  pt: 'https://huggingface.co/Matheusrdsantos/fine-tuned-gpt2-portuguese-GGUF/resolve/main/fine-tuned-gpt2-portuguese-q8_0.gguf',
};

// Local GGUF files prefilled on electron/native (they cannot load from a URL). The folder comes from
// VITE_LOCAL_MODELS_DIR in example-app/.env.local (not committed, read at build time); without it the
// model field starts empty.
const LOCAL_MODELS_DIR = (import.meta.env.VITE_LOCAL_MODELS_DIR ?? '').replace(/\/+$/, '');
const LOCAL_MODEL_FILES = {
  fr: 'gpt2-french-small-q8_0.gguf',
  en: 'distilgpt2-q4_k_m.gguf',
  pt: 'fine-tuned-gpt2-portuguese-q8_0.gguf',
};
/** @param {string} lang */
const localPreset = (lang) => (LOCAL_MODELS_DIR ? `${LOCAL_MODELS_DIR}/${LOCAL_MODEL_FILES[lang]}` : '');

// Prompts known to hit a token whose piece is not valid UTF-8 with the FR model (they made wllama 4
// crash in pre-sampling mode). Harmless with the other models.
const NON_UTF8_PROMPTS = ['Bonjour, je', "Aujourd'hui il fait", 'Hier soir, nous'];

/**
 * Per-platform exceptions accepted by the plan: the check still runs and records its result, but a
 * failure does not count as unexpected.
 * @type {Record<string, Record<string, string>>}
 */
const EXPECTED_EXCEPTIONS = {
  electron: {
    C2: 'electron: probabilities are taken after the sampler chain and may be fewer than n_probs',
    C6: 'electron: the context is shifted silently instead of rejecting',
    C9: 'electron: no BOS is added and special-token text is not parsed by completion',
  },
  web: {
    'C7-probs': 'not testable on web (masked mode ignores logit_bias when n_probs > 0)',
  },
};

/** @typedef {{ tok_str: string, prob: number }} TokenProb */
/** @typedef {{ content: string, probs: TokenProb[] }} StepProbs */
/** @typedef {{ word: string, probability: number }} WordCandidate */
/** @typedef {{ id: string, pass: boolean | null, expectedException: string | null, informative?: boolean, detail: unknown }} CheckResult */
/** @typedef {{ name: string, ok: boolean, info?: unknown }} Assertion */

// a punctuation or a space means the word is over
const isWordBoundary = (/** @type {string} */ token) => /[.,«»?!@#$%\s]/.test(token);

/** @param {string} id */
const byId = (id) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} not found`);
  return el;
};

/** @param {number | null} value */
const round = (value) => (value === null ? null : Math.round(value * 100) / 100);

/** @param {number[]} values */
const percentile = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  // nearest-rank
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1];
};

/** @param {number[]} values */
const stats = (values) => ({
  count: values.length,
  p50: round(percentile(values, 50)),
  p95: round(percentile(values, 95)),
  max: round(values.length ? Math.max(...values) : null),
  mean: round(values.length ? values.reduce((a, b) => a + b, 0) / values.length : null),
});

const errorMessage = (/** @type {unknown} */ err) => (err instanceof Error ? err.message : String(err));

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} label
 * @param {() => void} [onTimeout]
 * @returns {Promise<T>}
 */
const withTimeout = (promise, ms, label, onTimeout) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        onTimeout?.();
      } catch {
        // best effort
      }
      reject(new Error(`${label}: timed out after ${ms} ms`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });

/**
 * `completion` with a timeout guard (it stops the generation on timeout). `onEvent` receives the
 * `onToken` payloads; the listener is only registered when `listen` or `onEvent` is set, because it
 * changes `emit_partial_completion`.
 * @param {LlamaContext} context
 * @param {Record<string, unknown>} params
 * @param {{ listen?: boolean, timeoutMs?: number, onEvent?: (tokenResult: any, count: number) => void }} [options]
 */
const complete = async (context, params, { listen = false, timeoutMs = CALL_TIMEOUT_MS, onEvent } = {}) => {
  /** @type {any[]} */
  const events = [];
  const start = performance.now();
  const call = context.completion({
    ...params,
    ...(listen || onEvent
      ? {
          onToken: (/** @type {any} */ event) => {
            events.push(event.tokenResult);
            onEvent?.(event.tokenResult, events.length);
          },
        }
      : {}),
  });
  const result = await withTimeout(call, timeoutMs, 'completion', () => {
    context.stopCompletion().catch(() => undefined);
  });
  return { result, events, ms: performance.now() - start };
};

/** @param {any} result @returns {StepProbs[]} */
const stepsOf = (result) => (Array.isArray(result?.completion_probabilities) ? result.completion_probabilities : []);

/**
 * @param {Assertion[]} assertions
 * @param {Record<string, unknown>} [evidence]
 */
const verdict = (assertions, evidence = {}) => {
  const failed = assertions.filter((a) => !a.ok);
  return {
    pass: failed.length === 0,
    detail: {
      ...evidence,
      failedAssertions: failed.map((a) => (a.info === undefined ? a.name : `${a.name}: ${JSON.stringify(a.info)}`)),
    },
  };
};

/**
 * Builds a prompt of at least `minTokens` tokens.
 * @param {LlamaContext} context
 */
const buildLongPrompt = async (context, minTokens) => {
  const sentence = 'Le chat est sur le tapis et il dort. ';
  let text = sentence.repeat(40);
  let count = (await context.tokenize(text)).tokens.length;
  for (let i = 0; i < 10 && count < minTokens; i++) {
    text += sentence.repeat(Math.ceil((minTokens - count) / 8));
    count = (await context.tokenize(text)).tokens.length;
  }
  return { text, count };
};

/**
 * Id of `<|endoftext|>` (an EOG token for GPT-2 models), robust to a wrong bos/eos metadata:
 * the special text is tokenized with special tokens parsed.
 * @param {LlamaContext} context
 * @returns {Promise<number | null>}
 */
const findEogId = async (context) => {
  const { tokens } = await context.tokenize('<|endoftext|>', true);
  return tokens.length === 1 ? tokens[0] : null;
};

/**
 * Logit bias that forces `eogId`. Web/native: a +100 bias. Electron: node-llama-cpp ignores any bias on
 * EOG tokens, so every other token is banned instead.
 * @param {number} eogId
 * @param {number} nVocab
 * @returns {[number, number | false][]}
 */
const forceEogBias = (eogId, nVocab) => {
  if (!isElectron) return [[eogId, 100]];
  /** @type {[number, number | false][]} */
  const bias = [];
  for (let id = 0; id < nVocab; id++) if (id !== eogId) bias.push([id, false]);
  return bias;
};

/**
 * @typedef {{
 *   context: LlamaContext,
 *   lang: keyof typeof PROMPTS,
 *   samplePrompt: string,
 *   nVocab: number,
 *   eogId: number | null,
 *   loadParams: import('@cantoo/capacitor-llama').ContextParams,
 * }} CheckEnv
 */

/** @param {CheckEnv} env */
const checkC1 = async ({ context, samplePrompt }) => {
  const zero = await complete(context, { prompt: samplePrompt, n_predict: 2, n_probs: 0 });
  const unset = await complete(context, { prompt: samplePrompt, n_predict: 1 });
  const three = await complete(context, { prompt: samplePrompt, n_predict: 2, n_probs: 3 });
  const steps = stepsOf(three.result);
  const endsWithEog = steps.length > 0 && steps[steps.length - 1].content === '';
  const maxEntries = 2 + (endsWithEog ? 1 : 0);
  return verdict(
    [
      {
        name: 'n_probs 0 -> completion_probabilities is an empty array',
        ok: Array.isArray(zero.result.completion_probabilities) && zero.result.completion_probabilities.length === 0,
      },
      {
        name: 'n_probs undefined -> completion_probabilities is an empty array',
        ok: Array.isArray(unset.result.completion_probabilities) && unset.result.completion_probabilities.length === 0,
      },
      {
        name: 'n_probs 3, n_predict 2 -> 1-2 entries (+1 for an EOG step)',
        ok: steps.length >= 1 && steps.length <= maxEntries,
        info: steps.length,
      },
      {
        name: 'every entry has 1-3 probs',
        ok: steps.every((s) => s.probs?.length >= 1 && s.probs.length <= 3),
        info: steps.map((s) => s.probs?.length),
      },
    ],
    { entries: steps.map((s) => ({ content: s.content, topProbs: s.probs?.slice(0, 3) })), endsWithEog },
  );
};

/** @param {CheckEnv} env */
const checkC2 = async ({ context, samplePrompt, nVocab }) => {
  const expected = Math.min(N_PROBS_START, nVocab);
  const minLength = isWeb ? Math.min(expected, nVocab - WEB_MAX_MASKED_TOKENS) : expected;
  const prompts = [...NON_UTF8_PROMPTS, samplePrompt, ''];
  /** @type {Assertion[]} */
  const assertions = [];
  const perPrompt = [];
  for (const prompt of prompts) {
    const { result } = await complete(context, { prompt, n_predict: 1, n_probs: N_PROBS_START });
    const steps = stepsOf(result);
    const probs = steps[0]?.probs ?? [];
    let sum = 0;
    let sorted = true;
    let inRange = true;
    for (let i = 0; i < probs.length; i++) {
      const p = probs[i].prob;
      sum += p;
      if (!Number.isFinite(p) || p < 0 || p > 1) inRange = false;
      if (i > 0 && p > probs[i - 1].prob) sorted = false;
    }
    const label = JSON.stringify(prompt);
    assertions.push(
      {
        name: `${label}: ${isWeb ? `${minLength}..${expected}` : expected} probs (web: minus masked non-UTF-8 tokens)`,
        ok: probs.length <= expected && probs.length >= minLength,
        info: probs.length,
      },
      { name: `${label}: sorted by prob descending`, ok: sorted },
      { name: `${label}: every prob in [0, 1]`, ok: inRange },
      { name: `${label}: sum <= 1 + 1e-6`, ok: sum <= 1 + 1e-6, info: sum },
    );
    perPrompt.push({ prompt, length: probs.length, sum, top3: probs.slice(0, 3) });
  }
  return verdict(assertions, {
    expectedLength: expected,
    webRule: isWeb ? `length in [${minLength}, ${expected}] (masked non-UTF-8 tokens are excluded)` : undefined,
    perPrompt,
  });
};

/** @param {CheckEnv} env */
const checkC3 = async ({ context, samplePrompt }) => {
  /** @type {Assertion[]} */
  const assertions = [];
  const runs = [];
  for (const prompt of [samplePrompt, NON_UTF8_PROMPTS[0]]) {
    const { result } = await complete(context, { prompt, n_predict: 5, n_probs: 3 });
    const contents = stepsOf(result).map((s) => s.content);
    const joined = contents.join('');
    const label = JSON.stringify(prompt);
    // A piece of a split multi-byte char can be U+FFFD on its own while `text` is correct (documented).
    const splitPieces = contents.some((c) => c.includes('�'));
    const textMatches = result.text === joined || (splitPieces && result.text.length > 0);
    assertions.push(
      {
        name: `${label}: text === contents.join('')${splitPieces ? ' (tolerated: pieces with U+FFFD)' : ''}`,
        ok: textMatches,
        info: { text: result.text, joined },
      },
      { name: `${label}: no comma-joined artefact`, ok: !(contents.length > 1 && result.text === contents.join(',')) },
      {
        name: `${label}: content === text`,
        ok: result.content === result.text,
        info: { content: result.content, text: result.text },
      },
    );
    runs.push({ prompt, text: result.text, contents, tolerated: splitPieces && result.text !== joined });
  }
  const noProbs = await complete(context, { prompt: samplePrompt, n_predict: 5, n_probs: 0 });
  assertions.push({ name: 'n_probs 0: content === text', ok: noProbs.result.content === noProbs.result.text });
  return verdict(assertions, { runs, noProbsText: noProbs.result.text });
};

/** @param {CheckEnv} env */
const checkC4 = async ({ context, samplePrompt }) => {
  let bounded = false;
  const stop = () => {
    bounded = true;
    context.stopCompletion().catch(() => undefined);
  };
  const timer = setTimeout(stop, C4_MAX_MS);
  try {
    const { result, events, ms } = await complete(
      context,
      { prompt: samplePrompt, n_probs: 1 },
      { onEvent: (_event, count) => count >= C4_MAX_TOKENS && stop(), timeoutMs: C4_MAX_MS + 20_000 },
    );
    const steps = stepsOf(result);
    const endedByEog = steps.length > 0 && steps[steps.length - 1].content === '';
    return verdict(
      [{ name: 'more than 1 token, or ended by EOG', ok: steps.length > 1 || endedByEog, info: steps.length }],
      {
        steps: steps.length,
        onTokenEvents: events.length,
        endedByEog,
        stoppedByBound: bounded,
        bound: `${C4_MAX_TOKENS} tokens or ${C4_MAX_MS} ms (n_predict undefined)`,
        ms: round(ms),
        text: result.text,
      },
    );
  } finally {
    clearTimeout(timer);
  }
};

/** @param {CheckEnv} env */
const checkC5 = async ({ context }) => {
  const { result } = await complete(context, { prompt: '', n_predict: 1, n_probs: 5 });
  const steps = stepsOf(result);
  return verdict(
    [
      { name: 'one step', ok: steps.length === 1, info: steps.length },
      { name: '5 probs', ok: steps[0]?.probs?.length === 5, info: steps[0]?.probs?.length },
    ],
    { top5: steps[0]?.probs?.slice(0, 5) },
  );
};

/** @param {CheckEnv} env */
const checkC6 = async ({ context }) => {
  const { text, count } = await buildLongPrompt(context, C6_PROMPT_TOKENS);
  try {
    const { result } = await complete(context, { prompt: text, n_predict: 1 });
    return {
      pass: false,
      detail: {
        promptTokens: count,
        n_ctx: N_CTX,
        resolved: true,
        generated: result.text,
        note: 'expected a rejection',
      },
    };
  } catch (err) {
    const message = errorMessage(err);
    // a timeout is not a rejection of the prompt
    const timedOut = /timed out/.test(message);
    const contextSizeError = C6_REJECTION.test(message);
    return {
      pass: !timedOut && contextSizeError,
      detail: { promptTokens: count, n_ctx: N_CTX, rejected: !timedOut, contextSizeError, error: message },
    };
  }
};

/**
 * @param {CheckEnv} env
 * @param {number} nProbs
 */
const forcedEog = async ({ context, samplePrompt, nVocab, eogId }, nProbs) => {
  if (eogId === null) throw new Error('could not find the id of <|endoftext|>');
  return complete(
    context,
    { prompt: samplePrompt, n_predict: 5, n_probs: nProbs, logit_bias: forceEogBias(eogId, nVocab) },
    { listen: true },
  );
};

/** @param {CheckEnv} env */
const checkC7 = async (env) => {
  const { result, events } = await forcedEog(env, 0);
  return verdict(
    [
      { name: "text === ''", ok: result.text === '', info: result.text },
      { name: 'no onToken event', ok: events.length === 0, info: events.length },
      { name: 'completion_probabilities is empty (n_probs 0)', ok: stepsOf(result).length === 0 },
    ],
    {
      eogId: env.eogId,
      bias: isElectron ? 'every other token banned (electron ignores biases on EOG tokens)' : '[[eogId, 100]]',
    },
  );
};

/** @param {CheckEnv} env */
const checkC7Probs = async (env) => {
  const { result, events } = await forcedEog(env, 3);
  const steps = stepsOf(result);
  return verdict(
    [
      { name: 'one entry', ok: steps.length === 1, info: steps.length },
      { name: "entry content === ''", ok: steps[0]?.content === '', info: steps[0]?.content },
      { name: 'entry has probs', ok: (steps[0]?.probs?.length ?? 0) >= 1 },
      { name: "text === ''", ok: result.text === '', info: result.text },
      { name: 'no onToken event', ok: events.length === 0, info: events.length },
    ],
    { eogId: env.eogId, step: steps[0] && { content: steps[0].content, topProbs: steps[0].probs?.slice(0, 3) } },
  );
};

/** @param {CheckEnv} env */
const checkC8 = async ({ context, samplePrompt }) => {
  const noProbs = await complete(context, { prompt: samplePrompt, n_predict: 3, n_probs: 0 }, { listen: true });
  const withProbs = await complete(context, { prompt: samplePrompt, n_predict: 3, n_probs: 3 }, { listen: true });
  const hasProbs = (/** @type {any} */ e) =>
    Array.isArray(e.completion_probabilities) && e.completion_probabilities.length > 0;
  return verdict(
    [
      { name: 'n_probs 0: at least one onToken event', ok: noProbs.events.length >= 1, info: noProbs.events.length },
      { name: 'n_probs 0: no event carries probs', ok: noProbs.events.every((e) => !hasProbs(e)) },
      {
        name: 'n_probs 3: at least one onToken event',
        ok: withProbs.events.length >= 1,
        info: withProbs.events.length,
      },
      { name: 'n_probs 3: every event carries probs', ok: withProbs.events.every(hasProbs) },
    ],
    {
      // electron can report U+FFFD for a split multi-byte char here while `text` is correct
      noProbsTokens: noProbs.events.map((e) => e.token),
      withProbsTokens: withProbs.events.map((e) => e.token),
    },
  );
};

/** @param {CheckEnv} env */
const checkC9 = async ({ context, eogId }) => {
  const text = 'Le chat<|endoftext|>est';
  const parsed = (await context.tokenize(text, true)).tokens;
  const plain = (await context.tokenize(text, false)).tokens;
  // completion level: '<|endoftext|>' parsed as the special token must behave like the '' start token
  const empty = await complete(context, { prompt: '', n_predict: 1, n_probs: 5 });
  const special = await complete(context, { prompt: '<|endoftext|>', n_predict: 1, n_probs: 5 });
  const top = (/** @type {any} */ r) => stepsOf(r.result)[0]?.probs?.slice(0, 5) ?? [];
  const emptyTop = top(empty);
  const specialTop = top(special);
  const sameTop =
    emptyTop.length > 0 &&
    emptyTop.every((p, i) => p.tok_str === specialTop[i]?.tok_str && Math.abs(p.prob - specialTop[i].prob) < 1e-3);
  return {
    pass: sameTop,
    detail: {
      note: "informative: '<|endoftext|>' as the prompt is expected to behave like '' (start token) when special-token text is parsed",
      eogId,
      tokenizeSpecialTrue: parsed,
      tokenizeSpecialFalse: plain,
      specialTextParsedByTokenize: eogId !== null && parsed.includes(eogId),
      emptyPromptTop5: emptyTop,
      endoftextPromptTop5: specialTop,
    },
  };
};

/**
 * C10: `stopCompletion()` after the first `onToken` resolves with the partial result. With `n_probs > 0`
 * (the consumer's case) there is one `completion_probabilities` entry per `onToken` event, plus a final
 * end-of-generation entry if one was sampled before the stop (C7).
 * @param {CheckEnv} env
 * @param {number} nProbs
 */
const checkStop = async ({ context, samplePrompt }, nProbs) => {
  let stopped = false;
  const { result, events } = await complete(
    context,
    { prompt: samplePrompt, n_predict: 50, n_probs: nProbs },
    {
      onEvent: () => {
        if (stopped) return;
        stopped = true;
        context.stopCompletion().catch(() => undefined);
      },
    },
  );
  // the context must stay usable
  const after = await complete(context, { prompt: samplePrompt, n_predict: 1, n_probs: nProbs });
  const steps = stepsOf(result);
  const endedByEog = steps.length === events.length + 1 && steps[steps.length - 1]?.content === '';
  /** @type {Assertion[]} */
  const assertions = [
    { name: 'resolves after stopCompletion()', ok: typeof result?.text === 'string' },
    { name: 'stopped before n_predict', ok: events.length >= 1 && events.length < 50, info: events.length },
    { name: 'the context is usable afterwards', ok: typeof after.result?.text === 'string' },
  ];
  if (nProbs > 0) {
    assertions.push({
      name: 'one completion_probabilities entry per step (onToken event, + EOG step)',
      ok: steps.length === events.length || endedByEog,
      info: { entries: steps.length, onTokenEvents: events.length },
    });
  }
  return verdict(assertions, { onTokenEvents: events.length, entries: steps.length, endedByEog, text: result.text });
};

/**
 * L1: a release during initContext cancels the load and frees the id at once (see `releaseContext` in
 * src/definitions.ts). Calls the plugin directly with a reserved id: initContext, release after
 * L1_RELEASE_AFTER_MS, then initContext with the same id right away. Not supported on android/iOS.
 * @param {CheckEnv} env
 */
const checkL1 = async ({ loadParams }) => {
  if (!isWeb && !isElectron) {
    return { pass: null, detail: `not run: a release during initContext is not supported on ${platform}` };
  }
  // Electron wraps the message ("Error invoking remote method ...: Error: <message>"): match, do not compare.
  const releasedMessage = new RegExp(`Context released while loading: ${L1_ID}\\b`);
  const start = performance.now();
  const first = Llama.initContext({ ...loadParams, id: L1_ID }).then(
    () => ({ ok: true, ms: performance.now() - start, error: null }),
    (err) => ({ ok: false, ms: performance.now() - start, error: errorMessage(err) }),
  );
  await new Promise((resolve) => setTimeout(resolve, L1_RELEASE_AFTER_MS));
  const releaseStart = performance.now();
  const release = Llama.releaseContext({ id: L1_ID }).then(
    () => ({ ok: true, ms: performance.now() - releaseStart, error: null }),
    (err) => ({ ok: false, ms: performance.now() - releaseStart, error: errorMessage(err) }),
  );
  const secondStart = performance.now();
  const second = Llama.initContext({ ...loadParams, id: L1_ID }).then(
    () => ({ ok: true, ms: performance.now() - secondStart, error: null }),
    (err) => ({ ok: false, ms: performance.now() - secondStart, error: errorMessage(err) }),
  );
  const [firstResult, releaseResult, secondResult] = await withTimeout(
    Promise.all([first, release, second]),
    CALL_TIMEOUT_MS,
    'L1',
  );
  if (secondResult.ok) {
    await withTimeout(Llama.releaseContext({ id: L1_ID }), RELEASE_TIMEOUT_MS, 'L1 release');
  }
  const afterRelease = await Llama.tokenize({ id: L1_ID, text: 'a' }).then(
    () => 'the context is still registered',
    (err) => errorMessage(err),
  );
  // A tiny cached model can finish loading before the release: then the release frees a loaded context.
  const loadFinishedFirst = firstResult.ok;
  const timings = {
    releaseMs: round(releaseResult.ms),
    loadMs: round(secondResult.ms),
    firstInitMs: round(firstResult.ms),
    firstInit: firstResult.ok ? 'resolved' : firstResult.error,
    ...(loadFinishedFirst ? { note: 'load finished before release' } : {}),
  };
  console.log('[conformance] L1', { ...timings, secondInit: secondResult.ok ? 'resolved' : secondResult.error });
  const result = verdict(
    [
      {
        name: 'the second initContext with the same id resolves (no "Context already exists")',
        ok: secondResult.ok,
        info: secondResult.error,
      },
      {
        name: 'the first initContext rejects with "Context released while loading" (or finished before the release)',
        ok: loadFinishedFirst || releasedMessage.test(firstResult.error ?? ''),
        info: firstResult.error,
      },
      { name: 'releaseContext resolves', ok: releaseResult.ok, info: releaseResult.error },
      {
        name: 'nothing is left after releasing the second context',
        ok: /Context not found/.test(afterRelease),
        info: afterRelease,
      },
    ],
    timings,
  );
  // The cancel path did not run: report it as not run rather than as a pass (unless something else failed).
  return loadFinishedFirst && result.pass
    ? { pass: null, detail: { ...result.detail, note: 'not exercised: the load finished before the release' } }
    : result;
};

/** @type {{ id: string, informative?: boolean, run: (env: CheckEnv) => Promise<{ pass: boolean | null, detail: unknown }> }[]} */
const CHECKS = [
  { id: 'C1', run: checkC1 },
  { id: 'C2', run: checkC2 },
  { id: 'C3', run: checkC3 },
  { id: 'C4', run: checkC4 },
  { id: 'C5', run: checkC5 },
  { id: 'C6', run: checkC6 },
  { id: 'C7', run: checkC7 },
  {
    id: 'C7-probs',
    run: async (env) => {
      if (isWeb) return { pass: null, detail: 'not run: the masked mode ignores user logit_bias when n_probs > 0' };
      return checkC7Probs(env);
    },
  },
  { id: 'C8', run: checkC8 },
  { id: 'C9', informative: true, run: checkC9 },
  { id: 'C10', run: (env) => checkStop(env, 0) },
  { id: 'C10-probs', run: (env) => checkStop(env, 3) },
  // Last: it loads the model a second time.
  { id: 'L1', run: checkL1 },
];

/**
 * Runs one check; a failure or exception never stops the others.
 * @param {(typeof CHECKS)[number]} check
 * @param {CheckEnv} env
 * @returns {Promise<CheckResult>}
 */
const runCheck = async (check, env) => {
  const expectedException = EXPECTED_EXCEPTIONS[platform]?.[check.id] ?? null;
  const base = { id: check.id, expectedException, ...(check.informative ? { informative: true } : {}) };
  try {
    const { pass, detail } = await check.run(env);
    return { ...base, pass, detail };
  } catch (err) {
    return { ...base, pass: false, detail: { error: errorMessage(err) } };
  }
};

/** @param {CheckResult[]} checks */
const summarizeChecks = (checks) => {
  const counted = checks.filter((c) => !c.informative && c.pass !== null);
  const failed = counted.filter((c) => !c.pass);
  return {
    total: checks.length,
    passed: counted.filter((c) => c.pass).length,
    failedExpected: failed.filter((c) => c.expectedException).map((c) => c.id),
    failedUnexpected: failed.filter((c) => !c.expectedException).map((c) => c.id),
    notRun: checks.filter((c) => c.pass === null).map((c) => c.id),
    informative: checks.filter((c) => c.informative).map((c) => ({ id: c.id, pass: c.pass })),
  };
};

/**
 * Timed `completion` call. Every call is recorded in `durations`, tagged by its kind.
 * @param {LlamaContext} context
 * @param {{ kind: 'top' | 'expansion', durations: Record<string, number[]> }} recorder
 */
const timedCompletion = async (context, recorder, prompt, nProbs) => {
  const { result, ms } = await complete(context, { n_predict: 1, prompt, n_probs: nProbs });
  recorder.durations[recorder.kind].push(ms);
  return result;
};

/**
 * Same algorithm as `completeWordsFromToken` in llamaWordPrediction.ts: follows the most likely
 * continuations of a start token, keeping MAX_LIVE_BRANCHES branches per step.
 * @param {LlamaContext} context
 * @param {{ kind: 'top' | 'expansion', durations: Record<string, number[]> }} recorder
 * @param {string} sentence
 * @param {WordCandidate} start
 * @returns {Promise<WordCandidate[]>}
 */
const completeWordsFromToken = async (context, recorder, sentence, start) => {
  /** @type {WordCandidate[]} */
  const words = [];
  let branches = [start];

  for (let step = 0; step < MAX_TOKENS_PER_WORD && branches.length; step++) {
    /** @type {WordCandidate[]} */
    const nextBranches = [];
    for (const branch of branches) {
      const result = await timedCompletion(context, recorder, sentence + branch.word, CONTINUATIONS_PER_STEP);
      const probs = result.completion_probabilities?.pop()?.probs;
      if (!probs?.length) {
        words.push(branch);
        continue;
      }
      let isComplete = false;
      for (const continuation of probs) {
        const probability = branch.probability * continuation.prob;
        if (isWordBoundary(continuation.tok_str)) isComplete = true;
        else if (probability >= MIN_BRANCH_PROBABILITY)
          nextBranches.push({ word: branch.word + continuation.tok_str, probability });
      }
      if (isComplete) words.push(branch);
    }
    branches = nextBranches.sort((a, b) => b.probability - a.probability).slice(0, MAX_LIVE_BRANCHES);
  }
  // branches that reached the token limit are kept as they are
  words.push(...branches);
  return words;
};

/**
 * One simulated word prediction: 1 completion with n_probs: 2000 plus the word expansions.
 * The real code only expands tokens matching what the user typed; here the user is assumed to
 * have typed a letter, so the first MAX_START_TOKENS tokens starting with a letter are expanded.
 * @param {LlamaContext} context
 * @param {string} prompt
 */
const runSequence = async (context, prompt) => {
  /** @type {{ kind: 'top' | 'expansion', durations: Record<string, number[]> }} */
  const recorder = { kind: 'top', durations: { top: [], expansion: [] } };
  const sequenceStart = performance.now();

  const res = await timedCompletion(context, recorder, prompt, N_PROBS_START);
  /** @type {TokenProb[]} */
  const probs = res.completion_probabilities?.[0]?.probs ?? [];

  recorder.kind = 'expansion';
  const selected = probs.filter((tk) => /^\s?\p{L}/u.test(tk.tok_str)).slice(0, MAX_START_TOKENS);
  const l1Norm = selected.reduce((sum, tk) => sum + Math.abs(tk.prob), 0);
  /** @type {WordCandidate[]} */
  const candidates = [];
  for (const tk of selected) {
    const probability = l1Norm > 0 ? tk.prob / l1Norm : tk.prob;
    candidates.push(...(await completeWordsFromToken(context, recorder, prompt, { word: tk.tok_str, probability })));
  }
  candidates.sort((a, b) => b.probability - a.probability);

  return {
    sequenceMs: performance.now() - sequenceStart,
    topMs: recorder.durations.top,
    expansionMs: recorder.durations.expansion,
    startTokens: selected,
    words: candidates.slice(0, 10),
  };
};

/**
 * Latency of the simulated word prediction sequence (`runs` timed runs after the warm-up).
 * @param {LlamaContext} context
 * @param {string[]} prompts
 * @param {number} runs
 * @param {(message: string) => void} log
 */
const runLatency = async (context, prompts, runs, log) => {
  for (let i = 0; i < WARMUP_RUNS; i++) {
    log(`Latency: warm-up ${i + 1}/${WARMUP_RUNS} ...`);
    for (const prompt of prompts) await runSequence(context, prompt);
  }

  const perPrompt = prompts.map((prompt) => ({
    prompt,
    first: /** @type {Awaited<ReturnType<typeof runSequence>> | null} */ (null),
    sequenceMs: /** @type {number[]} */ ([]),
    topMs: /** @type {number[]} */ ([]),
    expansionMs: /** @type {number[]} */ ([]),
  }));

  for (let run = 0; run < runs; run++) {
    log(`Latency: run ${run + 1}/${runs} ...`);
    for (const entry of perPrompt) {
      const result = await runSequence(context, entry.prompt);
      entry.first ??= result;
      entry.sequenceMs.push(result.sequenceMs);
      entry.topMs.push(...result.topMs);
      entry.expansionMs.push(...result.expansionMs);
    }
  }

  const all = (/** @type {'sequenceMs' | 'topMs' | 'expansionMs'} */ key) => perPrompt.flatMap((e) => e[key]);
  return {
    runs,
    warmupRuns: WARMUP_RUNS,
    // times in ms
    summary: {
      // every completion call
      call: stats([...all('topMs'), ...all('expansionMs')]),
      // completion with n_probs: 2000
      callTop: stats(all('topMs')),
      // completions with n_probs: 3 (word expansion)
      callExpansion: stats(all('expansionMs')),
      // 1 call with n_probs: 2000 + all the expansion calls, i.e. what a keystroke costs
      sequence: stats(all('sequenceMs')),
    },
    prompts: perPrompt.map((entry) => ({
      prompt: entry.prompt,
      startTokens: entry.first?.startTokens,
      words: entry.first?.words,
      expansionCalls: entry.first?.expansionMs.length,
      callTop: stats(entry.topMs),
      callExpansion: stats(entry.expansionMs),
      sequence: stats(entry.sequenceMs),
    })),
  };
};

/**
 * Metadata with arrays (token lists, merges) replaced by `{ length }` and without long strings (chat
 * templates), at any depth: web (wllama) returns flat keys such as `tokenizer.ggml.tokens`, electron
 * (node-llama-cpp) nested objects.
 * @param {unknown} value
 * @returns {unknown}
 */
const smallMetadata = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === 'string' && child.length > 200) continue;
    out[key] = Array.isArray(child) ? { length: child.length } : smallMetadata(child);
  }
  return out;
};

/**
 * Model info for the report: the metadata without the big arrays (tokens, merges, ...) and long strings.
 * @param {LlamaContext} context
 */
const describeModel = (context) => {
  const { metadata, ...model } = context.model;
  return {
    ...model,
    chatTemplates: undefined,
    metadata: smallMetadata(metadata),
    gpu: context.gpu,
    reasonNoGPU: context.reasonNoGPU,
  };
};

/**
 * Versions of the code under test, read from the package.json files resolved by vite. The plugin bundles
 * its own `@wllama/wllama` (pinned exactly in its dependencies); the example app resolves the copy in its
 * own node_modules, so both are recorded to spot a stale copy.
 */
const runtimeVersions = () => ({
  plugin: pluginPackage.version,
  wllama: isWeb
    ? {
        resolvedByExampleApp: wllamaPackage.version,
        pinnedByPlugin: pluginPackage.dependencies?.['@wllama/wllama'] ?? null,
      }
    : null,
});

/**
 * @param {string} modelSource url (web) or absolute path (electron/native)
 * @param {{ lang: keyof typeof PROMPTS, nThreads: number, nGpuLayers: number | undefined, runs: number }} options
 * @param {(message: string) => void} log
 */
const runConformance = async (modelSource, { lang, nThreads, nGpuLayers, runs }, log) => {
  /** @type {string | Blob} */
  let model = modelSource;
  if (isWeb) {
    log(`Downloading ${modelSource} ...`);
    const response = await fetch(modelSource);
    if (!response.ok) throw new Error(`Download failed: ${response.status} ${response.statusText}`);
    model = await response.blob();
    log(`Downloaded ${(model.size / 1024 / 1024).toFixed(1)} MiB`);
  }

  log('Loading model ...');
  const loadParams = {
    model,
    n_ctx: N_CTX,
    n_threads: nThreads,
    // undefined = platform default
    ...(nGpuLayers === undefined ? {} : { n_gpu_layers: nGpuLayers }),
  };
  const loadStart = performance.now();
  const context = await LlamaContext.from(loadParams);
  const loadMs = performance.now() - loadStart;

  try {
    const prompts = PROMPTS[lang];
    const nVocab = context.model.nVocab;
    const env = {
      context,
      lang,
      samplePrompt: prompts[1],
      nVocab,
      eogId: await findEogId(context).catch(() => null),
      loadParams,
    };

    /** @type {CheckResult[]} */
    const checks = [];
    for (const [index, check] of CHECKS.entries()) {
      log(`Check ${check.id} (${index + 1}/${CHECKS.length}) ...`);
      checks.push(await runCheck(check, env));
    }

    // top-5 per prompt (what the consumer reads); parity across platforms is informative
    /** @type {{ prompt: string, nProbsReturned?: number, top5?: TokenProb[], error?: string }[]} */
    const top5 = [];
    for (const prompt of prompts) {
      log(`Top-5 ${JSON.stringify(prompt)} ...`);
      try {
        const { result } = await complete(context, { prompt, n_predict: 1, n_probs: N_PROBS_START });
        const probs = stepsOf(result)[0]?.probs ?? [];
        top5.push({ prompt, nProbsReturned: probs.length, top5: probs.slice(0, 5) });
      } catch (err) {
        top5.push({ prompt, error: errorMessage(err) });
      }
    }

    /** @type {Awaited<ReturnType<typeof runLatency>> | { error: string } | null} */
    let latency = null;
    if (runs > 0) {
      try {
        latency = await runLatency(context, prompts, runs, log);
      } catch (err) {
        latency = { error: errorMessage(err) };
      }
    }

    return {
      platform,
      runtimeVersions: runtimeVersions(),
      userAgent: navigator.userAgent,
      crossOriginIsolated: typeof crossOriginIsolated === 'undefined' ? null : crossOriginIsolated,
      n_threads: nThreads,
      n_gpu_layers: nGpuLayers ?? 'platform default',
      n_ctx: N_CTX,
      model: modelSource,
      modelSizeBytes: model instanceof Blob ? model.size : null,
      modelInfo: describeModel(context),
      eogId: env.eogId,
      lang,
      date: new Date().toISOString(),
      loadMs: round(loadMs),
      summary: summarizeChecks(checks),
      checks,
      top5,
      latency,
    };
  } finally {
    await withTimeout(context.release(), RELEASE_TIMEOUT_MS, 'release').catch((err) =>
      console.warn('[conformance] release failed', err),
    );
  }
};

/** Safari has no showSaveFilePicker: use a Blob URL with <a download>. */
const downloadJson = (/** @type {string} */ json, /** @type {string} */ filename) => {
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

/** Parses an integer input; empty or invalid -> `fallback`. */
const parseIntInput = (/** @type {string} */ value, /** @type {number | undefined} */ fallback, min = 0) => {
  if (value.trim() === '') return fallback;
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) ? Math.max(min, parsed) : fallback;
};

const setup = () => {
  const modelInput = /** @type {HTMLInputElement} */ (byId('confModel'));
  const langSelect = /** @type {HTMLSelectElement} */ (byId('confLang'));
  const threadsInput = /** @type {HTMLInputElement} */ (byId('confThreads'));
  const gpuLayersInput = /** @type {HTMLInputElement} */ (byId('confGpuLayers'));
  const runsInput = /** @type {HTMLInputElement} */ (byId('confRuns'));
  const runBtn = /** @type {HTMLButtonElement} */ (byId('confRun'));
  const downloadBtn = /** @type {HTMLButtonElement} */ (byId('confDownload'));
  const output = byId('confOutput');

  modelInput.placeholder = isWeb ? 'GGUF url' : 'Absolute path of the GGUF file';
  const applyPreset = () => {
    const lang = /** @type {keyof typeof PRESETS} */ (langSelect.value);
    modelInput.value = isWeb ? PRESETS[lang] : localPreset(lang);
  };
  applyPreset();
  langSelect.addEventListener('change', applyPreset);

  /** @type {string | undefined} */
  let lastJson;
  /** @type {string} */
  let lastFilename = 'conformance.json';

  runBtn.addEventListener('click', async () => {
    const modelSource = modelInput.value.trim();
    if (!modelSource) {
      output.textContent = 'Fill the model url/path.';
      return;
    }
    runBtn.disabled = true;
    downloadBtn.disabled = true;
    lastJson = undefined;
    try {
      const lang = /** @type {keyof typeof PROMPTS} */ (langSelect.value);
      const nThreads = parseIntInput(threadsInput.value, 1, 1) ?? 1;
      const nGpuLayers = parseIntInput(gpuLayersInput.value, undefined, 0);
      const runs = parseIntInput(runsInput.value, DEFAULT_RUNS, 0) ?? DEFAULT_RUNS;
      const log = (/** @type {string} */ message) => {
        output.textContent = message;
        console.log('[conformance]', message);
      };
      const result = await runConformance(modelSource, { lang, nThreads, nGpuLayers, runs }, log);
      lastJson = JSON.stringify(result, null, 2);
      lastFilename = `conformance-${platform}-${lang}-t${nThreads}-${result.date.replace(/[:.]/g, '-')}.json`;
      output.textContent = lastJson;
      downloadBtn.disabled = false;
    } catch (err) {
      console.error('[conformance] failed', err);
      output.textContent = `Conformance run failed: ${errorMessage(err)}`;
    } finally {
      runBtn.disabled = false;
    }
  });

  downloadBtn.addEventListener('click', () => {
    if (lastJson) downloadJson(lastJson, lastFilename);
  });
};

setup();
