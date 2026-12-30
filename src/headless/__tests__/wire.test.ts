import { describe, it, expect } from 'vitest';
import { ActivityEventType } from '../../types/index.js';
import { advertisedToolNames, mapActivityEvent } from '../wire.js';

describe('advertisedToolNames', () => {
  const TOOLS = ['bash', 'read', 'write', 'mcp-github-create-issue'];

  it('lists every tool when the run forbids none', () => {
    expect(advertisedToolNames(TOOLS, [])).toEqual(TOOLS);
  });

  it('drops a tool the run cannot call', () => {
    expect(advertisedToolNames(TOOLS, ['bash', 'write'])).toEqual(['read', 'mcp-github-create-issue']);
  });

  it('matches the spellings and globs the deny list accepts', () => {
    expect(advertisedToolNames(TOOLS, ['Bash'])).toEqual(['read', 'write', 'mcp-github-create-issue']);
    expect(advertisedToolNames(TOOLS, ['mcp__github__*'])).toEqual(['bash', 'read', 'write']);
  });
});

describe('stream-json tool receipts', () => {
  it('keeps diagnostics alongside a command failure', () => {
    expect(mapActivityEvent({
      type: ActivityEventType.TOOL_CALL_END, id: 'tool', timestamp: 1,
      data: { toolName: 'bash', success: false, result: {
        success: false, error: 'Exit 1', return_code: 1, display_content: 'Expected 5 disks',
      } },
    }, 'session')).toMatchObject({ is_error: true, return_code: 1, content: 'Exit 1\nExpected 5 disks' });
  });

  it('preserves intermediate failure warnings when a later command exits zero', () => {
    const warning = 'An earlier step returned nonzero';
    expect(mapActivityEvent({
      type: ActivityEventType.TOOL_CALL_END, id: 'command', timestamp: 1,
      data: { toolName: 'bash', success: true, result: { success: true, error: '', return_code: 0, warning } },
    }, 'session')).toMatchObject({ is_error: false, return_code: 0, warning });
  });

  it('keeps a successful edit distinct from a failed file check without exposing source', () => {
    const receipt = mapActivityEvent({
      type: ActivityEventType.TOOL_CALL_END, id: 'edit', timestamp: 1,
      data: { toolName: 'apply-patch', success: true, result: {
        success: true, error: '', display_content: 'Updated file',
        file_check: { passed: false, errors: [{ message: 'Invalid syntax', source: 'private text' }] },
      } },
    }, 'session');
    expect(receipt).toMatchObject({
      is_error: false, file_check: { passed: false, errors: [{ message: 'Invalid syntax' }] },
    });
    expect(JSON.stringify(receipt)).not.toContain('private text');
  });

  it.each([
    ['bash', undefined, 'stdout'],
    ['read', '640x480 png', '640x480 png'],
    ['read', '', ''],
    ['read-history', undefined, ''],
    ['read-checkpoint', undefined, ''],
  ])('publishes only display content for %s (%s)', (toolName, display, expected) => {
    const receipt = mapActivityEvent({
      type: ActivityEventType.TOOL_CALL_END, id: 'tool', timestamp: 1,
      data: { toolName, success: true, result: {
        success: true, error: '', content: 'stdout', display_content: display, images: ['binary'],
      } },
    }, 'session');
    expect(receipt).toMatchObject({ type: 'tool_result', is_error: false, content: expected });
    expect(JSON.stringify(receipt)).not.toContain('binary');
  });
});
