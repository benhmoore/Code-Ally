import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TrustManager, PermissionChoice, permissionSignature } from '../TrustManager.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { ActivityEventType } from '../../types/index.js';
import { PermissionDeniedError, PermissionInterruptedError, PermissionPendingError, permissionErrorType } from '../../security/PathSecurity.js';
import { API_TIMEOUTS } from '../../config/constants.js';

const ARGS = { command: 'echo hi' };
const PATH = { command: 'echo hi' } as any;

describe('TrustManager soft permission timeout', () => {
  let stream: ActivityStream;
  let tm: TrustManager;
  let requests: string[];
  let dismissed: string[];
  let phases: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    stream = new ActivityStream();
    tm = new TrustManager('manual', stream);
    requests = [];
    dismissed = [];
    phases = [];
    stream.subscribe(ActivityEventType.PERMISSION_REQUEST, e => requests.push((e.data as any).requestId));
    stream.subscribe(ActivityEventType.PERMISSION_PHASE, e => phases.push((e.data as any).phase));
    stream.subscribe(ActivityEventType.PERMISSION_DISMISSED, e => dismissed.push((e.data as any).requestId));
  });
  afterEach(() => {
    tm.cleanup();
    vi.useRealTimers();
  });

  const ask = () => tm.checkPermission('bash', ARGS, PATH, { requiresConfirmation: true, workspaceRoot: '/' });
  const answer = (requestId: string, choice: PermissionChoice) =>
    stream.emit({ id: `r_${requestId}`, type: ActivityEventType.PERMISSION_RESPONSE, timestamp: 0, data: { requestId, choice } });

  it('settles with a pending error, not a denial, and leaves the prompt open', async () => {
    const first = ask();
    const settled = first.catch(e => e);
    await vi.advanceTimersByTimeAsync(API_TIMEOUTS.PERMISSION_REQUEST_TIMEOUT);
    const error = await settled;
    expect(error).toBeInstanceOf(PermissionPendingError);
    expect(error).not.toBeInstanceOf(PermissionDeniedError);
    expect(dismissed).toEqual([]);
    expect(phases).toEqual(['reconsidering']);
  });

  it('reports an interrupted request as interrupted, and a refusal as denied', async () => {
    const turn = new AbortController();
    const abandoned = tm.checkPermission('bash', ARGS, PATH, { requiresConfirmation: true, workspaceRoot: '/', signal: turn.signal }).catch(e => e);
    turn.abort();
    const interrupted = await abandoned;
    expect(interrupted).toBeInstanceOf(PermissionInterruptedError);
    expect(permissionErrorType(interrupted)).toBe('interrupted');

    const refused = ask().catch(e => e);
    answer(requests.at(-1)!, PermissionChoice.DENY);
    expect(permissionErrorType(await refused)).toBe('permission_denied');
  });

  it('tells the model why the prompt was raised', async () => {
    tm.setPermissionMode('allow-all');
    const rm = { command: 'rm -rf *' } as any;
    const pending = tm.checkPermission('bash', rm, rm, { requiresConfirmation: true, workspaceRoot: '/' }).catch(e => e);
    await vi.advanceTimersByTimeAsync(API_TIMEOUTS.PERMISSION_REQUEST_TIMEOUT);
    const error = await pending;
    expect(error).toBeInstanceOf(PermissionPendingError);
    expect(error.reason).toMatch(/extremely sensitive/);
  });

  it('re-attaches a re-issued call to the same prompt', async () => {
    const first = ask().catch(e => e);
    await vi.advanceTimersByTimeAsync(API_TIMEOUTS.PERMISSION_REQUEST_TIMEOUT);
    await first;

    const second = ask();
    expect(requests).toHaveLength(1);
    answer(requests[0]!, PermissionChoice.ALLOW);
    await expect(second).resolves.toBe(true);
  });

  it('keeps an answer given while parked for the re-issued call', async () => {
    const first = ask().catch(e => e);
    await vi.advanceTimersByTimeAsync(API_TIMEOUTS.PERMISSION_REQUEST_TIMEOUT);
    await first;

    answer(requests[0]!, PermissionChoice.ALLOW);
    await expect(ask()).resolves.toBe(true);
    expect(requests).toHaveLength(1);
  });

  it('waits indefinitely, with no further check-ins, once the model re-issues the call', async () => {
    const first = ask().catch(e => e);
    await vi.advanceTimersByTimeAsync(API_TIMEOUTS.PERMISSION_REQUEST_TIMEOUT);
    expect(await first).toBeInstanceOf(PermissionPendingError);

    let settled = false;
    const second = ask().finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(API_TIMEOUTS.PERMISSION_REQUEST_TIMEOUT * 50);
    expect(settled).toBe(false);
    expect(phases).toEqual(['reconsidering', 'waiting']);
    expect(requests).toHaveLength(1);
    expect(dismissed).toEqual([]);

    answer(requests[0]!, PermissionChoice.ALLOW);
    await expect(second).resolves.toBe(true);
  });

  it('dismisses a parked prompt the model moved on from', async () => {
    const first = ask().catch(e => e);
    await vi.advanceTimersByTimeAsync(API_TIMEOUTS.PERMISSION_REQUEST_TIMEOUT);
    await first;

    tm.releaseParkedPrompts(new Set());
    expect(dismissed).toEqual(requests);
    answer(requests[0]!, PermissionChoice.ALLOW); // late answer is ignored quietly
    const next = ask();
    expect(requests).toHaveLength(2);
    answer(requests[1]!, PermissionChoice.ALLOW);
    await next;
  });

  it('keeps a parked prompt when its call is in the kept set', async () => {
    const first = ask().catch(e => e);
    await vi.advanceTimersByTimeAsync(API_TIMEOUTS.PERMISSION_REQUEST_TIMEOUT);
    await first;

    tm.releaseParkedPrompts(new Set([permissionSignature('bash', ARGS)]));
    expect(dismissed).toEqual([]);
  });

  it('does not dismiss a prompt a tool call is still awaiting', async () => {
    const pending = ask();
    tm.releaseParkedPrompts(new Set());
    expect(dismissed).toEqual([]);
    answer(requests[0]!, PermissionChoice.ALLOW);
    await expect(pending).resolves.toBe(true);
  });
});
