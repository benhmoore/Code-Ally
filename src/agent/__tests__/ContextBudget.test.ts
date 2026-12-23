import { describe, expect, it } from 'vitest';
import { ContextBudgetPlanner, requestOutputLimit } from '../context/ContextBudget.js';
import { TokenManager } from '../TokenManager.js';
import type { FunctionDefinition, Message } from '../../types/index.js';

describe('ContextBudgetPlanner', () => {
  it('derives deterministic absolute trigger and target budgets', () => {
    const planner = new ContextBudgetPlanner(new TokenManager(10_000));
    const budget = planner.plan({ messages: [], modelMaxOutput: 2_000 });

    expect(budget.outputReserve).toBe(2_000);
    expect(budget.safetyReserve).toBe(512);
    expect(budget.triggerBudget).toBe(7_488);
    // With no fixed overhead, the whole trigger budget is usable and the
    // post-compaction target is the domain share of it.
    expect(budget.fixedOverhead).toBe(0);
    expect(budget.usableBudget).toBe(7_488);
    expect(budget.domainBudget).toBe(Math.floor(7_488 * 0.6));
    expect(budget.targetBudget).toBe(budget.domainBudget);
    // The domain is split exactly between the tail and the checkpoint.
    expect(budget.retainedTailBudget + budget.checkpointBudget).toBe(budget.domainBudget);
  });

  it('uses exact provider input as the decision value near the boundary', () => {
    const planner = new ContextBudgetPlanner(new TokenManager(10_000));
    const below = planner.plan({ messages: [], modelMaxOutput: 1_000, exactInput: 7_999 });
    const at = planner.plan({ messages: [], modelMaxOutput: 1_000, exactInput: 8_000 });

    expect(below.triggerBudget).toBe(8_000);
    expect(below.shouldCompact).toBe(false);
    expect(at.shouldCompact).toBe(true);
  });

  it('includes calibrated provider/template overhead in local estimates', () => {
    const tokens = new TokenManager(10_000);
    tokens.calibrate(1_000, 1_500);
    const budget = new ContextBudgetPlanner(tokens).plan({ messages: [] });

    expect(budget.estimatedInput).toBe(500);
  });

  it('never plans a negative fixed overhead from a negative calibration', () => {
    const tokens = new TokenManager(32_768);
    tokens.calibrate(20_000, 5_000);
    const plan = new ContextBudgetPlanner(tokens).plan({ messages: [{ role: 'user', content: 'hi' }] });
    expect(plan.fixedOverhead).toBe(0);
    expect(plan.usableBudget).toBeLessThanOrEqual(plan.triggerBudget);
  });

  it('separates request-only overhead from costs already in calibrated messages', () => {
    const tokens = new TokenManager(32_768);
    tokens.calibrate(1_000, 8_000);
    const messages: Message[] = [{ role: 'system', content: 'system instructions' },
      { role: 'user', content: 'user request' }];
    const functions: FunctionDefinition[] = [{ type: 'function',
      function: { name: 'read', description: 'Read text', parameters: { type: 'object', properties: {} } } }];
    const dynamicContext = 'working directory and active tools';
    tokens.updateTokenCount(messages);
    const budget = new ContextBudgetPlanner(tokens).plan({ messages, functions, dynamicContext });

    expect(budget.requestOnlyOverhead).toBe(tokens.estimateTokens(JSON.stringify(functions))
      + tokens.estimateTokens(dynamicContext));
    expect(tokens.getCurrentTokenCount() + budget.requestOnlyOverhead).toBe(budget.estimatedInput);
    expect(budget.fixedOverhead).toBe(budget.requestOnlyOverhead
      + tokens.estimateMessageTokens(messages[0]!) + tokens.getCalibrationOverhead());
  });

  it('anchors the post-compaction target on usable space, not the raw window', () => {
    const tokens = new TokenManager(32_768);
    const planner = new ContextBudgetPlanner(tokens);
    const system: Message = { role: 'system', content: 'prompt '.repeat(4_000) };
    const functions: FunctionDefinition[] = [{
      type: 'function',
      function: { name: 'noise', description: 'x'.repeat(8_000), parameters: { type: 'object', properties: {} } },
    }];

    const bare = planner.plan({ messages: [] });
    const loaded = planner.plan({ messages: [system], functions });

    expect(loaded.fixedOverhead).toBeGreaterThan(0);
    expect(loaded.usableBudget).toBe(loaded.triggerBudget - loaded.fixedOverhead);
    // The fixed overhead passes straight through to the target: compaction can
    // never reclaim it, so it must not eat the conversation's share.
    expect(loaded.targetBudget - loaded.fixedOverhead)
      .toBeLessThanOrEqual(bare.targetBudget - bare.fixedOverhead);
    expect(loaded.targetBudget - loaded.fixedOverhead).toBeGreaterThanOrEqual(768);
  });

  it('guarantees post-compaction runway on small context windows', () => {
    for (const windowSize of [16_384, 32_768]) {
      const tokens = new TokenManager(windowSize);
      const planner = new ContextBudgetPlanner(tokens);
      const system: Message = { role: 'system', content: 'prompt '.repeat(2_500) };
      const functions: FunctionDefinition[] = [{
        type: 'function',
        function: { name: 'tools', description: 'x'.repeat(6_000), parameters: { type: 'object', properties: {} } },
      }];

      const budget = planner.plan({ messages: [system], functions });

      // Fixture sanity: overhead is meaningful but does not swallow the window.
      expect(budget.fixedOverhead).toBeGreaterThan(1_000);
      expect(budget.usableBudget).toBeGreaterThan(4_000);
      // Runway between the compacted target and the next trigger must be a
      // healthy share of the usable space, or the agent thrashes: it re-reads
      // one file and immediately compacts again.
      expect(budget.triggerBudget - budget.targetBudget)
        .toBeGreaterThanOrEqual(Math.floor(budget.usableBudget * 0.35));
      // Both halves of the domain are guaranteed a share; neither can be zero.
      expect(budget.retainedTailBudget).toBeGreaterThan(0);
      expect(budget.checkpointBudget).toBeGreaterThan(0);
      expect(budget.retainedTailBudget + budget.checkpointBudget).toBe(budget.domainBudget);
    }
  });

  it('caps a single tool result so a parallel-call group still fits the tail', () => {
    // The invariant that keeps long tasks moving. A safe split retains an
    // assistant message together with every result of its parallel tool calls,
    // so the unit that must fit the tail is the group. Two maximum-size results
    // plus their assistant message must still be retainable, or the model loses
    // its work on every reclaim and loops re-fetching the same content.
    for (const windowSize of [8_192, 16_384, 32_768, 128_000]) {
      const tokens = new TokenManager(windowSize);
      const system: Message = { role: 'system', content: 'prompt '.repeat(2_500) };
      const functions: FunctionDefinition[] = [{
        type: 'function',
        function: { name: 'tools', description: 'x'.repeat(6_000), parameters: { type: 'object', properties: {} } },
      }];
      const budget = new ContextBudgetPlanner(tokens).plan({ messages: [system], functions });

      expect(budget.maxToolResultTokens * 2).toBeLessThanOrEqual(budget.retainedTailBudget);
      expect(budget.maxToolResultTokens).toBeLessThan(budget.usableBudget);
      expect(budget.maxToolResultTokens).toBeGreaterThan(0);
    }
  });

  it('stays internally consistent when overhead nearly exhausts the window', () => {
    const tokens = new TokenManager(8_192);
    const system: Message = { role: 'system', content: 'prompt '.repeat(3_000) };
    const functions: FunctionDefinition[] = [{
      type: 'function',
      function: { name: 'tools', description: 'x'.repeat(12_000), parameters: { type: 'object', properties: {} } },
    }];

    const budget = new ContextBudgetPlanner(tokens).plan({ messages: [system], functions });

    // Degenerate configs must still produce coherent, non-negative budgets that
    // never promise more than exists; the compactor refuses these separately.
    expect(budget.usableBudget).toBeGreaterThanOrEqual(0);
    expect(budget.domainBudget).toBeLessThanOrEqual(budget.usableBudget);
    expect(budget.retainedTailBudget + budget.checkpointBudget).toBe(budget.domainBudget);
    expect(budget.targetBudget).toBeLessThan(budget.triggerBudget);
  });
});


describe('requestOutputLimit', () => {
  it('keeps configured output maxima on both 32k and 128k contexts', () => {
    for (const context of [32768, 131072]) {
      for (const configured of [1, 512, 2048, 4096]) {
        expect(requestOutputLimit(context, 6000, configured)).toBe(configured);
      }
    }
  });

  it('shrinks near the window while retaining dynamic headroom', () => {
    expect(requestOutputLimit(32768, 32000, 2048)).toBe(691);
    expect(requestOutputLimit(131072, 130972, 2048)).toBe(90);
    expect(requestOutputLimit(32768, 32767, 2048)).toBe(1);
  });

  it('never exceeds the configured cap or available capacity', () => {
    for (const context of [32768,131072]) {
      for (const remaining of [1,2,10,100,1023,2048,10000]) {
        const result = requestOutputLimit(context, context-remaining, 2048);
        expect(Number.isInteger(result)).toBe(true);
        expect(result).toBeGreaterThan(0);
        expect(result).toBeLessThanOrEqual(Math.min(2048,remaining));
        if (remaining >= 2) expect(result).toBeLessThan(remaining);
      }
    }
  });

  it('accounts for input added by a low-output warning', () => {
    expect(requestOutputLimit(32768, 32000+100, 2048)).toBe(601);
  });

  it('supports an unset maximum and rounds fractional estimates conservatively', () => {
    expect(requestOutputLimit(32768, 32000)).toBe(691);
    expect(requestOutputLimit(100, 97.5, 1.9)).toBe(1);
  });

  it('refuses invalid or exhausted capacity rather than sending an invalid provider limit', () => {
    for (const cap of [0,-1,NaN,Infinity]) expect(() => requestOutputLimit(32768,100,cap)).toThrow(RangeError);
    for (const input of [32768,40000,NaN,Infinity,-1]) expect(() => requestOutputLimit(32768,input,2048)).toThrow(RangeError);
    expect(() => requestOutputLimit(Infinity,100,2048)).toThrow(RangeError);
  });
});
