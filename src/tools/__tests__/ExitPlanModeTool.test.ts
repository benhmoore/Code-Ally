import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PERMISSION_MESSAGES } from '../../config/constants.js';
import { PlanRejectedError } from '../../security/PathSecurity.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { PlanModeManager } from '../../services/PlanModeManager.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import { ActivityEventType } from '../../types/index.js';
import { ExitPlanModeTool } from '../ExitPlanModeTool.js';

const clearDefinitionsCache = vi.fn();
const requestCompaction = vi.fn(async () => ({}));
let stream: ActivityStream;
let manager: PlanModeManager;
let tool: ExitPlanModeTool;

beforeEach(() => {
  stream = new ActivityStream();
  manager = new PlanModeManager(stream);
  tool = new ExitPlanModeTool(stream);
  clearDefinitionsCache.mockClear();
  requestCompaction.mockClear();
  vi.spyOn(ServiceRegistry.getInstance(), 'get').mockImplementation(name =>
    ({ plan_mode_manager: manager, tool_manager: { clearDefinitionsCache }, agent: { requestCompaction } }[name as string] ?? null) as never);
  manager.enterPlanMode();
  manager.setPlan('/plans/one.md', '# One');
});
afterEach(() => vi.restoreAllMocks());

function present(answer: Record<string, unknown>) {
  stream.subscribe(ActivityEventType.PLAN_APPROVAL_REQUEST, event => stream.emit({
    id: 'answer', type: ActivityEventType.PLAN_APPROVAL_RESPONSE, timestamp: 0,
    data: { requestId: event.data.requestId, ...answer } as never,
  }));
  return tool.execute({});
}

describe('exit-plan-mode', () => {
  it.each([['approve', 0], ['approve_clear_context', 1]])('ends plan mode on %s, compacting %i times', async (choice, compactions) => {
    await expect(present({ choice })).resolves.toMatchObject({ success: true });
    expect(manager.isActive()).toBe(false);
    expect(clearDefinitionsCache).toHaveBeenCalledOnce();
    expect(requestCompaction).toHaveBeenCalledTimes(compactions);
    if (compactions) {
      expect(requestCompaction).toHaveBeenCalledWith({ customInstructions: expect.stringContaining('/plans/one.md') });
    }
  });

  it('gives feedback to the model and stays in plan mode', async () => {
    const result = await present({ choice: 'feedback', feedback: 'add a rollback step' });
    expect(result).toMatchObject({ success: true, content: expect.stringContaining('add a rollback step') });
    expect(result.system_reminder).toContain('Plan mode is still active');
    expect(manager.isActive()).toBe(true);
  });

  it('ends the turn on a rejection and stays in plan mode', async () => {
    const rejected = present({ choice: 'reject' });
    await expect(rejected).rejects.toBeInstanceOf(PlanRejectedError);
    await expect(rejected).rejects.toMatchObject({ notice: PERMISSION_MESSAGES.USER_FACING_PLAN_REJECTION });
    expect(manager.isActive()).toBe(true);
  });

  it('stays in plan mode when the request is interrupted', async () => {
    const presented = new Promise(resolve => { stream.subscribe(ActivityEventType.PLAN_APPROVAL_REQUEST, resolve); });
    const pending = tool.execute({});
    await presented;
    stream.emit({ id: 'stop', type: ActivityEventType.USER_INTERRUPT_INITIATED, timestamp: 0, data: {} });
    await expect(pending).resolves.toMatchObject({ success: false });
    expect(manager.isActive()).toBe(true);
  });
});
