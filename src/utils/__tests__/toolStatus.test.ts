import { describe, expect, it } from 'vitest';
import { isFinishedToolStatus, toolEndStatus } from '../toolStatus.js';

describe('toolStatus', () => {
  it('maps a result to its displayed status', () => {
    expect(toolEndStatus(true)).toBe('success');
    expect(toolEndStatus(false)).toBe('error');
    expect(toolEndStatus(false, 'permission_denied')).toBe('denied');
    expect(toolEndStatus(false, 'policy_denied')).toBe('denied');
    expect(toolEndStatus(false, 'interrupted')).toBe('cancelled');
    expect(toolEndStatus(false, 'approval_cancelled')).toBe('cancelled');
    expect(toolEndStatus(false, 'approval_conflict')).toBe('cancelled');
    expect(toolEndStatus(false, 'permission_pending')).toBe('awaiting_user');
  });

  it('keeps unanswered prompts with active operations', () => {
    expect(isFinishedToolStatus('awaiting_user')).toBe(false);
    expect(isFinishedToolStatus('denied')).toBe(true);
    expect(isFinishedToolStatus('cancelled')).toBe(true);
    expect(isFinishedToolStatus('executing')).toBe(false);
    expect(isFinishedToolStatus('pending')).toBe(false);
  });
});
