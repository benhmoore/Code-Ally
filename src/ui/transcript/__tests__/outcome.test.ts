import { describe, expect, it } from 'vitest';
import type { ToolCallState, ToolStatus } from '@shared/index.js';
import { GLYPHS } from '../../theme/glyphs.js';
import { noticeRole, outcomeOf } from '../outcome.js';

describe('outcomeOf', () => {
  it.each<[ToolStatus, ToolCallState['error_type'], glyph: string, word: string | undefined, role: string | undefined, finished: boolean]>([
    ['pending', undefined, GLYPHS.waiting, undefined, 'muted', false],
    ['validating', undefined, GLYPHS.waiting, 'Checking', 'muted', false],
    ['scheduled', undefined, GLYPHS.waiting, 'Queued', 'muted', false],
    ['executing', undefined, GLYPHS.waiting, undefined, 'accent', false],
    ['awaiting_user', 'permission_pending', GLYPHS.needsYou, 'Awaiting approval', 'warning', false],
    ['success', undefined, GLYPHS.done, undefined, undefined, true],
    ['error', 'command_failed', GLYPHS.failed, undefined, 'danger', true],
    // The word tells how a call ended, not why it failed.
    ['error', 'interrupted', GLYPHS.failed, undefined, 'danger', true],
    ['denied', 'permission_denied', GLYPHS.denied, 'Denied', 'warning', true],
    ['denied', 'policy_denied', GLYPHS.denied, 'Policy denied', 'warning', true],
    ['cancelled', undefined, GLYPHS.canceled, 'Canceled', 'muted', true],
    ['cancelled', 'interrupted', GLYPHS.canceled, 'Interrupted', 'muted', true],
    ['cancelled', 'approval_cancelled', GLYPHS.canceled, 'Withdrawn', 'muted', true],
    ['cancelled', 'approval_conflict', GLYPHS.canceled, 'Skipped', 'muted', true],
  ])('tells %s %s apart', (status, error_type, glyph, word, role, finished) => {
    expect(outcomeOf({ status, error_type })).toEqual({ glyph, finished, running: status === 'executing', ...(word && { word }), ...(role && { role }) });
  });

  it('tells the state of the work that a call left running, once the call itself has succeeded', () => {
    const of = (task: ToolCallState['task'], status: ToolStatus = 'success') => outcomeOf({ status, task });
    expect(of({ id: 't', status: 'running' })).toMatchObject({ running: true, finished: false });
    expect(of({ id: 't', status: 'running', awaitingUser: true })).toMatchObject({ glyph: GLYPHS.needsYou, word: 'Awaiting approval' });
    expect(of({ id: 't', status: 'done' })).toMatchObject({ glyph: GLYPHS.done, finished: true });
    expect(of({ id: 't', status: 'error' })).toMatchObject({ glyph: GLYPHS.failed });
    expect(of({ id: 't', status: 'cancelled' })).toMatchObject({ glyph: GLYPHS.canceled, word: 'Canceled' });
    expect(of({ id: 't', status: 'interrupted' })).toMatchObject({ glyph: GLYPHS.canceled, word: 'Interrupted' });
    expect(of({ id: 't', status: 'done' }, 'error')).toMatchObject({ glyph: GLYPHS.failed });
  });

  it('colors notices by their severity', () => {
    expect([noticeRole(), noticeRole('warning'), noticeRole('error')]).toEqual(['muted', 'warning', 'danger']);
  });
});
