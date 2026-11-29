import { describe, expect, it } from 'vitest';
import type { MetaIndex, ModelPrice } from '../providers/models-dev.js';
import { buildMetaIndex } from '../providers/models-dev.js';
import { cacheSavings, estimateCost, resolvePrice, type UsageCounts } from './pricing.js';

function row(price?: ModelPrice) {
  return {
    c: null,
    o: null,
    t: false,
    r: false,
    v: false,
    ...(price === undefined ? {} : { p: price }),
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const entry of Object.values(value)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

/** Frozen fixture: no network, and a mutation in the pricing code would throw. */
const INDEX: MetaIndex = deepFreeze({
  'openai/gpt-5': row({ input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 }),
  'gpt-5': row({ input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 }),
  'gpt-5-mini': row({ input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25 }),
  unpriced: row(),
});

const USAGE: UsageCounts = {
  inputTokens: 1_000_000,
  cachedInputTokens: 400_000,
  cacheWriteInputTokens: 100_000,
  outputTokens: 200_000,
  reasoningOutputTokens: 50_000,
};

describe('resolvePrice', () => {
  it.each([
    ['exact id', 'openai/gpt-5', 'openai/gpt-5'],
    ['bare id', 'azure/gpt-5', 'gpt-5'],
    ['tag-stripped id', 'gpt-5:free', 'gpt-5'],
    ['prefixed and tagged', 'openai/gpt-5:free', 'gpt-5'],
  ])('resolves the %s', (_label, modelId, expectedId) => {
    const expected = INDEX[expectedId]?.p;
    expect(expected).toBeDefined();
    expect(resolvePrice(INDEX, modelId)).toEqual(expected);
  });

  it('returns null for an unknown model or an entry without a price', () => {
    expect(resolvePrice(INDEX, 'unknown-model')).toBeNull();
    expect(resolvePrice(INDEX, 'unpriced')).toBeNull();
    expect(resolvePrice(INDEX, '   ')).toBeNull();
  });
});

describe('bare-id price merge', () => {
  const withLimits = {
    alpha: {
      models: {
        'shared-model': { id: 'shared-model', limit: { context: 200000, output: 64000 } },
      },
    },
  };
  const withPrice = {
    beta: {
      models: {
        'shared-model': {
          id: 'shared-model',
          cost: { input: 1, output: 2, cache_read: 0.1, cache_write: 1 },
        },
      },
    },
  };

  it.each([
    ['limits first', { ...withLimits, ...withPrice }],
    ['price first', { ...withPrice, ...withLimits }],
  ])('keeps the price and the limits when %s', (_label, payload) => {
    const index = buildMetaIndex(payload);
    expect(resolvePrice(index, 'shared-model')).toEqual({
      input: 1,
      output: 2,
      cacheRead: 0.1,
      cacheWrite: 1,
    });
    expect(index['shared-model']?.c).toBe(200000);
    expect(index['shared-model']?.o).toBe(64000);
  });
});

describe('estimateCost', () => {
  it('charges uncached input, cached input, cache writes and output at their prices', () => {
    const estimate = estimateCost(INDEX, 'openai/gpt-5', USAGE);
    expect(estimate.source).toBe('estimated');
    // 600k*1.25 + 400k*0.125 + 100k*1.25 + 250k*10, per million.
    expect(estimate.usd).toBeCloseTo(3.425, 10);
  });

  it('returns a reported cost as-is and never adds an estimate', () => {
    expect(estimateCost(INDEX, 'openai/gpt-5', USAGE, 1.5)).toEqual({
      usd: 1.5,
      source: 'reported',
    });
    expect(estimateCost(INDEX, 'openai/gpt-5', USAGE, 0)).toEqual({ usd: 0, source: 'reported' });
  });

  it('keeps unknown as null instead of zero', () => {
    expect(estimateCost(INDEX, 'unknown-model', USAGE)).toEqual({
      usd: null,
      source: 'unknown',
    });
  });
});

describe('cacheSavings', () => {
  it('values cached input at the difference between input and cache-read prices', () => {
    const savings = cacheSavings(INDEX, 'gpt-5:free', USAGE);
    expect(savings.source).toBe('estimated');
    // 400k * (1.25 - 0.125) per million.
    expect(savings.usd).toBeCloseTo(0.45, 10);
  });

  it('returns null for an unknown price instead of a zero saving', () => {
    expect(cacheSavings(INDEX, 'unknown-model', USAGE)).toEqual({ usd: null, source: 'unknown' });
  });
});
