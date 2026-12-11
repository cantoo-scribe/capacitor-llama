import type { PluginListenerHandle } from '@capacitor/core';
import type { Llama, Token, TokenBias, SequenceEvaluateOptions } from 'node-llama-cpp';

import type {
  CapacitorLlamaPlugin,
  CompletionParams,
  ContextParams,
  NativeCompletionResult,
  NativeCompletionTokenProb,
  NativeLlamaContext,
  TokenCallback,
  TokenData,
} from '../../src/definitions';

/** How long releaseContext waits for the aborted completion to build its partial result before freeing the model. */
const RELEASE_COMPLETION_TIMEOUT_MS = 5000;

/**
 * Resolves once `promise` settles or `ms` elapse, whichever comes first. Never rejects: the outcome of `promise` is
 * not needed, only that it is done. It does not stop `promise` (the caller aborts it beforehand); it only bounds the
 * wait, and clears its timer when `promise` settles first.
 */
function settledWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    promise.then(done, done);
  });
}

function noop(): void {
  // Nothing to do.
}

/**
 * node-llama-cpp, imported once per process. It is ESM-only and this bundle is CJS: `Function` keeps the bundler from
 * rewriting `import()` into `require()`. A failed import is retried on the next call.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let nlcModule: Promise<typeof import('node-llama-cpp')> | undefined;

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
function loadNLC(): Promise<typeof import('node-llama-cpp')> {
  if (!nlcModule) {
    const loading = Function('return import("node-llama-cpp")')();
    nlcModule = loading;
    loading.catch(() => {
      if (nlcModule === loading) nlcModule = undefined;
    });
  }
  return nlcModule;
}

/**
 * The `Llama` instance shared by every context of the process. Each `getLlama()` call creates a new instance
 * with its own resources and `beforeExit` listener; node-llama-cpp recommends one per application, models and
 * contexts are then loaded from it.
 */
let sharedLlama: Promise<Llama> | undefined;
/** The instance `sharedLlama` resolved to, to tell synchronously whether it was disposed since. */
let sharedLlamaInstance: Llama | undefined;

function getSharedLlama(nlc: { getLlama: () => Promise<Llama> }): Promise<Llama> {
  // A disposed instance (e.g. disposed by the app, or by node-llama-cpp on exit) cannot load models: replaced.
  if (!sharedLlama || sharedLlamaInstance?.disposed) {
    const llama = nlc.getLlama();
    sharedLlama = llama;
    sharedLlamaInstance = undefined;
    llama.then(
      (instance) => {
        if (sharedLlama === llama) sharedLlamaInstance = instance;
      },
      () => {
        // A failure is not cached: a later initContext retries.
        if (sharedLlama === llama) sharedLlama = undefined;
      },
    );
  }
  return sharedLlama;
}

/** An initContext in progress: its load, and the controller that cancels it (releaseContext, releaseAllContexts). */
type PendingInit = { promise: Promise<NativeLlamaContext>; controller: AbortController };

/**
 * `@capacitor-community/electron` registers an IPC handler for every method of this class's prototype, callable from
 * the renderer: the prototype holds only the plugin API (`CapacitorLlamaPlugin`); the helpers are module functions.
 */
export class ElectronLlama implements CapacitorLlamaPlugin {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  contexts: Record<number, import('node-llama-cpp').LlamaContext> = {};
  completionAbortControllers: Record<number, AbortController> = {};
  /** The pending completion of each context, so that releaseContext can wait for its partial result. */
  pendingCompletions: Record<number, Promise<NativeCompletionResult>> = {};
  /**
   * The initContext in progress of each id: a concurrent initContext with the same id is rejected, and
   * releaseContext/releaseAllContexts cancel it through `controller`.
   */
  pendingInits = new Map<number, PendingInit>();
  /** The releaseContext in progress of each id, shared by concurrent calls. */
  pendingReleases = new Map<number, Promise<void>>();
  /**
   * Every release in progress, including one no longer in `pendingReleases` because its id was initialized again, so
   * that releaseAllContexts can wait for all of them.
   */
  releasesInFlight = new Set<Promise<void>>();
  onTokenListeners: TokenCallback[] = [];

  async addListener(eventName: 'onToken', listenerFunc: TokenCallback): Promise<PluginListenerHandle> {
    if (eventName === 'onToken') this.onTokenListeners.push(listenerFunc);
    return {
      remove: async () => {
        const i = this.onTokenListeners.indexOf(listenerFunc);
        if (i >= 0) this.onTokenListeners.splice(i, 1);
      },
    };
  }

  async removeAllListeners(): Promise<void> {
    this.onTokenListeners = [];
  }

  async completion(options: { id: number; params: CompletionParams }): Promise<NativeCompletionResult> {
    const { id } = options;
    const context = getContext(this, id);
    // Registered before any await, so that a stopCompletion (or releaseContext) issued right after completion()
    // aborts this completion.
    const abortController = new AbortController();
    this.completionAbortControllers[id] = abortController;
    const run = runCompletion(this, options, context, abortController);
    this.pendingCompletions[id] = run;
    try {
      return await run;
    } finally {
      if (this.completionAbortControllers[id] === abortController) delete this.completionAbortControllers[id];
      if (this.pendingCompletions[id] === run) delete this.pendingCompletions[id];
    }
  }

  async stopCompletion(options: { id: number }): Promise<void> {
    const controller = this.completionAbortControllers[options.id];
    if (controller) controller.abort();
  }

  async initContext(options: ContextParams & { id: number }): Promise<NativeLlamaContext> {
    const { id } = options;
    // Like native: an id is unique per live context. Checked before any await, so that two concurrent calls with
    // the same id cannot both load a model.
    if (this.contexts[id] || this.pendingInits.has(id)) throw new Error('Context already exists');
    if (typeof options.model !== 'string') throw new Error('Blob models are only supported on web');
    // A release of a previous context with this id may still be freeing its model: a later releaseContext targets
    // this new context, not that release (releaseAllContexts still waits for it, see releasesInFlight).
    this.pendingReleases.delete(id);
    const controller = new AbortController();
    const pending: PendingInit = { promise: loadContext(this, options, options.model, controller.signal), controller };
    this.pendingInits.set(id, pending);
    try {
      return await pending.promise;
    } catch (error) {
      // Fresh error rather than the signal's reason: the abort may surface as any error of node-llama-cpp.
      if (controller.signal.aborted) throw new Error(`Context released while loading: ${id}`);
      throw error;
    } finally {
      // A release may have freed the id already, and a new initContext taken it.
      if (this.pendingInits.get(id) === pending) this.pendingInits.delete(id);
    }
  }

  /**
   * Concurrent calls on the same id share one release, so that each resolves only once the model is freed. On an id
   * whose initContext is in progress, frees the id at once and cancels the load (that initContext rejects); resolves
   * once what the load had allocated is freed.
   */
  releaseContext(options: { id: number }): Promise<void> {
    const { id } = options;
    let release = this.pendingReleases.get(id);
    if (!release) {
      const current = performRelease(this, id).finally(() => {
        this.releasesInFlight.delete(current);
        if (this.pendingReleases.get(id) === current) this.pendingReleases.delete(id);
      });
      release = current;
      this.pendingReleases.set(id, release);
      this.releasesInFlight.add(release);
    }
    return release;
  }

  /**
   * Releases every context, cancels the initContext calls in progress, and waits for the releases already in
   * progress.
   */
  async releaseAllContexts(): Promise<void> {
    const inFlight = [...this.releasesInFlight];
    const ids = new Set([...Object.keys(this.contexts).map(Number), ...this.pendingInits.keys()]);
    await Promise.allSettled([...inFlight, ...[...ids].map((id) => this.releaseContext({ id }))]);
  }

  async detokenize(options: { id: number; tokens: number[] }): Promise<{ text: string }> {
    const context = getContext(this, options.id);
    // TODO: is this typecasting safe?
    return {
      text: context.model.detokenize(options.tokens as Token[], true),
    };
  }

  async tokenize(options: { id: number; text: string; specialTokens?: boolean }): Promise<{ tokens: number[] }> {
    const context = getContext(this, options.id);
    return {
      tokens: context.model.tokenize(options.text, options.specialTokens),
    };
  }

  async getVocab(options: { id: number }): Promise<{ vocab: string[] }> {
    const context = getContext(this, options.id);
    const vocab: string[] = [];
    for (const token of context.model.iterateAllTokens()) {
      const rawText = context.model.detokenize([token]);
      vocab.push(rawText);
    }

    return {
      vocab,
    };
  }
}

// Helpers of ElectronLlama. Module functions rather than methods, so that they are not exposed over IPC (see the
// class JSDoc).

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
function getContext(plugin: ElectronLlama, id: number): import('node-llama-cpp').LlamaContext {
  const context = plugin.contexts[id];
  if (!context) throw new Error(`Context not found: ${id}`);
  return context;
}

function emitToken(plugin: ElectronLlama, contextId: number, tokenResult: TokenData) {
  for (const listener of [...plugin.onTokenListeners]) {
    try {
      listener({ contextId, tokenResult });
    } catch (error) {
      console.error(error);
    }
  }
}

async function runCompletion(
  plugin: ElectronLlama,
  options: { id: number; params: CompletionParams },
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  context: import('node-llama-cpp').LlamaContext,
  abortController: AbortController,
): Promise<NativeCompletionResult> {
  const { id, params } = options;
  const nlc = await loadNLC();
  const { LlamaChatSession, TokenBias } = nlc;
  const isChat = !!params.messages?.length;
  // C10: stopped (or released) before the generation started.
  if (abortController.signal.aborted) {
    return isChat
      ? { content: '', text: '', reasoning_content: '' }
      : { content: '', text: '', reasoning_content: '', completion_probabilities: [] };
  }

  let customBias: TokenBias | undefined;
  if (params.logit_bias?.length) {
    customBias = new TokenBias(context.model.tokenizer);
    params.logit_bias.forEach(([tk, bias]) => {
      // A number is a logit bias, like native (a plain number is a probability-percent bias for TokenBias).
      customBias.set(tk as Token, bias === false ? 'never' : { logit: bias });
    });
  }
  if (isChat) {
    // The caller's messages are left untouched: the last one is the prompt, the others are the history.
    const { messages } = params;
    const lastMessage = messages[messages.length - 1];
    const prompt = lastMessage.content;
    // Checked before getting a sequence, so that nothing is left to release.
    if (!prompt && lastMessage.role === 'user') throw new Error('prompt missing');
    const history = messages
      .slice(0, -1)
      .map((message) => {
        const messageContent = message.content || '';
        if (message.role === 'user' || message.role === 'system') {
          return {
            type: message.role,
            text: messageContent,
          };
        } else if (message.role === 'assistant') {
          return {
            type: 'model' as const,
            response: [messageContent],
          };
        }
      })
      .filter((m) => !!m);
    // eslint-disable-next-line @typescript-eslint/consistent-type-imports
    let sequence: import('node-llama-cpp').LlamaContextSequence | undefined;
    // eslint-disable-next-line @typescript-eslint/consistent-type-imports
    let session: import('node-llama-cpp').LlamaChatSession | undefined;
    let text = '';
    try {
      // Created inside the try, so that whatever was created is disposed if the next step throws.
      sequence = context.getSequence();
      session = new LlamaChatSession({
        contextSequence: sequence,
      });
      session.setChatHistory(history);
      text = await session.prompt(prompt, {
        maxTokens: params.n_predict,
        signal: abortController.signal,
        tokenBias: customBias,
        temperature: params.temperature,
        minP: params.min_p,
        topK: params.top_k,
        topP: params.top_p,
        repeatPenalty: {
          penalty: params.penalty_repeat,
          frequencyPenalty: params.penalty_freq,
          presencePenalty: params.penalty_present,
        },
        onTextChunk: (chunk) => {
          text += chunk;
          // TODO: add completion_probabilities
          emitToken(plugin, id, { token: chunk });
        },
      });
    } catch (error) {
      // An abort (stopCompletion, or releaseContext disposing the context) resolves with what was generated so
      // far, like the raw path (C10).
      if (!abortController.signal.aborted) throw error;
    } finally {
      if (sequence && !sequence.disposed) sequence.dispose();
      if (session && !session.disposed) session.dispose();
    }

    return {
      content: text,
      text,
      reasoning_content: '',
    };
  }

  return rawCompletion(plugin, id, context, context.getSequence(), params, abortController, customBias);
}

/**
 * Raw-prompt completion following the cross-platform contract (C1–C10, see `completion` in
 * definitions.ts). Accepted exceptions: the probabilities are taken after the sampler chain (C2), the
 * context is shifted silently (C6) and the prompt is tokenized without BOS nor special tokens (C9).
 */
async function rawCompletion(
  plugin: ElectronLlama,
  id: number,
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  context: import('node-llama-cpp').LlamaContext,
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  sequence: import('node-llama-cpp').LlamaContextSequence,
  params: CompletionParams,
  abortController: AbortController,
  customBias: TokenBias | undefined,
): Promise<NativeCompletionResult> {
  const { model } = context;
  const nProbs = Math.max(0, params.n_probs ?? 0);
  // `n_predict` undefined, 0 or negative: no limit (until end of generation, abort or end of context).
  const nPredict = params.n_predict && params.n_predict > 0 ? params.n_predict : Infinity;
  const completion_probabilities: NativeCompletionTokenProb[] = [];
  const generatedTokens: Token[] = [];
  const result = (): NativeCompletionResult => {
    // C3: detokenize all the ids at once, so multi-byte characters split across tokens are joined.
    const text = model.detokenize(generatedTokens);
    return {
      content: text,
      text,
      reasoning_content: '',
      completion_probabilities,
    };
  };

  const metadataOptions = {
    probabilities: true,
  } as const;
  const evalOptions: SequenceEvaluateOptions = {
    temperature: params.temperature,
    minP: params.min_p,
    topK: params.top_k,
    topP: params.top_p,
    tokenBias: customBias,
    repeatPenalty: {
      penalty: params.penalty_repeat,
      frequencyPenalty: params.penalty_freq,
      presencePenalty: params.penalty_present,
      punishTokens: [],
    },
    // C7: get the end-of-generation step too, to return its distribution.
    yieldEogToken: true,
  };

  try {
    let tokens = model.tokenize(params.prompt ?? '');
    if (!tokens.length) {
      // C5: an empty prompt evaluates nothing: start from end-of-turn (GPT-2's `<|endoftext|>`; some GGUFs
      // have a wrong BOS), else BOS, else there is nothing to condition on.
      const startToken = model.tokens.eot ?? model.tokens.bos;
      if (startToken == null) return result();
      tokens = [startToken];
    }
    if (abortController.signal.aborted) return result();

    const iterator = sequence.evaluateWithMetadata(tokens, metadataOptions, evalOptions);
    for await (const item of iterator) {
      const probs =
        nProbs > 0
          ? [...item.probabilities.entries()]
              .slice(0, nProbs)
              .map(([tk, prob]) => ({ tok_str: model.detokenize([tk]), prob }))
          : [];

      if (model.isEogToken(item.token)) {
        // C7: keep the distribution of this step, without text and without `onToken`, then stop.
        if (nProbs > 0) completion_probabilities.push({ content: '', probs });
        break;
      }

      generatedTokens.push(item.token);
      const content = model.detokenize([item.token]);
      if (nProbs > 0) {
        // C1, C8: probabilities only when requested.
        const tokenProb: NativeCompletionTokenProb = { content, probs };
        completion_probabilities.push(tokenProb);
        emitToken(plugin, id, { token: content, completion_probabilities: [tokenProb] });
      } else {
        emitToken(plugin, id, { token: content });
      }

      // C10: a stop resolves with what was generated so far.
      if (abortController.signal.aborted || generatedTokens.length >= nPredict) break;
    }
    return result();
  } catch (error) {
    // C10: releaseContext aborts then disposes the context, which rejects the pending evaluation
    // (DisposedError): resolve with what was generated so far, like stopCompletion.
    if (!abortController.signal.aborted) throw error;
    return result();
  } finally {
    !sequence.disposed && sequence.dispose();
  }
}

/**
 * Loads the model, creates its context and registers it. If anything fails after the model is loaded, the model
 * is disposed and nothing is registered. `signal` (releaseContext) aborts the load: the import and the first
 * `getLlama()` cannot be interrupted, so it is checked after them, and before registering.
 */
async function loadContext(
  plugin: ElectronLlama,
  options: ContextParams & { id: number },
  modelPath: string,
  signal: AbortSignal,
): Promise<NativeLlamaContext> {
  const nlc = await loadNLC();
  const llama = await getSharedLlama(nlc);
  if (signal.aborted) throw new Error('aborted');
  // On abort, node-llama-cpp frees what it loaded and rejects.
  const model = await llama.loadModel({
    modelPath,
    gpuLayers: options.n_gpu_layers,
    useMlock: options.use_mlock,
    loadSignal: signal,
  });
  try {
    const context = await model.createContext({
      batchSize: options.n_batch,
      contextSize: options.n_ctx,
      lora: options.lora,
      createSignal: signal,
    });
    // Released while loading (an abort that came too late for node-llama-cpp): the id may already belong to a new
    // initContext. The catch disposes the model and its context.
    if (signal.aborted) throw new Error('aborted');
    const result = contextInfo(model);
    plugin.contexts[options.id] = context;
    return result;
  } catch (error) {
    // Nothing is registered: free the model (and its context, if created), loaded for this context only.
    await model.dispose().catch(noop);
    throw error;
  }
}

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
function contextInfo(model: import('node-llama-cpp').LlamaModel): NativeLlamaContext {
  return {
    gpu: false,
    reasonNoGPU: '',
    model: {
      desc: model.typeDescription,
      isChatTemplateSupported: true,
      chatTemplates: {
        llamaChat: true,
        minja: {
          default: false,
          toolUseCaps: {
            parallelToolCalls: false,
            systemRole: false,
            toolCallId: false,
            toolCalls: false,
            toolResponses: false,
            tools: false,
          },
          toolUse: false,
          defaultCaps: {
            parallelToolCalls: false,
            systemRole: false,
            toolCallId: false,
            toolCalls: false,
            toolResponses: false,
            tools: false,
          },
        },
      },
      metadata: model.fileInfo.metadata,
      nEmbd: model.embeddingVectorSize,
      // Same sources as native: llama_model_n_params (tensor elements) and llama_model_size (tensor bytes).
      nParams: model.fileInsights.totalParameters,
      size: model.size,
      nVocab: vocabSize(model),
    },
  };
}

/**
 * Vocabulary size (native: llama_vocab_n_tokens). node-llama-cpp does not expose it directly, so read it from the
 * GGUF: the tokenizer tokens, else the architecture's vocab_size, else the token embedding tensor [n_embd, n_vocab].
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
function vocabSize(model: import('node-llama-cpp').LlamaModel): number {
  const { metadata, architectureMetadata, fullTensorInfo } = model.fileInfo;
  const tokens = metadata?.tokenizer?.ggml?.tokens?.length;
  if (tokens) return tokens;
  const size = architectureMetadata?.vocab_size;
  if (size) return size;
  const embd = fullTensorInfo?.find((tensor) => tensor.name === 'token_embd.weight')?.dimensions[1];
  if (embd) return Number(embd);
  console.warn('capacitor-llama: could not determine the vocabulary size of', model.filename);
  return 0;
}

async function performRelease(plugin: ElectronLlama, id: number): Promise<void> {
  // Everything up to the first await runs synchronously in releaseContext: the id is free when it returns.
  const context = plugin.contexts[id];
  if (!context) {
    const pending = plugin.pendingInits.get(id);
    if (!pending) {
      console.error('context not found:', id);
      return;
    }
    // Still loading: free the id for a new initContext, cancel the load (its initContext rejects) and wait until it
    // has freed what it allocated.
    plugin.pendingInits.delete(id);
    pending.controller.abort();
    await pending.promise.then(noop, noop);
    return;
  }
  // Registered, but its initContext has not returned yet: it resolves, the id is free now.
  plugin.pendingInits.delete(id);
  // A pending completion resolves with its partial output (see rawCompletion), like stopCompletion.
  const pending = plugin.pendingCompletions[id];
  plugin.completionAbortControllers[id]?.abort();
  delete plugin.contexts[id];
  delete plugin.completionAbortControllers[id];
  delete plugin.pendingCompletions[id];
  !context.disposed && (await context.dispose());
  // The aborted completion builds its partial result with the model (detokenize): let it settle first (bounded, in
  // case it never does), then free the model, which initContext loaded for this context only.
  if (pending) await settledWithin(pending, RELEASE_COMPLETION_TIMEOUT_MS);
  const { model } = context;
  !model.disposed && (await model.dispose());
}
