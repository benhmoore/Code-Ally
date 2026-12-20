/**
 * Tests for ToolOrchestrator exploratory tool tracking
 *
 * Validates that the exploratory reminder injection logic (migrated from Agent.ts)
 * correctly tracks consecutive exploratory tool calls and injects warnings.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ToolOrchestrator, IAgentForOrchestrator } from '../ToolOrchestrator.js';
import { ToolManager } from '../../tools/ToolManager.js';
import { reconstructToolCallsFromMessages } from '../../services/conversationTools.js';
import { boundToolCalls } from '../../services/conversationBounds.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { TOOL_GUIDANCE } from '../../config/constants.js';
import type { AgentConfig } from '../../types/index.js';
import type { ToolCall } from '../../types/index.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import { ToolResultManager } from '../../services/ToolResultManager.js';
import { TokenManager } from '../TokenManager.js';
import { ReadTool } from '../../tools/ReadTool.js';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('ToolOrchestrator Exploratory Tracking', () => {
  let orchestrator: ToolOrchestrator;
  let toolManager: ToolManager;
  let activityStream: ActivityStream;
  let mockAgent: IAgentForOrchestrator;
  let agentConfig: AgentConfig;

  it('honors reserved output policy without putting runtime metadata on the model wire', async () => {
    const results = new ToolResultManager(new TokenManager(2000));
    (orchestrator as any).toolResultManager = results;
    const content = 'exact source content '.repeat(2000);
    const formatted = await (orchestrator as any).formatToolResult('reserved-output', {
      success: true, content, _non_truncatable: true, _runtime_only: 'private',
    }, 'reserved-call', 120);
    expect(JSON.parse(formatted).content).toBe(content);
    expect(formatted).not.toContain('_non_truncatable');
    expect(formatted).not.toContain('_runtime_only');
  });

  // Create a mock exploratory tool
  const createMockExploratoryTool = (name: string) => ({
    name,
    description: `Mock ${name} tool`,
    isExploratoryTool: true,
    execute: vi.fn().mockResolvedValue({ success: true, output: 'mock result' }),
  });

  // Create a mock non-exploratory tool
  const createMockNonExploratoryTool = (name: string, breaksStreak = true) => ({
    name,
    description: `Mock ${name} tool`,
    isExploratoryTool: false,
    breaksExploratoryStreak: breaksStreak,
    execute: vi.fn().mockResolvedValue({ success: true, output: 'mock result' }),
  });

  // Create a tool call
  const createToolCall = (name: string, id: string = 'call-1'): ToolCall => ({
    id,
    function: {
      name,
      arguments: '{}',
    },
  });

  beforeEach(() => {
    activityStream = new ActivityStream();

    // Create tool manager with mock tools (using kebab-case names)
    toolManager = new ToolManager([
      createMockExploratoryTool('read') as any,
      createMockExploratoryTool('grep') as any,
      createMockExploratoryTool('glob') as any,
      createMockNonExploratoryTool('write') as any,
      createMockNonExploratoryTool('edit') as any,
      createMockNonExploratoryTool('task', false) as any, // Preserves streak
    ]);

    // Mock agent interface
    mockAgent = {
      resetToolCallActivity: vi.fn(),
      addMessage: vi.fn(),
      getToolAbortSignal: vi.fn().mockReturnValue(undefined),
      getTurnStartTime: vi.fn().mockReturnValue(Date.now()),
      getMaxDuration: vi.fn().mockReturnValue(undefined),
      getAgentName: vi.fn().mockReturnValue('test-agent'),
      getAgentDepth: vi.fn().mockReturnValue(0),
      getTokenManager: vi.fn().mockReturnValue({
        getContextUsagePercentage: vi.fn().mockReturnValue(0),
        trackToolResult: vi.fn().mockReturnValue(null),
      }),
      generateCheckpointReminder: vi.fn().mockReturnValue(null),
    };

    // Standard agent config (not specialized)
    agentConfig = {
      config: {
        model: 'test-model',
        endpoint: 'http://localhost',
        context_size: 8192,
        temperature: 0.7,
        max_tokens: 2048,
        bash_timeout: 120000,
        permission_mode: 'manual',
        parallel_tools: false,
        theme: 'default',
        show_thinking_in_chat: false,
        show_full_tool_output: false,
        tool_call_retry_enabled: true,
        tool_call_max_retries: 3,
        tool_call_repair_attempts: true,
        tool_call_verbose_errors: true,
        dir_tree_max_depth: 3,
        dir_tree_max_files: 50,
        dir_tree_enable: true,
        diff_display_enabled: true,
        diff_display_max_file_size: 1048576,
        diff_display_context_lines: 3,
        diff_display_theme: 'github',
        diff_display_color_removed: 'red',
        diff_display_color_added: 'green',
        diff_display_color_modified: 'yellow',
        tool_result_max_context_percent: 0.2,
        tool_result_min_tokens: 200,
        setup_completed: true,
      } as any,
      isDelegatedAgent: false,
      agentType: 'main',
    };

    orchestrator = new ToolOrchestrator(
      toolManager,
      activityStream,
      mockAgent,
      agentConfig
    );
  });

  describe('Streak tracking', () => {
    it.each(['executeSequential', 'executeConcurrent'])(
      '%s uses actual outcomes when updating exploration guidance', async (method) => {
        const startingStreak = TOOL_GUIDANCE.EXPLORATORY_TOOL_THRESHOLD;
        (orchestrator as any).currentExploratoryStreak = startingStreak;
        vi.spyOn(orchestrator as any, 'executeSingleTool').mockImplementation(async (call: any) => (
          call.function.name === 'write'
            ? { success: false, error: 'Rejected before mutation' }
            : { success: true, content: 'Observation' }
        ));
        vi.spyOn(orchestrator as any, 'processToolResult').mockResolvedValue(undefined);
        await (orchestrator as any)[method]([
          createToolCall('write', 'rejected-write'),
          createToolCall('read', 'observation'),
        ]);
        expect((orchestrator as any).currentExploratoryStreak).toBe(startingStreak + 1);
        expect((orchestrator as any).drainBatchReminders().length).toBeGreaterThan(0);
      },
    );

    it('preserves exploration evidence when a state-changing tool fails', () => {
      (orchestrator as any).currentExploratoryStreak = TOOL_GUIDANCE.EXPLORATORY_TOOL_THRESHOLD;
      (orchestrator as any).maybeInjectExploratoryReminder(createToolCall('write'), {
        success: false, error: 'Validation rejected the operation',
      });
      expect((orchestrator as any).currentExploratoryStreak).toBe(TOOL_GUIDANCE.EXPLORATORY_TOOL_THRESHOLD);
    });

    it('should start with streak at zero', () => {
      expect((orchestrator as any).currentExploratoryStreak).toBe(0);
    });

    it('should increment streak on exploratory tool call', () => {
      const toolCall = createToolCall('read');
      const result = { success: true, output: 'file contents' };

      (orchestrator as any).maybeInjectExploratoryReminder(toolCall, { success: true });

      expect((orchestrator as any).currentExploratoryStreak).toBe(1);
    });

    it('should accumulate streak across consecutive exploratory calls', () => {
      const result = { success: true, output: 'result' };

      (orchestrator as any).maybeInjectExploratoryReminder(createToolCall('read'), { success: true });
      (orchestrator as any).maybeInjectExploratoryReminder(createToolCall('grep'), { success: true });
      (orchestrator as any).maybeInjectExploratoryReminder(createToolCall('glob'), { success: true });

      expect((orchestrator as any).currentExploratoryStreak).toBe(3);
    });

    it('should reset streak on non-exploratory tool call', () => {
      const result = { success: true, output: 'result' };

      // Build up a streak
      (orchestrator as any).maybeInjectExploratoryReminder(createToolCall('read'), { success: true });
      (orchestrator as any).maybeInjectExploratoryReminder(createToolCall('grep'), { success: true });
      expect((orchestrator as any).currentExploratoryStreak).toBe(2);

      // Non-exploratory tool resets it
      (orchestrator as any).maybeInjectExploratoryReminder(createToolCall('write'), { success: true });
      expect((orchestrator as any).currentExploratoryStreak).toBe(0);
    });

    it('should preserve streak for tools with breaksExploratoryStreak: false', () => {
      const result = { success: true, output: 'result' };

      // Build up a streak
      (orchestrator as any).maybeInjectExploratoryReminder(createToolCall('read'), { success: true });
      (orchestrator as any).maybeInjectExploratoryReminder(createToolCall('grep'), { success: true });
      expect((orchestrator as any).currentExploratoryStreak).toBe(2);

      // Tool with breaksExploratoryStreak: false should NOT reset streak
      (orchestrator as any).maybeInjectExploratoryReminder(createToolCall('task'), { success: true });
      expect((orchestrator as any).currentExploratoryStreak).toBe(2);

      // Continue exploratory calls - streak continues from 2
      (orchestrator as any).maybeInjectExploratoryReminder(createToolCall('glob'), { success: true });
      expect((orchestrator as any).currentExploratoryStreak).toBe(3);
    });

    it('should reset streak via public method', () => {
      const result = { success: true, output: 'result' };

      (orchestrator as any).maybeInjectExploratoryReminder(createToolCall('read'), { success: true });
      (orchestrator as any).maybeInjectExploratoryReminder(createToolCall('grep'), { success: true });
      expect((orchestrator as any).currentExploratoryStreak).toBe(2);

      orchestrator.resetExploratoryStreak();
      expect((orchestrator as any).currentExploratoryStreak).toBe(0);
    });
  });

  describe('Warning injection', () => {
    it('should not queue warning before threshold', () => {
      // Call up to threshold - 1
      for (let i = 0; i < TOOL_GUIDANCE.EXPLORATORY_TOOL_THRESHOLD - 1; i++) {
        (orchestrator as any).maybeInjectExploratoryReminder(createToolCall('read'), { success: true });
      }

      expect((orchestrator as any).drainBatchReminders()).toEqual([]);
    });

    it('should queue gentle warning at threshold', () => {
      // Call exactly to threshold
      for (let i = 0; i < TOOL_GUIDANCE.EXPLORATORY_TOOL_THRESHOLD; i++) {
        (orchestrator as any).maybeInjectExploratoryReminder(createToolCall('read'), { success: true });
      }

      // Warning rides the next request's trailing reminder, not the tool result
      const reminders = (orchestrator as any).drainBatchReminders();
      expect(reminders.length).toBeGreaterThan(0);
      const warning = reminders.join('\n\n');
      expect(warning).toContain('since the last concrete implementation step');
      expect(warning).toContain('exploratory');
    });

    it('should queue stern warning at stern threshold', () => {
      // Call to stern threshold
      for (let i = 0; i < TOOL_GUIDANCE.EXPLORATORY_TOOL_STERN_THRESHOLD; i++) {
        (orchestrator as any).maybeInjectExploratoryReminder(createToolCall('read'), { success: true });
      }

      // Stern warning should be more emphatic
      const warning = (orchestrator as any).drainBatchReminders().join('\n\n');
      expect(warning).toContain(String(TOOL_GUIDANCE.EXPLORATORY_TOOL_STERN_THRESHOLD));
      expect(warning).toContain('next step must either execute');
      expect(warning).toContain('Do not perform another read/search merely for reassurance');

      // Drain clears the queue
      expect((orchestrator as any).drainBatchReminders()).toEqual([]);
    });
  });

  describe('Runtime status', () => {
    it('lists live background work on every request, without a preceding tool batch', () => {
      const agent = { ...mockAgent, getInstanceId: vi.fn().mockReturnValue('owner-1') };
      const local = new ToolOrchestrator(toolManager, activityStream, agent, agentConfig);
      const statusFor = vi.fn((owner: string) => owner === 'owner-1' ? ['Background agent bg-1 [running, 2m]'] : []);
      const get = vi.spyOn(ServiceRegistry.getInstance(), 'get').mockImplementation(((name: string) =>
        name === 'background_agent_manager' ? { getStatusReminders: statusFor } : null) as any);
      try {
        // e.g. the first request after compaction or a new user message: no tools ran.
        expect((local as any).drainBatchReminders().join('\n')).toContain('bg-1 [running');
        // Still visible on the next request while the work is live, and not duplicated.
        const next = (local as any).drainBatchReminders();
        expect(next.filter((text: string) => text.includes('bg-1'))).toHaveLength(1);
        expect(statusFor).toHaveBeenCalledWith('owner-1');

        statusFor.mockReturnValue([]);
        expect((local as any).drainBatchReminders()).toEqual([]);
      } finally {
        get.mockRestore();
      }
    });
  });

  describe('Repeated-failure warnings', () => {
    const repeatedFailure = {
      toolName: 'edit', count: 3, isValidRepeat: false, issueType: 'repeated_failure', severity: 'high',
      customMessage: 'edit has repeatedly failed on the same target. Inspect the failure and change approach.',
    };

    it('does not warn a call that succeeded despite the prior failure streak', async () => {
      (orchestrator as any).cycleDetectionResults = new Map([['call-ok', repeatedFailure]]);
      await (orchestrator as any).formatToolResult('edit', { success: true, content: 'patched' }, 'call-ok');
      expect((orchestrator as any).drainBatchReminders().join('\n')).not.toContain('repeatedly failed');
    });

    it('still warns when the predicted repeat fails again', async () => {
      (orchestrator as any).cycleDetectionResults = new Map([['call-bad', repeatedFailure]]);
      await (orchestrator as any).formatToolResult('edit', { success: false, error: 'context mismatch' }, 'call-bad');
      expect((orchestrator as any).drainBatchReminders().join('\n')).toContain('repeatedly failed');
    });
  });

  describe('Batch output budgeting', () => {
    it('admits six small read results within one bounded batch', async () => {
      const dir = await fs.mkdtemp(join(tmpdir(), 'ally-read-batch-'));
      const file = join(dir, 'source.txt');
      await fs.writeFile(file, Array.from({ length: 40 }, (_, index) => `line ${index}`).join('\n'));
      const read = new ReadTool(activityStream);
      const agent = { ...mockAgent, getInstanceId: vi.fn().mockReturnValue('agent-budget') };
      const local = new ToolOrchestrator(new ToolManager([read]), activityStream, agent, agentConfig);
      const get = vi.spyOn(ServiceRegistry.getInstance(), 'get').mockImplementation(((name: string) => {
        if (name !== 'context_budget') return null;
        return { get: () => ({ usableBudget: 10_000, maxToolBatchTokens: 3_000, maxToolResultTokens: 1_500 }) };
      }) as any);
      try {
        const calls = Array.from({ length: 6 }, (_, index) => createToolCall('read', `read-${index}`));
        const outputBudget = (local as any).createBatchOutputBudget(calls);
        expect([...outputBudget.maxResultTokensByCallId.values()]).toEqual(Array(6).fill(500));
        const results = await Promise.all(calls.map((call, index) => read.execute(
          { file_path: file, offset: index * 6 + 1, limit: 6 },
          call.id, undefined, false, false, { outputBudget },
        )));
        expect(results.every(result => result.success)).toBe(true);
        expect(results.map(result => result.total_lines)).toEqual(Array(6).fill(6));
      } finally {
        get.mockRestore();
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('assigns enforceable shares to both reads and truncatable outputs', () => {
      const budgetedTool = {
        name: 'read',
        description: 'Read',
        getEstimatedOutputSize: () => 800,
      };
      const ordinaryTool = {
        name: 'grep',
        description: 'Grep',
        getEstimatedOutputSize: () => 600,
      };
      const tm = new ToolManager([budgetedTool as any, ordinaryTool as any]);
      const agent = {
        ...mockAgent,
        getInstanceId: vi.fn().mockReturnValue('agent-budget'),
      };
      const local = new ToolOrchestrator(tm, activityStream, agent, agentConfig);
      const registry = ServiceRegistry.getInstance();
      const get = vi.spyOn(registry, 'get').mockImplementation(((name: string) => {
        if (name !== 'context_budget') return null;
        return {
          get: () => ({ maxToolBatchTokens: 1_000, maxToolResultTokens: 800 }),
        };
      }) as any);

      try {
        const budget = (local as any).createBatchOutputBudget([
          createToolCall('read', 'read-1'),
          createToolCall('grep', 'grep-1'),
          createToolCall('read', 'read-2'),
        ]);

        expect(budget.limitTokens).toBe(1_000);
        expect([...budget.maxResultTokensByCallId]).toEqual([
          ['read-1', 333], ['grep-1', 333], ['read-2', 333],
        ]);
      } finally {
        get.mockRestore();
      }
    });

    it('shares the batch allowance across parallel truncatable outputs', () => {
      const ordinaryTool = {
        name: 'grep',
        description: 'Grep',
      };
      const tm = new ToolManager([ordinaryTool as any]);
      const agent = { ...mockAgent, getInstanceId: vi.fn().mockReturnValue('agent-budget') };
      const local = new ToolOrchestrator(tm, activityStream, agent, agentConfig);
      const registry = ServiceRegistry.getInstance();
      const get = vi.spyOn(registry, 'get').mockImplementation(((name: string) => {
        if (name !== 'context_budget') return null;
        return { get: () => ({ maxToolBatchTokens: 1_000, maxToolResultTokens: 800 }) };
      }) as any);

      try {
        const budget = (local as any).createBatchOutputBudget([
          createToolCall('grep', 'grep-1'),
          createToolCall('grep', 'grep-2'),
          createToolCall('grep', 'grep-3'),
          createToolCall('grep', 'grep-4'),
        ]);

        expect([...budget.maxResultTokensByCallId.values()]).toEqual([250, 250, 250, 250]);
        expect([...budget.maxResultTokensByCallId.values()].reduce((sum, value) => sum + value, 0)).toBeLessThanOrEqual(1_000);
      } finally {
        get.mockRestore();
      }
    });
  });

  describe('saved tool display', () => {
    async function replay(name: string, args: object, fields: object, deferred = false) {
      const call = createToolCall(name);
      call.function.arguments = JSON.stringify({ file_path: 'a.ts', ...args });
      await (orchestrator as any).processToolResult(call, {
        success: true, error: '', content: 'Done', file_path: '/project/a.ts', ...fields,
      }, undefined, deferred);
      const message = vi.mocked(mockAgent.addMessage).mock.calls[0]![0];
      const history = JSON.parse(JSON.stringify([
        { role: 'assistant', content: '', tool_calls: [call] }, message,
      ]));
      const calls = reconstructToolCallsFromMessages(history, { get: () => null });
      return { display: message.metadata.tool_result[call.id], restored: boundToolCalls(calls)[0]! };
    }

    it.each([false, true])('restores MCP details without a live server (deferred %s)', async deferred => {
      const content = '{"items":[{"id":"raw-id"}]}';
      const mcp = { label: 'Example / Search', summary: '1 result', groupable: true };
      const { display, restored } = await replay('mcp-example-search', {}, {
        content, display_content: mcp.summary, _mcp: mcp,
      }, deferred);
      expect(display).toEqual({ mcp, content, display_content: mcp.summary });
      expect(restored).toMatchObject({ mcp, status: 'success', output: content });
    });

    it('replays the actual deferred patch and failed check without copying snapshots or diagnostics', async () => {
      const diff = '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-before\n+after\n';
      const { display, restored } = await replay('apply-patch', { patch: 'proposal' }, {
        diff, updated_content: 'full snapshot', file_check: { passed: false, errors: ['details'] },
      }, true);
      expect(display).toEqual({ content: 'Done', diff, file_check: { passed: false } });
      expect(restored.diffPreview).toMatchObject({ patch: diff, filePath: 'a.ts' });
      expect(restored.result?.file_check?.passed).toBe(false);
    });

    it('reconstructs a new file directly from existing arguments', async () => {
      const { display, restored } = await replay('write', { content: 'new file' }, {});
      expect(display).toEqual({ content: 'Done' });
      expect(restored.diffPreview).toMatchObject({ newContent: 'new file', oldContent: '' });
    });

    it('marks oversized patches without displaying an empty diff or losing check failures', async () => {
      const bulk = 'x'.repeat(100_000);
      const { display, restored } = await replay('apply-patch', { patch: bulk }, {
        diff: bulk, file_check: { passed: false },
      });
      expect(display).toEqual({ content: 'Done', diffTooLarge: true, file_check: { passed: false } });
      expect(restored.diffPreview?.tooLarge).toBe(true);
      expect(restored.diffPreview?.patch).toBeUndefined();
      expect(restored.result?.file_check?.passed).toBe(false);
      expect(Buffer.byteLength(JSON.stringify(restored))).toBeLessThanOrEqual(64 * 1024);
    });

    it('does not reconstruct a failed write as an applied edit', async () => {
      const { restored } = await replay('write', { content: 'proposal' }, { success: false, error: 'File exists' });
      expect(restored.diffPreview).toBeUndefined();
    });
  });

  describe('Tool result deduplication eligibility', () => {
    it('deduplicates successful exploratory observations', async () => {
      const tokenManager = mockAgent.getTokenManager();

      await (orchestrator as any).processToolResult(
        createToolCall('read'),
        { success: true, error: '', content: 'same observation' },
      );

      expect(tokenManager.trackToolResult).toHaveBeenCalledOnce();
    });

    it('preserves repeated exploratory failures as independent evidence', async () => {
      const tokenManager = mockAgent.getTokenManager();

      await (orchestrator as any).processToolResult(
        createToolCall('read'),
        { success: false, error: 'read failed', error_type: 'file_error' },
      );

      expect(tokenManager.trackToolResult).not.toHaveBeenCalled();
    });

    it('preserves successful state-changing results as independent evidence', async () => {
      const tokenManager = mockAgent.getTokenManager();

      await (orchestrator as any).processToolResult(
        createToolCall('write'),
        { success: true, error: '', content: 'file written' },
      );

      expect(tokenManager.trackToolResult).not.toHaveBeenCalled();
    });
  });

  describe('Delegated agent handling', () => {
    it('should skip injection for delegated agents', () => {
      // Create orchestrator with delegated agent config
      const specializedConfig: AgentConfig = {
        ...agentConfig,
        isDelegatedAgent: true,
        agentType: 'task',
      };

      const specializedOrchestrator = new ToolOrchestrator(
        toolManager,
        activityStream,
        mockAgent,
        specializedConfig
      );

      // Make many exploratory calls
      for (let i = 0; i < TOOL_GUIDANCE.EXPLORATORY_TOOL_STERN_THRESHOLD + 5; i++) {
        (specializedOrchestrator as any).maybeInjectExploratoryReminder(createToolCall('read'), { success: true });
      }

      // Nothing queued (delegated agents are supposed to explore)
      expect((specializedOrchestrator as any).drainBatchReminders()).toEqual([]);
    });
  });

  describe('main-agent-only execution guard', () => {
    const createMainOnlyTool = () => ({
      name: 'memory',
      description: 'Main agent only',
      mainAgentOnly: true,
      requiresConfirmation: false,
      execute: vi.fn().mockResolvedValue({ success: true, output: 'should not run' }),
    });

    it('rejects a main-agent-only tool for a delegated (specialized) agent without executing it', async () => {
      const mainOnlyTool = createMainOnlyTool();
      const tm = new ToolManager([mainOnlyTool as any]);
      const delegated = new ToolOrchestrator(tm, activityStream, mockAgent, {
        ...agentConfig,
        isDelegatedAgent: true,
        agentType: 'task',
      });

      const result = await (delegated as any).executeSingleTool(createToolCall('memory'));

      expect(result.success).toBe(false);
      expect(result.error).toContain('only available to the main assistant');
      expect(mainOnlyTool.execute).not.toHaveBeenCalled();
    });

    it('does not block a main-agent-only tool for the main (non-specialized) agent', async () => {
      const mainOnlyTool = createMainOnlyTool();
      const tm = new ToolManager([mainOnlyTool as any]);
      const main = new ToolOrchestrator(tm, activityStream, mockAgent, {
        ...agentConfig,
        isDelegatedAgent: false,
        agentType: 'main',
      });

      // The guard is a no-op for the main agent: the call is not short-circuited with
      // the main-only rejection (downstream pipeline behavior is out of scope here).
      const result = await (main as any).executeSingleTool(createToolCall('memory'));

      expect(result.error || '').not.toContain('only available to the main assistant');
    });
  });
});
