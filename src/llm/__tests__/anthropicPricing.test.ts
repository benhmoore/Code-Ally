import { describe, expect, it } from 'vitest';
import { computeUsageCost, usageIterations } from '../anthropicPricing.js';

describe('anthropic pricing', () => {
  it('prices a single call from top-level usage with default-TTL cache writes', () => {
    const cost = computeUsageCost('claude-sonnet-5-5', {
      input_tokens: 1000,
      output_tokens: 500,
      cache_read_input_tokens: 2000,
      cache_creation_input_tokens: 4000,
    });
    expect(cost?.costUsd).toBeCloseTo((1000 * 2 + 500 * 10 + 2000 * 0.1 + 4000 * 2.5) / 1e6, 10);
    expect(cost?.cacheSavingsUsd).toBeCloseTo((2000 * (2 - 0.1) - 4000 * 0.5) / 1e6, 10);
  });

  it('bills one-hour cache writes at their own rate when the TTL split is reported', () => {
    const cost = computeUsageCost('claude-opus-5-5', {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 3000,
      cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 2000 },
    });
    expect(cost?.costUsd).toBeCloseTo((1000 * 5 + 2000 * 8) / 1e6, 10);
    expect(cost?.cacheSavingsUsd).toBeCloseTo(-(1000 * 1 + 2000 * 4) / 1e6, 10);
  });

  it('sums every iteration, including compaction, at the serving model price', () => {
    const usage = {
      input_tokens: 100,
      output_tokens: 10,
      iterations: [
        { type: 'compaction', input_tokens: 5000, output_tokens: 1000 },
        { type: 'message', input_tokens: 100, output_tokens: 10, model: null },
        { type: 'fallback_message', model: 'claude-opus-5', input_tokens: 200, output_tokens: 20 },
      ],
    };
    const cost = computeUsageCost('claude-sonnet-5-5', usage);
    expect(cost?.costUsd).toBeCloseTo(
      ((5000 + 100) * 2 + (1000 + 10) * 10 + 200 * 5 + 20 * 25) / 1e6,
      10,
    );
    expect(usageIterations('claude-sonnet-5-5', usage).map(i => i.model)).toEqual([
      'claude-sonnet-5-5', 'claude-sonnet-5-5', 'claude-opus-5',
    ]);
  });

  it('switches haiku-5-5 to its higher tier above 100K prompt tokens', () => {
    const small = computeUsageCost('claude-haiku-5-5', { input_tokens: 50_000, output_tokens: 1000 });
    expect(small?.costUsd).toBeCloseTo((50_000 * 0.1 + 1000 * 0.5) / 1e6, 10);
    const large = computeUsageCost('claude-haiku-5-5', {
      input_tokens: 20_000,
      cache_read_input_tokens: 100_000,
      output_tokens: 1000,
    });
    expect(large?.costUsd).toBeCloseTo((20_000 * 0.5 + 100_000 * 0.05 + 1000 * 2.5) / 1e6, 10);
    expect(large?.cacheSavingsUsd).toBeCloseTo(100_000 * (0.5 - 0.05) / 1e6, 10);
  });

  it.each([['claude-opus-5-6', 24.2], ['claude-sonnet-5-6', 12.1]])('prices %s', (model, expected) => {
    const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 };
    expect(computeUsageCost(model, usage)?.costUsd).toBeCloseTo(expected);
  });

  it('matches dated snapshots of exact ids only', () => {
    expect(computeUsageCost('claude-haiku-4-5-20251001', { input_tokens: 1_000_000 })?.costUsd).toBeCloseTo(1);
    expect(computeUsageCost('claude-sonnet-5-5-20260101', { input_tokens: 1_000_000 })?.costUsd).toBeCloseTo(2);
    expect(computeUsageCost('claude-sonnet-5-99', { input_tokens: 10 })).toBeUndefined();
    expect(computeUsageCost('my-proxy-model', { input_tokens: 10 })).toBeUndefined();
  });

  it('reports no cost when any iteration is unpriced', () => {
    expect(computeUsageCost('claude-sonnet-5-5', {
      iterations: [
        { type: 'message', input_tokens: 10, output_tokens: 1 },
        { type: 'fallback_message', model: 'mystery-model', input_tokens: 10, output_tokens: 1 },
      ],
    })).toBeUndefined();
  });

  it('uses the distinct read prices of the 5 and 5.1 families', () => {
    const read = (model: string) => computeUsageCost(model, { cache_read_input_tokens: 1_000_000 })?.costUsd;
    expect(read('claude-fable-5')).toBeCloseTo(1);
    expect(read('claude-fable-5-1')).toBeCloseTo(0.25);
    expect(read('claude-sonnet-5')).toBeCloseTo(0.2);
    expect(read('claude-sonnet-5-5')).toBeCloseTo(0.1);
  });
});
