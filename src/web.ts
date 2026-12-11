import { type PluginListenerHandle, WebPlugin } from '@capacitor/core';
import {
  type ChatCompletionChunk,
  type ChatCompletionParams,
  type LoadModelParams,
  type RawCompletionChunk,
  type RawCompletionParams,
  type StreamParams,
  Wllama,
} from '@wllama/wllama/esm/index.js';
import WasmFromCDN from '@wllama/wllama/esm/wasm-from-cdn.js';

import type {
  CapacitorLlamaPlugin,
  CompletionParams,
  ContextParams,
  NativeCompletionResult,
  NativeCompletionTokenProb,
  NativeLlamaContext,
  TokenCallback,
  TokenData,
} from './definitions';
import { noop } from './utils';

/**
 * Vocabulary of a context, built once from `tokenize(allIds, { withPieces: true })`.
 */
type VocabInfo = {
  /** Piece of each token id, rendered like native's `tok_str`. */
  vocab: string[];
  /** Ids whose piece is not valid UTF-8 on its own: wllama cannot serialize them in probabilities. */
  maskedIds: number[];
  /**
   * Texts a stream chunk of an end-of-generation token can have: `''` (special tokens are not rendered in
   * the generated text) and the piece of each EOG token (e.g. 'frey' for 50256 in GPT-2 GGUFs with a wrong
   * EOS).
   */
  eogPieces: Set<string>;
};

/** One candidate in llama-server's probabilities (`prob` with `post_sampling_probs`, else `logprob`). */
type ServerTokenProb = {
  id: number;
  token: string;
  prob?: number;
  logprob?: number;
};

type ServerStepProbs = ServerTokenProb & {
  top_probs?: ServerTokenProb[];
  top_logprobs?: ServerTokenProb[];
};

/**
 * Actual shape of a raw completion stream chunk (the TS type of wllama declares `logprobs: null`).
 */
type ServerRawChunk = Omit<RawCompletionChunk, 'choices'> & {
  choices: {
    text: string;
    finish_reason: 'stop' | 'length' | 'content_filter' | null;
    logprobs: { content: ServerStepProbs[] } | null;
  }[];
};

/** An initContext in progress: its load, and the controller that cancels it (releaseContext, releaseAllContexts). */
type LoadingSlot = { state: 'loading'; promise: Promise<NativeLlamaContext>; controller: AbortController };

/** A loaded context. */
type ReadySlot = {
  state: 'ready';
  wllama: Wllama;
  /** Its vocabulary, built on first use (see loadVocab). */
  vocab?: Promise<VocabInfo>;
  /** The controller of its pending completion, which stopCompletion and releaseContext abort. */
  completionController?: AbortController;
};

type ContextSlot = LoadingSlot | ReadySlot;

export class CapacitorLlamaWeb extends WebPlugin implements CapacitorLlamaPlugin {
  /**
   * What holds each id: a load in progress or a loaded context. A concurrent initContext with a held id is rejected;
   * releaseContext removes the slot before its first await, so the id is free at once.
   */
  slots = new Map<number, ContextSlot>();
  /** The releaseContext in progress of each id, shared by concurrent calls. */
  pendingReleases = new Map<number, Promise<void>>();
  /**
   * Every release in progress, including one no longer in `pendingReleases` because its id was initialized again, so
   * that releaseAllContexts can wait for all of them.
   */
  releasesInFlight = new Set<Promise<void>>();
  onTokenListeners: TokenCallback[] = [];

  async initContext(options: ContextParams & { id: number }): Promise<NativeLlamaContext> {
    const { id } = options;
    // Like native: an id is unique per live context. Checked before any await, so that two concurrent calls with
    // the same id cannot both load a model.
    if (this.slots.has(id)) throw new Error('Context already exists');
    // A release of a previous context with this id may still be exiting its instance: a later releaseContext
    // targets this new context, not that release (releaseAllContexts still waits for it, see releasesInFlight).
    this.pendingReleases.delete(id);
    const controller = new AbortController();
    const loading: LoadingSlot = {
      state: 'loading',
      promise: this.loadContext(options, controller.signal),
      controller,
    };
    this.slots.set(id, loading);
    try {
      return await loading.promise;
    } catch (error) {
      // Fresh error rather than the signal's reason (undefined before Safari 15.4): the abort surfaces as a download
      // abort, a terminated worker or the check before registering.
      if (controller.signal.aborted) throw new Error(`Context released while loading: ${id}`);
      throw error;
    } finally {
      // On failure, frees the id, unless a release freed it already (and a new initContext may have taken it). On
      // success, loadContext has replaced this slot with the loaded context.
      if (this.slots.get(id) === loading) this.slots.delete(id);
    }
  }

  /**
   * Loads the model in a new wllama instance and registers it. If anything fails, the instance is exited and
   * nothing is registered. `signal` (releaseContext) aborts the download and exits the instance, which terminates
   * its worker and rejects the load; it is checked again before registering.
   */
  private async loadContext(options: ContextParams & { id: number }, signal: AbortSignal): Promise<NativeLlamaContext> {
    if (signal.aborted) throw new Error('aborted');
    const wllama = new Wllama(options.wasmPaths ? { default: options.wasmPaths.wasm } : WasmFromCDN);
    // Covers the Blob load too (no signal there). An exit before wllama creates its worker does nothing: the load
    // then finishes and the check before registering exits the instance.
    const onAbort = () => void wllama.exit().catch(noop);
    signal.addEventListener('abort', onAbort, { once: true });
    // Without `compatWasm`, wllama keeps its default compat build (jsdelivr CDN of the same version).
    if (options.wasmPaths?.compatWasm) wllama.setCompat({ wasm: options.wasmPaths.compatWasm });
    const loadParams: LoadModelParams = {
      n_ctx: options.n_ctx,
      n_batch: options.n_batch,
      n_threads: options.n_threads,
      // undefined: wllama offloads every layer to WebGPU when available.
      n_gpu_layers: options.n_gpu_layers,
      embeddings: options.embedding,
      // wllama does not support iq4_nl for the KV cache.
      cache_type_k: options.cache_type_k !== 'iq4_nl' ? options.cache_type_k : undefined,
      cache_type_v: options.cache_type_v !== 'iq4_nl' ? options.cache_type_v : undefined,
      // One completion at a time per context, like native: the whole KV cache serves one sequence.
      n_parallel: 1,
    };
    const model = options.model;
    try {
      if (model instanceof Blob) {
        await wllama.loadModel([model], loadParams);
      } else {
        await wllama.loadModelFromUrl(model, { ...loadParams, useCache: options.readFromCache, signal });
      }
      const info = wllama.getLoadedContextInfo();
      const metadata = wllama.getModelMetadata().meta;
      const size =
        model instanceof Blob
          ? model.size
          : ((await wllama.modelManager.getModels()).find((m) => m.url === model)?.size ?? 0);
      const context: NativeLlamaContext = {
        // wllama does not report the backend in use.
        gpu: false,
        reasonNoGPU:
          options.n_gpu_layers === 0
            ? 'n_gpu_layers is 0: the model runs on the CPU (wasm)'
            : wllama.isSupportWebGPU()
              ? 'WebGPU offload may be active but is not reported: wllama does not report the backend in use'
              : 'WebGPU is not available in this browser: the model runs on the CPU (wasm)',
        model: {
          desc: [metadata['general.architecture'], metadata['general.size_label']].filter(Boolean).join(' '),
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
          metadata,
          nEmbd: info.n_embd,
          // TODO: how to get the number of parameters?
          nParams: 0,
          size,
          nVocab: info.n_vocab,
        },
      };
      // Released while loading: the id may already belong to a new initContext. The catch exits the instance.
      // Not aborted: the id still holds this load's slot, replaced here by the loaded context.
      if (signal.aborted) throw new Error('aborted');
      this.slots.set(options.id, { state: 'ready', wllama });
      return context;
    } catch (error) {
      await wllama.exit().catch(noop);
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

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
    const slot = this.getReadySlot(options.id);
    const { wllama } = slot;
    const controller = new AbortController();
    slot.completionController = controller;
    try {
      return options.params.messages?.length
        ? await this.chatCompletion(options.id, wllama, options.params, controller.signal)
        : await this.rawCompletion(options.id, wllama, options.params, controller.signal);
    } finally {
      if (slot.completionController === controller) slot.completionController = undefined;
    }
  }

  /**
   * Chat completion, streamed so `onToken` gets each delta and `stopCompletion` keeps the partial text.
   */
  private async chatCompletion(
    id: number,
    wllama: Wllama,
    params: CompletionParams,
    signal: AbortSignal,
  ): Promise<NativeCompletionResult> {
    let text = '';
    const body = {
      messages: (params.messages ?? []).map((message) => ({ role: message.role, content: message.content || '' })),
      n_predict: params.n_predict,
      cache_prompt: true,
      ...this.samplingParams(wllama, params),
      stream: true,
      abortSignal: signal,
      onData: (chunk: ChatCompletionChunk) => {
        const delta = chunk.choices[0]?.delta?.content;
        if (!delta) return;
        text += delta;
        this.emitToken(id, { token: delta });
      },
    };
    try {
      await wllama.createChatCompletion(body as unknown as ChatCompletionParams & StreamParams<ChatCompletionChunk>);
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    return { text, content: text, reasoning_content: '' };
  }

  /**
   * Raw-prompt completion following the cross-platform contract (C1–C10, see `completion` in
   * definitions.ts). It is streamed: wllama rejects on abort, so the output is accumulated per chunk to
   * resolve with it (C10).
   *
   * With `n_probs > 0`, wllama 4 cannot serialize pre-sampling probabilities that include a token whose
   * piece is not valid UTF-8 (`invalid UTF-8 byte`). Those tokens are banned and the probabilities are
   * taken after a neutral sampler chain (temperature 1, no top_k/top_p/min_p): the full distribution
   * minus the banned tokens, renormalized. The user's sampling params and `logit_bias` are ignored then.
   */
  private async rawCompletion(
    id: number,
    wllama: Wllama,
    params: CompletionParams,
    signal: AbortSignal,
  ): Promise<NativeCompletionResult> {
    const nProbs = Math.max(0, params.n_probs ?? 0);
    let text = '';
    const completion_probabilities: NativeCompletionTokenProb[] = [];
    const result = (): NativeCompletionResult => ({
      text,
      content: text,
      reasoning_content: '',
      completion_probabilities,
    });

    let prompt: string | number[] = params.prompt ?? '';
    if (!prompt) {
      // An empty string evaluates nothing in llama-server: start from end-of-turn (GPT-2's
      // `<|endoftext|>`; some GGUFs have a wrong BOS), else BOS, else there is nothing to condition on.
      const eot = wllama.getEOT();
      const bos = wllama.getBOS();
      const startToken = eot >= 0 ? eot : bos;
      if (startToken < 0) return result();
      prompt = [startToken];
    }

    const masked = nProbs > 0;
    let vocabInfo: VocabInfo | undefined;
    // Without probabilities the chunks carry no token id. An end-of-generation token is always the last
    // chunk before the final one (`finish_reason: 'stop'`; no stop words are forwarded), so each chunk is
    // held back until the next one tells whether it was the end of generation. Not every token sends a
    // chunk (an incomplete UTF-8 character is held back by llama-server), so the held-back chunk is only
    // dropped when its text is the piece of an end-of-generation token.
    let pending: string | undefined;
    const dropPendingEog = () => {
      if (pending !== undefined && vocabInfo?.eogPieces.has(pending)) pending = undefined;
    };
    const flushPending = () => {
      if (pending === undefined) return;
      text += pending;
      this.emitToken(id, { token: pending });
      pending = undefined;
    };

    const onData = (chunk: ServerRawChunk) => {
      const choice = chunk.choices[0];
      if (!choice) return;
      if (masked) {
        const steps = choice.logprobs?.content ?? [];
        let hasToken = false;
        for (const step of steps) {
          const probs = (step.top_probs ?? step.top_logprobs ?? []).map((candidate) => ({
            tok_str: vocabInfo?.vocab[candidate.id] ?? candidate.token,
            prob: candidate.prob ?? Math.exp(candidate.logprob ?? -Infinity),
          }));
          if (wllama.isTokenEOG(step.id)) {
            // C7: keep the distribution of this step, without text and without `onToken`.
            completion_probabilities.push({ content: '', probs });
            continue;
          }
          hasToken = true;
          // Banned tokens cannot be sampled, so no piece is held back for an incomplete UTF-8 character:
          // each chunk carries exactly one token and its piece.
          const content = steps.length === 1 ? choice.text : (vocabInfo?.vocab[step.id] ?? step.token);
          const tokenProb: NativeCompletionTokenProb = { content, probs };
          completion_probabilities.push(tokenProb);
          this.emitToken(id, { token: content, completion_probabilities: [tokenProb] });
        }
        if (hasToken) text += choice.text;
      } else if (choice.finish_reason === null) {
        flushPending();
        pending = choice.text;
      } else {
        // `stop`: ended by an end-of-generation token, drop its piece (non-empty when the model's EOG is
        // a regular token, like 50256 in GPT-2 GGUFs with a wrong EOS). Otherwise it is regular text.
        if (choice.finish_reason === 'stop') dropPendingEog();
        flushPending();
        if (choice.text) {
          text += choice.text;
          this.emitToken(id, { token: choice.text });
        }
      }
    };

    try {
      // Masked mode: the ids to ban. Otherwise: the end-of-generation pieces to drop from the text.
      vocabInfo = await this.loadVocab(id);
      if (signal.aborted) return result();
      const sampling = masked
        ? {
            post_sampling_probs: true,
            temperature: 1,
            top_k: 0,
            top_p: 1,
            min_p: 0,
            logit_bias: vocabInfo.maskedIds.map((tokenId) => [tokenId, false]),
          }
        : this.samplingParams(wllama, params);
      const body = {
        prompt,
        n_predict: params.n_predict,
        n_probs: nProbs,
        cache_prompt: true,
        ...sampling,
        stream: true,
        abortSignal: signal,
        onData,
      };
      await wllama.createCompletion(body as unknown as RawCompletionParams & StreamParams<RawCompletionChunk>);
    } catch (error) {
      // C10: an abort (stopCompletion or releaseContext) resolves with what was generated so far.
      if (!signal.aborted) throw error;
    }
    // A held-back chunk not followed by a final chunk (abort) is regular text, unless it is the piece of an
    // end-of-generation token (abort between its chunk and the final one, C7).
    dropPendingEog();
    flushPending();
    return result();
  }

  /**
   * The user's sampling params in llama-server's format (used when no probabilities are requested).
   */
  private samplingParams(wllama: Wllama, params: CompletionParams) {
    return {
      temperature: params.temperature,
      top_k: params.top_k,
      top_p: params.top_p,
      min_p: params.min_p,
      // llama-server rejects -1; native's -1 means the context size.
      repeat_last_n: params.penalty_last_n === -1 ? wllama.getLoadedContextInfo().n_ctx : params.penalty_last_n,
      repeat_penalty: params.penalty_repeat,
      frequency_penalty: params.penalty_freq,
      presence_penalty: params.penalty_present,
      // `[[id, bias | false]]`, the native format, is also llama-server's.
      logit_bias: params.logit_bias,
    };
  }

  private emitToken(contextId: number, tokenResult: TokenData) {
    for (const listener of [...this.onTokenListeners]) {
      try {
        listener({ contextId, tokenResult });
      } catch (error) {
        console.error(error);
      }
    }
  }

  async stopCompletion(options: { id: number }): Promise<void> {
    const slot = this.slots.get(options.id);
    if (slot?.state === 'ready') slot.completionController?.abort();
  }

  /**
   * Concurrent calls on the same id share one release, so that each resolves only once the instance has exited. On
   * an id whose initContext is in progress, frees the id at once and cancels the load (that initContext rejects);
   * resolves once the instance of the load has exited.
   */
  releaseContext(options: { id: number }): Promise<void> {
    const { id } = options;
    let release = this.pendingReleases.get(id);
    if (!release) {
      const current = this.performRelease(id).finally(() => {
        this.releasesInFlight.delete(current);
        if (this.pendingReleases.get(id) === current) this.pendingReleases.delete(id);
      });
      release = current;
      this.pendingReleases.set(id, release);
      this.releasesInFlight.add(release);
    }
    return release;
  }

  private async performRelease(id: number): Promise<void> {
    // Everything up to the first await runs synchronously in releaseContext: the id is free when it returns.
    const slot = this.slots.get(id);
    if (!slot) {
      console.error('context not found:', id);
      return;
    }
    this.slots.delete(id);
    if (slot.state === 'loading') {
      // Cancel the load (its initContext rejects) and wait until its instance has exited.
      slot.controller.abort();
      await slot.promise.then(noop, noop);
      return;
    }
    // A pending completion resolves with its partial output (see rawCompletion).
    slot.completionController?.abort();
    await slot.wllama.exit();
  }

  /**
   * Releases every context, cancels the initContext calls in progress, and waits for the releases already in
   * progress.
   */
  async releaseAllContexts(): Promise<void> {
    const inFlight = [...this.releasesInFlight];
    const ids = [...this.slots.keys()];
    await Promise.allSettled([...inFlight, ...ids.map((id) => this.releaseContext({ id }))]);
  }

  async tokenize(options: { id: number; text: string; specialTokens?: boolean }): Promise<{ tokens: number[] }> {
    const tokens = await this.getReadySlot(options.id).wllama.tokenize(options.text, {
      addSpecial: false,
      parseSpecial: options.specialTokens,
    });
    return { tokens };
  }

  /**
   * wllama's `detokenize` rejects on pieces that are not valid UTF-8 (`invalid UTF-8 byte`), so the text is
   * built from the bytes of each piece and decoded once, with replacement characters.
   */
  async detokenize(options: { id: number; tokens: number[] }): Promise<{ text: string }> {
    const { wllama } = this.getReadySlot(options.id);
    if (!options.tokens.length) return { text: '' };
    const pieces = await wllama.tokenize(options.tokens, { addSpecial: false, withPieces: true });
    const encoder = new TextEncoder();
    const chunks = pieces.map(({ piece }) =>
      typeof piece === 'string' ? encoder.encode(piece) : new Uint8Array(piece),
    );
    const bytes = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return { text: new TextDecoder('utf-8').decode(bytes) };
  }

  async getVocab(options: { id: number }): Promise<{ vocab: string[] }> {
    const { vocab } = await this.loadVocab(options.id);
    // A copy: the cached array is shared by the completions of this context.
    return { vocab: [...vocab] };
  }

  /** The loaded context of `id`; an id still loading is not found, like an unknown one. */
  private getReadySlot(id: number): ReadySlot {
    const slot = this.slots.get(id);
    if (slot?.state !== 'ready') throw new Error(`Context not found: ${id}`);
    return slot;
  }

  /**
   * Builds the vocabulary once per context (lazily: ~50 ms for GPT-2) and shares it between callers. A failed build
   * is not cached.
   */
  private loadVocab(id: number): Promise<VocabInfo> {
    const slot = this.getReadySlot(id);
    if (!slot.vocab) {
      const vocab = buildVocab(slot.wllama);
      slot.vocab = vocab;
      vocab.catch(() => {
        if (slot.vocab === vocab) slot.vocab = undefined;
      });
    }
    return slot.vocab;
  }
}

async function buildVocab(wllama: Wllama): Promise<VocabInfo> {
  const { n_vocab: nVocab, list_tokens_eog: eogIds } = wllama.getLoadedContextInfo();
  const ids = Array.from({ length: nVocab }, (_, i) => i);
  const pieces = await wllama.tokenize(ids, { addSpecial: false, withPieces: true });
  const vocab: string[] = new Array(nVocab).fill('');
  const maskedIds: number[] = [];
  const decoder = new TextDecoder();
  for (const { id, piece } of pieces) {
    if (typeof piece === 'string') {
      vocab[id] = piece;
      continue;
    }
    maskedIds.push(id);
    // Like native's `tokens_to_output_formatted_string`: a lone byte with the high bit set is shown as
    // `byte: \xNN`; other partial characters are decoded with replacement characters.
    vocab[id] =
      piece.length === 1 && (piece[0] & 0x80) !== 0
        ? `byte: \\x${piece[0].toString(16)}`
        : decoder.decode(new Uint8Array(piece));
  }
  const eogPieces = new Set(['', ...eogIds.map((eogId) => vocab[eogId] ?? '')]);
  return { vocab, maskedIds, eogPieces };
}
