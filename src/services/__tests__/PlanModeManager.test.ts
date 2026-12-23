import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityEventType } from '../../types/index.js';
import { ActivityStream } from '../ActivityStream.js';
import { PlanModeManager } from '../PlanModeManager.js';

let stream: ActivityStream;
let manager: PlanModeManager;
let requests: string[];
let dismissed: string[];
const answer = (requestId: string, data: Record<string, unknown>) =>
  stream.emit({ id: `answer-${requestId}`, type: ActivityEventType.PLAN_APPROVAL_RESPONSE, timestamp: 0, data: { requestId, ...data } as never });

beforeEach(() => {
  stream = new ActivityStream();
  manager = new PlanModeManager(stream);
  requests = [];
  dismissed = [];
  stream.subscribe(ActivityEventType.PLAN_APPROVAL_REQUEST, event => { requests.push(event.data.requestId); });
  stream.subscribe(ActivityEventType.PLAN_APPROVAL_DISMISSED, event => { dismissed.push(event.data.requestId); });
  manager.enterPlanMode();
  manager.setPlan('/plans/one.md', '# One');
});

describe('plan approval', () => {
  it('says that the call waits for the user until there is an answer or none is needed', async () => {
    const waiting: [string, boolean][] = [];
    stream.subscribe(ActivityEventType.TOOL_AWAITING_USER, ({ id, data }) => { waiting.push([id, data.awaiting]); });
    const answered = manager.requestApproval('a');
    expect(waiting).toEqual([['a', true]]);
    answer(requests[0]!, { choice: 'approve' });
    await answered;
    const interrupted = expect(manager.requestApproval('b')).rejects.toThrow('interrupted');
    stream.emit({ id: 'stop', type: ActivityEventType.USER_INTERRUPT_INITIATED, timestamp: 0, data: {} });
    await interrupted;
    expect(waiting).toEqual([['a', true], ['a', false], ['b', true], ['b', false]]);
  });

  it('takes only the answer to the open request', async () => {
    const settled = vi.fn();
    const pending = manager.requestApproval().then(settled);
    answer('another', { choice: 'approve' });
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    answer(requests[0]!, { choice: 'feedback', feedback: 'smaller steps' });
    await pending;
    expect(settled).toHaveBeenCalledExactlyOnceWith({ choice: 'feedback', feedback: 'smaller steps' });
    expect(dismissed).toEqual([]);
  });

  it('withdraws the request when the user interrupts, and stays in plan mode', async () => {
    const pending = expect(manager.requestApproval()).rejects.toThrow('interrupted');
    stream.emit({ id: 'stop', type: ActivityEventType.USER_INTERRUPT_INITIATED, timestamp: 0, data: {} });
    await pending;
    expect(dismissed).toEqual(requests);
    expect(manager.isActive()).toBe(true);
  });

  it('withdraws an earlier request when a newer plan is presented', async () => {
    const first = expect(manager.requestApproval()).rejects.toThrow('newer plan');
    const second = manager.requestApproval();
    await first;
    expect(requests).toHaveLength(2);
    expect(dismissed).toEqual([requests[0]]);
    answer(requests[1]!, { choice: 'approve' });
    await expect(second).resolves.toMatchObject({ choice: 'approve' });
  });
});

it('tells who listens when plan mode begins and ends', () => {
  const heard: boolean[] = [];
  const unsubscribe = manager.subscribe(() => heard.push(manager.isActive()));
  manager.exitPlanMode();
  manager.enterPlanMode();
  unsubscribe();
  manager.exitPlanMode();
  expect(heard).toEqual([false, true]);
});

it('can still remember what the user explains while planning, but not edit the project', () => {
  expect(manager.isToolAllowed('memory')).toBe(true);
  expect(manager.isToolAllowed('write')).toBe(false);
});
