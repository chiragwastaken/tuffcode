import type { Model } from '@tuffcode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RpcClient } from '../../rpc/client';
import {
  ensureProviderModels,
  invalidateProviderModels,
  subscribeProviderModels,
  type ProviderModelsState,
} from './use-provider-models';

let provider = 'prv_1';
let sequence = 0;

function model(modelId: string): Model {
  return { providerId: provider, modelId, label: modelId, isDefault: false };
}

interface FakeClient {
  client: RpcClient;
  requests: Array<{ providerId: string; refresh: boolean }>;
  setModels: (models: Model[]) => void;
}

function fakeClient(): FakeClient {
  const requests: Array<{ providerId: string; refresh: boolean }> = [];
  let models: Model[] = [model('first')];
  const client = {
    request: (method: string, params: { providerId: string; refresh?: boolean }) => {
      if (method !== 'providers.models') throw new Error(`unexpected method ${method}`);
      requests.push({ providerId: params.providerId, refresh: params.refresh === true });
      return Promise.resolve({ models, source: 'cache' as const, error: null });
    },
  } as unknown as RpcClient;
  return {
    client,
    requests,
    setModels(next) {
      models = next;
    },
  };
}

const subscriptions: Array<() => void> = [];

/** The web tsconfig stops at ES2023, so `Promise.withResolvers` is not available. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let settle: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, resolve: settle };
}

function observe(listener: (state: ProviderModelsState) => void): void {
  subscriptions.push(subscribeProviderModels(provider, listener));
}

beforeEach(() => {
  // A fresh provider id per test keeps the module cache from leaking between them.
  sequence += 1;
  provider = `prv_${sequence}`;
});

afterEach(() => {
  while (subscriptions.length > 0) subscriptions.pop()?.();
});

describe('provider model cache', () => {
  it('refetches a warm list once after an invalidation', async () => {
    const fake = fakeClient();
    const states: ProviderModelsState[] = [];
    observe((state) => states.push(state));

    await ensureProviderModels(fake.client, provider);
    expect(fake.requests).toHaveLength(1);

    fake.setModels([model('second')]);
    await invalidateProviderModels(fake.client);

    expect(fake.requests).toHaveLength(2);
    expect(states.at(-1)?.models.map((entry) => entry.modelId)).toEqual(['second']);
  });

  it('refetches once per provider however many pickers are mounted', async () => {
    const fake = fakeClient();
    for (let index = 0; index < 3; index += 1) observe(() => undefined);

    await ensureProviderModels(fake.client, provider);
    expect(fake.requests).toHaveLength(1);

    await invalidateProviderModels(fake.client);
    expect(fake.requests).toHaveLength(2);
  });

  it('leaves a closed provider cached until its next mount', async () => {
    const fake = fakeClient();

    await ensureProviderModels(fake.client, provider);
    expect(fake.requests).toHaveLength(1);

    await invalidateProviderModels(fake.client);
    expect(fake.requests).toHaveLength(1);

    await ensureProviderModels(fake.client, provider);
    expect(fake.requests).toHaveLength(2);
  });

  it('does not refetch on a second mount while the cache is warm', async () => {
    const fake = fakeClient();

    await ensureProviderModels(fake.client, provider);
    await ensureProviderModels(fake.client, provider);

    expect(fake.requests).toHaveLength(1);
  });

  it('ignores a payload from a request that started before the invalidation', async () => {
    const pending: Array<(models: Model[]) => void> = [];
    const client = {
      request: () => {
        const result = deferred<{ models: Model[]; source: 'cache'; error: null }>();
        pending.push((models) => result.resolve({ models, source: 'cache', error: null }));
        return result.promise;
      },
    } as unknown as RpcClient;
    const states: ProviderModelsState[] = [];
    observe((state) => states.push(state));

    const first = ensureProviderModels(client, provider);
    const invalidation = invalidateProviderModels(client);
    expect(pending).toHaveLength(2);

    pending[1]?.([model('fresh')]);
    await invalidation;
    pending[0]?.([model('stale')]);
    await first;

    expect(states.at(-1)?.models.map((entry) => entry.modelId)).toEqual(['fresh']);
  });
});
