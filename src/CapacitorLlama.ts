import { registerPlugin } from '@capacitor/core';

import type { CapacitorLlamaPlugin } from './definitions';
import type { CapacitorLlamaWeb } from './web';

// Capacitor calls the loader for each call made before the first one resolves: memoized, so that concurrent first
// calls share one web instance (and its contexts) instead of each getting its own.
let webImplementation: Promise<CapacitorLlamaWeb> | undefined;

const CapacitorLlama = registerPlugin<CapacitorLlamaPlugin>('CapacitorLlama', {
  web: () =>
    (webImplementation ??= import('./web')
      .then((m) => new m.CapacitorLlamaWeb())
      .catch((error) => {
        // Not cached: a later call retries (e.g. a chunk that failed to load).
        webImplementation = undefined;
        throw error;
      })),
  electron: () => (window as any).CapacitorCustomPlatform.plugins.ElectronLlama,
});

export { CapacitorLlama };
