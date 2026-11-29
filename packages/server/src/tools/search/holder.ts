import type { Secrets } from '../../secrets/bridge.js';
import { createSearchService, type SearchService } from './registry.js';

/** The safeStorage key holding the search provider's token. Never a settings row. */
export const SEARCH_SECRET_KEY = 'search:brave';

export interface SearchHolder {
  /** Synchronous for the per-turn policy; refreshed from the bridge at boot. */
  available(): boolean;
  provider(): string | null;
  service(): SearchService | null;
  refresh(): Promise<void>;
}

/**
 * Owns the one configured search service. A missing key, an unknown provider or a
 * failed bridge read leaves the service null, which keeps the tool out of every turn
 * instead of offering one that fails on each call.
 */
export function createSearchHolder(deps: { secrets: Secrets; provider?: string }): SearchHolder {
  const providerId = deps.provider ?? 'brave';
  let service: SearchService | null = null;

  async function refresh(): Promise<void> {
    const key = await deps.secrets.get(SEARCH_SECRET_KEY).catch(() => null);
    service = createSearchService({ provider: providerId, key });
  }

  return {
    available: () => service !== null,
    provider: () => service?.provider ?? null,
    service: () => service,
    refresh,
  };
}
