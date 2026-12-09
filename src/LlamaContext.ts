import { CapacitorLlama } from './CapacitorLlama';
import type {
  CompletionParams,
  ContextParams,
  NativeCompletionResult,
  NativeLlamaContext,
  TokenCallback,
} from './definitions';
import { noop } from './utils';

let contextCounter = 0;

export class LlamaContext {
  id: number;

  gpu = false;

  reasonNoGPU = '';

  model: NativeLlamaContext['model'];

  /**
   * Set while a `completion({ onToken })` waits for its listener before calling the plugin: `stopCompletion()`
   * and `release()` wait for it, so that they reach the plugin after the completion they target.
   */
  private pendingDispatch: Promise<void> | undefined;

  /**
   * @param id The context id given to `initContext`. Optional: `from()` reserves it synchronously and passes it;
   * defaults to the next value of the module counter.
   */
  constructor({ gpu, reasonNoGPU, model }: NativeLlamaContext, id: number = contextCounter++) {
    this.id = id;
    this.gpu = gpu;
    this.reasonNoGPU = reasonNoGPU;
    this.model = model;
  }

  /**
   * Loads a model in a new context. On web and Electron, rejects with `Context released while loading: N` if
   * `releaseAllContexts` runs during the load (the load is cancelled).
   */
  static async from(params: ContextParams): Promise<LlamaContext> {
    // Reserve the id synchronously: concurrent `from()` calls must not share one (a reused live id
    // rejects with "Context already exists" on every platform).
    const id = contextCounter++;
    return CapacitorLlama.initContext({
      ...params,
      id,
    }).then((llama) => new LlamaContext(llama, id));
  }

  isLlamaChatSupported(): boolean {
    return !!this.model.chatTemplates.llamaChat;
  }

  /**
   * One completion at a time per context: concurrent calls on the same context are unsupported on every
   * platform. On web and Electron, `stopCompletion()` targets the latest one (not verified on native).
   */
  async completion(
    args: Omit<CompletionParams, 'emit_partial_completion'> & { onToken?: TokenCallback },
  ): Promise<NativeCompletionResult> {
    const { onToken, ...params } = args;
    const nativeParams = {
      ...params,
      // TODO: implement callbacks to enable partial completions
      emit_partial_completion: !!onToken,
    };
    if (!onToken) {
      // TODO: implement jinja on the native code
      // TODO: add the params to the same level of id
      return CapacitorLlama.completion({ id: this.id, params: nativeParams });
    }

    // The listener is registered before the completion is dispatched, so that no token is missed. Meanwhile, a
    // stopCompletion() or release() waits for the dispatch (see pendingDispatch), else it would reach the plugin
    // before the completion and be lost.
    let markDispatched: () => void = noop;
    const dispatched = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    this.pendingDispatch = dispatched;
    let removeListener: () => Promise<void>;
    let completion: Promise<NativeCompletionResult>;
    try {
      const { remove } = await CapacitorLlama.addListener('onToken', ({ contextId, tokenResult }) => {
        if (contextId === this.id) onToken({ contextId, tokenResult });
      });
      removeListener = remove;
      completion = CapacitorLlama.completion({ id: this.id, params: nativeParams });
    } finally {
      if (this.pendingDispatch === dispatched) this.pendingDispatch = undefined;
      markDispatched();
    }
    return completion.finally(() => {
      // Not awaited, and a failure to remove the listener (rejected, or thrown by a bridge whose `remove()` is
      // synchronous) is ignored rather than left as an unhandled rejection.
      new Promise<void>((resolve) => resolve(removeListener())).catch(noop);
    });
  }

  async release(): Promise<void> {
    if (this.pendingDispatch) await this.pendingDispatch;
    await CapacitorLlama.releaseContext({ id: this.id });
  }

  async stopCompletion(): Promise<void> {
    if (this.pendingDispatch) await this.pendingDispatch;
    await CapacitorLlama.stopCompletion({ id: this.id });
  }

  async tokenize(text: string, specialTokens = false): Promise<{ tokens: number[] }> {
    return CapacitorLlama.tokenize({ id: this.id, text, specialTokens });
  }

  async detokenize(tokens: number[]): Promise<{ text: string }> {
    return CapacitorLlama.detokenize({ id: this.id, tokens });
  }

  async getVocab(): Promise<{ vocab: string[] }> {
    return CapacitorLlama.getVocab({ id: this.id });
  }
}
