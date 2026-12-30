import { describe, expect, it, vi } from 'vitest';
import { TurnController } from '../TurnController.js';

describe('TurnController', () => {
  it('tracks lifecycle and work counters', () => {
    vi.spyOn(Date, 'now').mockReturnValueOnce(100).mockReturnValue(175);
    const turn = new TurnController({ maxModelCalls: 2, maxToolCalls: 3 });
    turn.start();
    expect(turn.beginModelCall()).toBe(true);
    turn.beginToolExecution();
    turn.recordToolCalls(2);
    turn.finish();
    expect(turn.snapshot()).toMatchObject({
      state: 'completed', elapsedMs: 75, modelCalls: 1, toolCalls: 2, terminationReason: 'completed',
    });
    vi.restoreAllMocks();
  });

  it('stops before exceeding model or tool budgets', () => {
    const modelBudget = new TurnController({ maxModelCalls: 1, maxToolCalls: 5 });
    modelBudget.start();
    expect(modelBudget.beginModelCall()).toBe(true);
    expect(modelBudget.beginModelCall()).toBe(false);
    expect(modelBudget.snapshot().terminationReason).toBe('model_budget');

    const toolBudget = new TurnController({ maxModelCalls: 5, maxToolCalls: 1 });
    toolBudget.start();
    toolBudget.recordToolCalls(1);
    expect(toolBudget.beginModelCall()).toBe(false);
    expect(toolBudget.snapshot().terminationReason).toBe('tool_budget');
  });

  it('announces budget exhaustion exactly once per turn', () => {
    // Regression: the turn has many re-entry points into the model loop
    // (continuations, recovery, requirement retries). Each one re-entering after
    // the budget tripped used to append another copy of the stop notice, so the
    // user saw it printed two or more times.
    const turn = new TurnController({ maxModelCalls: 1, maxToolCalls: 5 });
    turn.start();

    expect(turn.beginModelCall()).toBe(true);
    expect(turn.beginModelCall()).toBe(false);

    expect(turn.isBudgetExhausted()).toBe(true);
    expect(turn.claimBudgetNotice()).toBe(true);
    expect(turn.claimBudgetNotice()).toBe(false);
    expect(turn.claimBudgetNotice()).toBe(false);

    // The refusal itself keeps working after the notice is spent.
    expect(turn.beginModelCall()).toBe(false);
  });

  it('lets the next turn announce again', () => {
    const turn = new TurnController({ maxModelCalls: 1, maxToolCalls: 5 });
    turn.start();
    turn.beginModelCall();
    turn.beginModelCall();
    expect(turn.claimBudgetNotice()).toBe(true);

    turn.start();
    expect(turn.isBudgetExhausted()).toBe(false);
    expect(turn.beginModelCall()).toBe(true);
    expect(turn.beginModelCall()).toBe(false);
    expect(turn.claimBudgetNotice()).toBe(true);
  });

  it('reports no budget exhaustion for a clean or interrupted turn', () => {
    const turn = new TurnController({ maxModelCalls: 5, maxToolCalls: 5 });
    turn.start();
    turn.beginModelCall();
    turn.finish('interrupted');
    expect(turn.isBudgetExhausted()).toBe(false);
  });
});

it('keeps no-progress admission bounded across renewed budgets and repeated successful results', () => {
  const turn = new TurnController({ maxModelCalls: 1, maxToolCalls: 10, maxCallsWithoutProgress: 2 });
  turn.start();
  expect(turn.recordProgress('read:unchanged')).toBe(true);
  expect(turn.beginModelCall()).toBe(true);
  expect(turn.recordProgress('read:unchanged')).toBe(false);
  turn.rollover();
  expect(turn.beginModelCall()).toBe(true);
  turn.rollover();
  expect(turn.beginModelCall()).toBe(false);
  expect(turn.snapshot().terminationReason).toBe('no_progress');
  turn.finish();
  expect(turn.snapshot().terminationReason).toBe('no_progress');
  turn.acceptDirection();
  turn.rollover();
  expect(turn.beginModelCall()).toBe(true);
  expect(turn.recordProgress('read:changed')).toBe(true);
  expect(turn.snapshot().modelCallsWithoutProgress).toBe(0);
});

it('credits new structured search evidence and ignores reworded searches for the same lines', () => {
  const turn = new TurnController({ maxModelCalls: 100, maxToolCalls: 100 });
  turn.start();
  const grep = (pattern: string, text: string) => turn.recordToolProgress(
    { name: 'grep', arguments: { pattern } },
    { success: true, matches: [{ file: 'a', lines: [text] }] },
  );
  expect(grep('foo', '1: foo bar')).toBe(true);
  expect(grep('bar', '1: foo bar')).toBe(false);
  expect(grep('foo', '1: foo baz')).toBe(true);
  expect(turn.recordToolProgress({ name: 'grep', arguments: {} }, { success: false })).toBe(false);
  for (const field of ['files', 'file_counts']) {
    const call = { name: field === 'files' ? 'glob' : 'grep', arguments: {} };
    for (const file of ['a', 'b']) {
      expect(turn.recordToolProgress(call, { success: true, [field]: [file] })).toBe(true);
    }
  }
});
