import { describe, it, expect } from 'vitest';
import {
  displayRecord,
  resolveDisplayContent,
  toModelToolResult,
  renderToolResult,
  DISPLAY_ONLY_RESULT_FIELDS,
} from '../toolResultContent.js';
import { createToolResultMessage } from '../../llm/FunctionCalling.js';

describe('toolResultContent — the display/model split', () => {
  describe('resolveDisplayContent (user-facing gateway)', () => {
    it('prefers display_content when present', () => {
      expect(
        resolveDisplayContent({ content: 'model view', display_content: 'user view' })
      ).toBe('user view');
    });

    it('falls back to content when display_content is absent', () => {
      expect(resolveDisplayContent({ content: 'model view' })).toBe('model view');
    });

    it('prefers an empty-string display_content over content (explicit suppression)', () => {
      expect(resolveDisplayContent({ content: 'model view', display_content: '' })).toBe('');
    });

    it('returns empty string for null/undefined results', () => {
      expect(resolveDisplayContent(undefined)).toBe('');
      expect(resolveDisplayContent(null)).toBe('');
      expect(resolveDisplayContent({})).toBe('');
    });
  });

  describe('toModelToolResult (model-facing gateway)', () => {
    it('removes every registered display-only field', () => {
      const result: Record<string, any> = { success: true, content: 'keep' };
      for (const field of DISPLAY_ONLY_RESULT_FIELDS) {
        result[field] = 'drop';
      }
      const stripped = toModelToolResult(result);
      for (const field of DISPLAY_ONLY_RESULT_FIELDS) {
        expect(stripped[field]).toBeUndefined();
      }
      expect(stripped.content).toBe('keep');
      expect(stripped.success).toBe(true);
    });

    it('removes runtime control metadata', () => {
      expect(toModelToolResult({
        success: true,
        content: 'keep',
        _executionStartTime: 123,
        _non_truncatable: true,
      })).toEqual({ success: true, content: 'keep' });
    });

    it('sends failure context once, without echoing the call', () => {
      const result = {
        success: false, error: 'No', suggestion: 'Read first',
        error_details: { tool_name: 'write', parameters: { content: 'x' }, suggestion: 'Read first' },
      };
      expect(toModelToolResult(result)).toEqual({ success: false, error: 'No', suggestion: 'Read first' });
      expect(result.error_details.parameters).toEqual({ content: 'x' });
      expect(toModelToolResult({ error_details: { tool_name: 'x', operation: 'undo' } }))
        .toEqual({ error_details: { operation: 'undo' } });
    });

    it('does not mutate the original result', () => {
      const result = { success: true, content: 'keep', display_content: 'drop' };
      toModelToolResult(result);
      expect(result.display_content).toBe('drop');
    });
  });

  describe('renderToolResult (model text)', () => {
    it('keeps output verbatim after short facts', () => {
      expect(renderToolResult({ success: true, error: '', content: 'a "b"\n\tc\\d', stderr: '', return_code: 0 }))
        .toBe('return_code: 0\na "b"\n\tc\\d');
    });

    it('leads a failure with its error and labels extra output', () => {
      expect(renderToolResult({
        success: false, error: 'Command exited with code 1', error_type: 'command_failed',
        content: 'out', stderr: 'one\ntwo', return_code: 1, suggestion: 'Try again',
      })).toBe('Command exited with code 1\nsuggestion: Try again\nreturn_code: 1\nout\nstderr:\none\ntwo');
    });

    it('keeps false, null and structured facts, and says when there is nothing', () => {
      expect(renderToolResult({ success: true, open: false, next: null, file_check: { passed: true } }))
        .toBe('open: false\nnext: null\nfile_check: {"passed":true}');
      expect(renderToolResult({ success: true, error: '', content: '' })).toBe('(no output)');
    });

    it('omits display fields and image bytes', () => {
      expect(renderToolResult({ success: true, content: 'x', display_content: 'y', total_lines: 3, images: ['b64'], _private: 1 }))
        .toBe('x');
    });
  });

  describe('displayRecord (what a session keeps)', () => {
    it('keeps one text, which shows what the live result showed', () => {
      const result = { success: true, error: '', content: 'for the model', display_content: 'for the user', files_read: 1, total_lines: 3 };
      const record = displayRecord(result);
      expect(record).toEqual({ display_content: 'for the user', files_read: 1, total_lines: 3 });
      expect(resolveDisplayContent(record)).toBe(resolveDisplayContent(result));
      expect(displayRecord({ success: false, error: 'No', error_type: 'file_error', content: 'out' }))
        .toEqual({ content: 'out', error: 'No', error_type: 'file_error' });
    });

    it('keeps the output of an MCP call beside its summary', () => {
      const _mcp = { label: 'Example / Search', summary: '1 result' };
      expect(displayRecord({ success: true, error: '', content: 'output', display_content: '1 result', _mcp }))
        .toEqual({ content: 'output', display_content: '1 result', mcp: _mcp });
    });
  });

  describe('createToolResultMessage (model wire builder)', () => {
    it('never serializes display_content into the model-facing message', () => {
      const msg = createToolResultMessage('call-1', 'wait', {
        success: true,
        content: 'shell-123 [done]: full output',
        display_content: '[done] npm test (5s)',
      });
      expect(msg.content).toContain('shell-123');
      expect(msg.content).not.toContain('[done] npm test (5s)');
      expect(msg.content).not.toContain('display_content');
    });
  });
});
