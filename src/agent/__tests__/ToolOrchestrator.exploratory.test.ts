// Exploratory results, runtime reminders and execution boundaries.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ToolOrchestrator, IAgentForOrchestrator } from '../ToolOrchestrator.js';
import { ToolManager } from '../../tools/ToolManager.js';
import { WriteScope } from '../../security/WriteScope.js';
import { reconstructToolCallsFromMessages } from '../../services/conversationTools.js';
import { boundToolCalls } from '../../services/conversationBounds.js';
import { ActivityStream } from '../../services/ActivityStream.js';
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
    expect(formatted).toBe(content);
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
  const createMockNonExploratoryTool = (name: string) => ({
    name,
    description: `Mock ${name} tool`,
    isExploratoryTool: false,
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
      createMockNonExploratoryTool('task') as any,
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
        theme: 'auto',
        show_thinking_in_chat: false,
        show_full_tool_output: false,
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

  it.each(['executeSequential', 'executeConcurrent'])(
    '%s permits productive exploration without pushing edits or delegation', async method => {
      const calls = Array.from({ length: 10 }, (_, i) => ({
        ...createToolCall('read', 'read-' + i),
        function: { name: 'read', arguments: { file_path: 'file-' + i } },
      }));
      vi.spyOn(orchestrator as any, 'executeSingleTool').mockImplementation(async (call: any) => ({
        success: true, content: call.id,
      }));
      const process = vi.spyOn(orchestrator as any, 'processToolResult').mockResolvedValue(undefined);
      await (orchestrator as any)[method](calls);
      expect(process).toHaveBeenCalledTimes(calls.length);
      expect(orchestrator.drainBatchReminders()).toEqual([]);
    },
  );

  it.each([
    { names: ['read'], counts: [0], warn: false },
    { names: ['grep'], counts: [0], warn: true },
    { names: ['grep', 'glob'], counts: [0, 2], warn: false },
  ])('checks search guidance against current results for $names', async ({ names, counts, warn }) => {
    const results = counts.map(total_matches => ({ success: true, total_matches }));
    vi.spyOn(orchestrator as any, 'executeSequential').mockResolvedValue(results);
    vi.spyOn(orchestrator as any, 'executeConcurrent').mockResolvedValue(results);
    const warning = { toolName: 'Search', count: 3, isValidRepeat: false, customMessage: 'Try another query' };
    await orchestrator.executeToolCalls(names.map(name => createToolCall(name, name)),
      new Map([['global-pattern-detection', warning]]));
    expect(orchestrator.drainBatchReminders()).toEqual(warn ? [warning.customMessage] : []);
  });

  describe('Runtime status', () => {
    it('lists live background work when it changes and once per epoch, without a preceding tool batch', () => {
      const agent = { ...mockAgent, getInstanceId: vi.fn().mockReturnValue('owner-1') };
      const local = new ToolOrchestrator(toolManager, activityStream, agent, agentConfig);
      let elapsed = 0;
      const line = (id: string, status: string) => ({ state: `${id} ${status}`, text: `${id} [${status}, ${++elapsed}m]` });
      const statusFor = vi.fn((_owner: string) => [line('bg-1', 'running')]);
      const get = vi.spyOn(ServiceRegistry.getInstance(), 'get').mockImplementation(((name: string) =>
        name === 'background_agent_manager' ? { getStatusReminders: statusFor } : null) as any);
      try {
        // e.g. the first request after compaction or a new user message: no tools ran.
        expect(local.drainBatchReminders('turn-1').join('\n')).toContain('bg-1 [running');
        // Elapsed time alone is not news.
        expect(local.drainBatchReminders('turn-1')).toEqual([]);
        expect(statusFor).toHaveBeenCalledWith('owner-1');

        statusFor.mockImplementation(() => [line('bg-1', 'running'), line('bg-2', 'running')]);
        const added = local.drainBatchReminders('turn-1').join('\n');
        expect(added).toContain('bg-2');
        expect(added).not.toContain('bg-1');

        const fresh = local.drainBatchReminders('turn-2').join('\n');
        expect(fresh).toContain('bg-1');
        expect(fresh).toContain('bg-2');

        statusFor.mockReturnValue([]);
        expect(local.drainBatchReminders('turn-2')).toEqual([]);
      } finally {
        get.mockRestore();
      }
    });
  });

  it('refuses edits outside a delegated agent’s write scope before asking for permission', async () => {
    const local = new ToolOrchestrator(toolManager, activityStream, mockAgent, {
      ...agentConfig, isDelegatedAgent: true, writeScope: await WriteScope.create(['src/ui']),
    });
    vi.spyOn(toolManager, 'getTool').mockImplementation(name => ({
      name, isExploratoryTool: false, capabilities: [], capabilitiesFor: () => [], requiresConfirmation: () => false,
      formatSubtext: () => null,
    }) as any);
    const execute = vi.spyOn(toolManager, 'executeTool').mockResolvedValue({ success: true, content: 'ok', error: '' });
    const run = async (name: string, args: Record<string, unknown>) =>
      (await local.executeToolCalls([{ id: name, type: 'function', function: { name, arguments: args } }]))[0]!;
    const refused = await run('write', { file_path: 'src/ui/../agent/Agent.ts', content: '' });
    expect(refused).toMatchObject({ success: false, error_type: 'permission_error' });
    expect(refused.error).toContain('write scope (src/ui)');
    expect(execute).not.toHaveBeenCalled();
    for (const [name, file_path] of [['write', 'src/ui/new.ts'], ['read', 'src/agent/Agent.ts']] as const)
      expect((await run(name, { file_path })).error ?? '').not.toContain('write scope');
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
      const mcp = { label: 'Example / Search', summary: '1 result' };
      const { display, restored } = await replay('mcp-example-search', {}, {
        content, display_content: mcp.summary, _mcp: mcp,
      }, deferred);
      expect(display).toEqual({ mcp, content, display_content: mcp.summary });
      expect(restored).toMatchObject({ mcp, status: 'success', output: content });
    });

    it('replays the actual deferred patch and the first reason of a failed check without copying snapshots', async () => {
      const diff = '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-before\n+after\n';
      const { display, restored } = await replay('apply-patch', { patch: 'proposal' }, {
        diff, updated_content: 'full snapshot', file_check: { passed: false, errors: [{ message: 'Missing import', line: 3 }, { message: 'Unused name', line: 9 }] },
      }, true);
      expect(display).toEqual({ content: 'Done', diff, file_check: { passed: false, errors: [{ message: 'Missing import' }] } });
      expect(restored.diffPreview).toMatchObject({ patch: diff, filePath: 'a.ts' });
      expect(restored.result?.file_check).toEqual({ passed: false, errors: [{ message: 'Missing import' }] });
    });

    it('does not send the applied diff back to the model', async () => {
      const call = createToolCall('apply-patch');
      await (orchestrator as any).processToolResult(call, {
        success: true, error: '', content: 'Done', file_path: '/project/a.ts', hunks_applied: 1,
        diff: '@@ -1 +1 @@\n-before\n+after\n',
      });
      const message = vi.mocked(mockAgent.addMessage).mock.calls[0]![0];
      expect(message.content).toContain('hunks_applied');
      expect(message.content).not.toContain('+after');
      expect(message.metadata.tool_result[call.id].diff).toContain('+after');
    });

    it('reconstructs a new file directly from existing arguments', async () => {
      const { display, restored } = await replay('write', { content: 'new file' }, {});
      expect(display).toEqual({ content: 'Done' });
      expect(restored.diffPreview).toMatchObject({ newContent: 'new file', oldContent: '' });
    });

    it('marks oversized patches without displaying an empty diff or losing check failures', async () => {
      const bulk = 'x'.repeat(100_000);
      const { display, restored } = await replay('apply-patch', { patch: bulk }, {
        diff: bulk, file_check: { passed: false, errors: [{ line: 3, message: 'Missing import' }, { line: 4, message: 'Another' }] },
      });
      expect(display).toEqual({ content: 'Done', diffTooLarge: true, file_check: { passed: false, errors: [{ message: 'Missing import' }] } });
      expect(restored.diffPreview?.tooLarge).toBe(true);
      expect(restored.diffPreview?.patch).toBeUndefined();
      expect(restored.result?.file_check).toEqual({ passed: false, errors: [{ message: 'Missing import' }] });
      expect(Buffer.byteLength(JSON.stringify(restored))).toBeLessThanOrEqual(64 * 1024);
    });

    it('keeps nothing of a check whose errors were there before the edit', async () => {
      const { display } = await replay('apply-patch', { patch: 'p' }, {
        file_check: { passed: false, errors: [], pre_existing_errors: 59, message: 'This edit introduced no new errors.' },
      });
      expect(display).toEqual({ content: 'Done' });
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
        agentType: 'agent',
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
