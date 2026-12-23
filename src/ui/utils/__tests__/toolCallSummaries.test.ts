import { describe, expect, test } from 'vitest';
import {
  findRecoveredFailures,
  groupToolCallTimeline,
  canGroupToolCall,
  summarizeToolCallGroup,
} from '../toolCallSummaries.js';
import type { ToolCallTimelineItem } from '../toolCallSummaries.js';
import type { ToolCallTreeNode } from '@shared/index.js';

type MessageTimelineItem = {
  type: 'message';
  timestamp: number;
  label: string;
};

function createToolCall(
  id: string,
  toolName: string,
  overrides: Partial<ToolCallTreeNode> = {}
): ToolCallTreeNode {
  return {
    id,
    toolName,
    status: 'success',
    startTime: Number(id.replace(/\D/g, '')) || 1,
    endTime: (Number(id.replace(/\D/g, '')) || 1) + 5,
    arguments: {},
    ...overrides,
  };
}

function toolItem(toolCall: ToolCallTreeNode): ToolCallTimelineItem {
  return {
    type: 'toolCall',
    toolCall,
    timestamp: toolCall.startTime,
  };
}

function messageItem(timestamp: number, label: string = 'message'): MessageTimelineItem {
  return {
    type: 'message',
    timestamp,
    label,
  };
}

describe('toolCallSummaries', () => {
  describe('canGroupToolCall', () => {
    test('retains meaningful permission reviews while grouping routine policy-approved reads', () => {
      const permissionDecision = {
        toolName: 'read', source: 'policy' as const, verdict: 'allow' as const,
        reason: 'Workspace read', timestamp: 2,
      };
      expect(canGroupToolCall(createToolCall('read-1', 'read', { permissionDecision }))).toBe(true);
      expect(canGroupToolCall(createToolCall('read-1', 'read', {
        permissionDecision: { ...permissionDecision, verdict: 'ask', reason: 'Protected target' },
      }))).toBe(false);
      expect(canGroupToolCall(createToolCall('read-1', 'read', {
        permissionDecision: { ...permissionDecision, source: 'shadow' },
      }))).toBe(false);
    });

    test('accepts successful read and discovery tools without visible children', () => {
      expect(canGroupToolCall(createToolCall('read-1', 'read'))).toBe(true);
      expect(canGroupToolCall(createToolCall('grep-1', 'grep'))).toBe(true);
      expect(canGroupToolCall(createToolCall('glob-1', 'glob'))).toBe(true);
      expect(canGroupToolCall(createToolCall('ls-1', 'ls'))).toBe(true);
      expect(canGroupToolCall(createToolCall('tree-1', 'tree'))).toBe(true);
    });

    test('rejects calls that need their normal tool rendering', () => {
      expect(canGroupToolCall(createToolCall('agent-1', 'agent'))).toBe(false);
      expect(canGroupToolCall(createToolCall('read-1', 'read', { status: 'error' }))).toBe(false);
      expect(canGroupToolCall(createToolCall('read-1', 'read', { visibleInChat: false }))).toBe(false);
      expect(canGroupToolCall(createToolCall('read-1', 'read', { isTransparent: true }))).toBe(false);
      expect(canGroupToolCall(createToolCall('read-1', 'read', { alwaysShowFullOutput: true }))).toBe(false);
      expect(canGroupToolCall(createToolCall('read-1', 'read', { isLinkedPlugin: true }))).toBe(false);
      expect(canGroupToolCall(createToolCall('read-1', 'read', { error: 'failed' }))).toBe(false);
      expect(canGroupToolCall(createToolCall('read-1', 'read', {
        diffPreview: {
          oldContent: 'a',
          newContent: 'b',
          filePath: 'file.ts',
          operationType: 'replace',
        },
      }))).toBe(false);
    });

    test('visible children prevent summarizing, hidden children do not', () => {
      const visibleChild = createToolCall('child-1', 'read');
      const hiddenChild = createToolCall('child-2', 'read', { visibleInChat: false });

      expect(canGroupToolCall(createToolCall('read-1', 'read', {
        children: [visibleChild],
      }))).toBe(false);
      expect(canGroupToolCall(createToolCall('read-2', 'read', {
        children: [hiddenChild],
      }))).toBe(true);
    });
  });

  describe('summarizeToolCallGroup', () => {
    test('builds a compact story from mixed context-gathering tools', () => {
      const summary = summarizeToolCallGroup([
        createToolCall('grep-1', 'grep', { arguments: { pattern: 'ToolCallDisplay' } }),
        createToolCall('grep-2', 'grep', { arguments: { pattern: 'ConversationView' } }),
        createToolCall('glob-3', 'glob', { arguments: { pattern: '**/*.tsx' } }),
        createToolCall('ls-4', 'ls', { arguments: { path: 'src/ui' } }),
        createToolCall('tree-5', 'tree', { arguments: { paths: ['src/ui', 'src/tools'] } }),
        createToolCall('read-6', 'read', {
          arguments: { file_path: ['src/ui/components/ConversationView.tsx'] },
          result: { files_read: 3, total_lines: 42 } as any,
        }),
      ]);

      expect(summary.stats).toEqual({
        searchPatterns: 2,
        fileGlobs: 1,
        directoriesListed: 1,
        treesInspected: 2,
        filesRead: 3,
        linesRead: 42,
      });
      expect(summary.text).toBe(
        'Searched for 2 patterns, matched 1 glob, listed 1 directory, inspected 2 trees, read 3 files (42 lines).'
      );
      expect(summary.startTime).toBe(1);
      expect(summary.endTime).toBe(11);
    });

    test('falls back to arguments when result counts are absent', () => {
      const summary = summarizeToolCallGroup([
        createToolCall('read-1', 'read', {
          arguments: { file_path: ['a.ts', 'b.ts'] },
        }),
      ]);

      expect(summary.stats.filesRead).toBe(2);
      expect(summary.text).toBe('Read 2 files.');
    });

    test('uses a single model-provided description as the primary summary', () => {
      const summary = summarizeToolCallGroup([
        createToolCall('read-1', 'read', {
          arguments: {
            description: 'Read conversation view grouping logic',
            file_path: ['ConversationView.tsx'],
          },
          result: { files_read: 1, total_lines: 30 } as any,
        }),
      ]);

      expect(summary.descriptions).toEqual(['Read conversation view grouping logic']);
      expect(summary.text).toBe('Read conversation view grouping logic.');
    });

    test('uses multiple descriptions and keeps counts as a compact suffix', () => {
      const summary = summarizeToolCallGroup([
        createToolCall('grep-1', 'grep', {
          arguments: { description: 'Find tool timeline rendering', pattern: 'toolCall' },
        }),
        createToolCall('read-2', 'read', {
          arguments: {
            description: 'Read summary utility tests',
            file_path: ['toolCallSummaries.test.ts'],
          },
          result: { files_read: 1, total_lines: 25 } as any,
        }),
      ]);

      expect(summary.descriptions).toEqual([
        'Find tool timeline rendering',
        'Read summary utility tests',
      ]);
      expect(summary.text).toBe(
        'Find tool timeline rendering; Read summary utility tests (searched for 1 pattern, read 1 file (25 lines)).'
      );
    });

    test('deduplicates repeated descriptions and caps verbose description lists', () => {
      const longDescription = `Read ${'very '.repeat(40)}long context`;
      const summary = summarizeToolCallGroup([
        createToolCall('grep-1', 'grep', {
          arguments: { description: 'Find context tools' },
        }),
        createToolCall('grep-2', 'grep', {
          arguments: { description: 'Find context tools' },
        }),
        createToolCall('read-3', 'read', {
          arguments: { description: 'Read summarizer implementation', file_path: ['a.ts'] },
        }),
        createToolCall('read-4', 'read', {
          arguments: { description: 'Read conversation integration', file_path: ['b.ts'] },
        }),
        createToolCall('read-5', 'read', {
          arguments: { description: longDescription, file_path: ['c.ts'] },
        }),
      ]);

      expect(summary.descriptions).toHaveLength(4);
      expect(summary.descriptions[3]?.endsWith('…')).toBe(true);
      expect(summary.text).toBe(
        'Find context tools; Read summarizer implementation; Read conversation integration; and 1 more context step (searched for 2 patterns, read 3 files).'
      );
    });

    test('rejects empty groups', () => {
      expect(() => summarizeToolCallGroup([])).toThrow('Cannot summarize an empty tool call group');
    });
  });

  describe('groupToolCallTimeline', () => {
    test('groups consecutive context calls before a closing message', () => {
      const grouped = groupToolCallTimeline([
        toolItem(createToolCall('grep-1', 'grep')),
        toolItem(createToolCall('read-2', 'read', {
          result: { files_read: 1, total_lines: 10 } as any,
        })),
        messageItem(3, 'assistant'),
      ]);

      expect(grouped.pendingSummary).toBeUndefined();
      expect(grouped.items).toHaveLength(2);
      expect(grouped.items[0]?.type).toBe('toolCallSummary');
      if (grouped.items[0]?.type === 'toolCallSummary') {
        expect(grouped.items[0].summary.text).toBe('Searched for 1 pattern, read 1 file (10 lines).');
      }
      expect(grouped.items[1]).toEqual(messageItem(3, 'assistant'));
    });

    test('defers trailing context groups so Static output does not need rewriting', () => {
      const grouped = groupToolCallTimeline([
        messageItem(1, 'user'),
        toolItem(createToolCall('read-2', 'read', {
          arguments: { file_path: ['a.ts'] },
        })),
        toolItem(createToolCall('read-3', 'read', {
          arguments: { file_path: ['b.ts'] },
        })),
      ]);

      expect(grouped.items).toEqual([messageItem(1, 'user')]);
      expect(grouped.pendingSummary?.text).toBe('Read 2 files.');
    });

    test('combines commands, edits and context across calls until dialogue or a failure', () => {
      const command = toolItem(createToolCall('cmd-1', 'bash', { arguments: { description: 'Run tests' } }));
      const failed = toolItem(createToolCall('read-4', 'read', { status: 'error' }));
      const checkFailed = toolItem(createToolCall('edit-5', 'apply-patch', {
        result: { success: true, error: '', file_check: { passed: false } },
      }));
      const checkSkipped = toolItem(createToolCall('edit-6', 'apply-patch', {
        result: { success: true, error: '', file_check: { passed: false, skipped: 'Invalid tsconfig' } },
      }));
      const grouped = groupToolCallTimeline([
        command, toolItem(createToolCall('write-2', 'write')), toolItem(createToolCall('read-3', 'read')),
        messageItem(4), command, failed, checkSkipped, checkFailed, command, command,
      ]);
      expect(grouped.items).toMatchObject([
        { type: 'toolCallSummary', summary: { text: 'Ran 1 command, made 1 edit, read 1 file.' } },
        messageItem(4), command, failed, checkSkipped,
      ]);
      expect(grouped.pendingSummary?.text).toBe('Ran 2 commands, made 1 edit.');
    });

    test('collapses MCP calls with native ones and keeps warnings visible', () => {
      const mcp = (id: string, label: string, warning?: string) =>
        toolItem(createToolCall(id, label, { mcp: { label, summary: 'done', warning } }));
      const warned = mcp('mcp-5', 'Roughform / Set Material', 'Partial');
      const grouped = groupToolCallTimeline([
        toolItem(createToolCall('search-1', 'tool-search', { output: 'Loaded 10 tools' })),
        mcp('mcp-2', 'Roughform / Begin Task'), mcp('mcp-3', 'Roughform / Create Collection'),
        mcp('mcp-4', 'Linear / Search'), warned,
        mcp('mcp-6', 'Roughform / Search Catalog'), mcp('mcp-7', 'Roughform / Search Catalog'),
        messageItem(8), mcp('mcp-9', 'Roughform / Finish Task'),
      ]);
      expect(grouped.items).toMatchObject([
        { type: 'toolCallSummary', summary: { text: 'Loaded 10 tools, made 2 Roughform calls, made 1 Linear call.' } },
        warned,
        { type: 'toolCallSummary', summary: { text: 'Roughform / Search Catalog · 2 calls' } },
        messageItem(8),
        { type: 'toolCall', toolCall: { id: 'mcp-9' } },
      ]);
      expect(grouped.pendingSummary).toBeUndefined();
    });

    describe('failed commands', () => {
      const failure = (id: string, overrides: Partial<ToolCallTreeNode> = {}) => toolItem(createToolCall(id, 'bash', {
        status: 'error', error: 'Command exited with code 1', error_type: 'command_failed',
        result: { success: false, error: 'Command exited with code 1' }, ...overrides,
      }));
      const group = (items: (ToolCallTimelineItem | MessageTimelineItem)[]) => groupToolCallTimeline(items, {
        recoveredFailures: findRecoveredFailures<MessageTimelineItem>(items, item => item.label === 'user'),
      });

      test('fold into the summary with a count once the agent starts another call', () => {
        expect(group([
          toolItem(createToolCall('cmd-10', 'bash')), failure('cmd-20'), toolItem(createToolCall('edit-30', 'write')),
        ]).pendingSummary?.text).toBe('Ran 2 commands (1 failed), made 1 edit.');
        expect(group([
          failure('cmd-10'), messageItem(20, 'assistant'), toolItem(createToolCall('read-30', 'read')),
        ]).items[0]).toMatchObject({ type: 'toolCallSummary', summary: { text: 'Ran 1 command (1 failed).' } });
      });

      test('stay visible when nothing follows them in the turn', () => {
        const last = failure('cmd-10');
        expect(group([last]).items).toEqual([last]);
        expect(group([
          last, messageItem(20, 'assistant'), messageItem(30, 'user'), toolItem(createToolCall('read-40', 'read')),
        ]).items[0]).toEqual(last);
      });

      test('stay visible beside parallel calls, when expanded, and for other kinds of error', () => {
        const later = toolItem(createToolCall('read-30', 'read'));
        for (const visible of [
          failure('cmd-10', { endTime: 50 }),
          failure('cmd-10', { expanded: true }),
          failure('cmd-10', { error_type: 'validation_error' }),
        ]) {
          expect(group([visible, later]).items).toEqual([visible]);
        }
      });
    });

    test('can be disabled for full tool output mode', () => {
      const items = [
        toolItem(createToolCall('read-1', 'read')),
        toolItem(createToolCall('grep-2', 'grep')),
      ];

      const grouped = groupToolCallTimeline(items, { disabled: true });

      expect(grouped.items).toEqual(items);
      expect(grouped.pendingSummary).toBeUndefined();
    });
  });
});

test('never folds a command of the user into a group', () => {
  expect(canGroupToolCall(createToolCall('call-1', 'read'))).toBe(true);
  expect(canGroupToolCall(createToolCall('call-1', 'read', { userCommand: true }))).toBe(false);
});
