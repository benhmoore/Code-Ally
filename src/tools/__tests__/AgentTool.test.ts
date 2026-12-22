/**
 * Tests for AgentTool
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BackgroundAgentManager } from '@services/BackgroundAgentManager.js';
import { BraveProvider } from '../../services/providers/index.js';
import { ToolManager } from '../ToolManager.js';
import { createBuiltInTools } from '../createBuiltInTools.js';
import { DEFAULT_CONFIG } from '@config/defaults.js';
import { AgentTool } from '@tools/AgentTool.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { AGENT_CONFIG } from '@config/constants.js';
import { ActivityEventType } from '../../types/index.js';
import { ConfigurableModelClient } from '../../llm/ConfigurableModelClient.js';

describe('AgentTool', () => {
  let activityStream: ActivityStream;
  let registry: ServiceRegistry;
  let tool: AgentTool;

  beforeEach(async () => {
    activityStream = new ActivityStream();
    registry = ServiceRegistry.getInstance();


    // Mock LLM client and other services for sub-agent creation
    const mockModelClient = {
      send: vi.fn().mockResolvedValue({
        content: 'Mock agent response',
        tool_calls: [],
        interrupted: false,
        error: null,
      }),
      cancel: vi.fn(),
      close: vi.fn(),
    };

    const mockToolManager = {
      getTools: vi.fn().mockReturnValue([]),
      getFunctionDefinitions: vi.fn().mockReturnValue([]),
      clearCurrentTurn: vi.fn(),
      getAllTools: vi.fn().mockReturnValue([]),
    };

    const mockConfig = {
      model: 'test-model',
      endpoint: 'http://localhost:11434',
      context_size: 4096,
      temperature: 0.1,
      max_tokens: 2048,
      bash_timeout: 5000,
      permission_mode: 'manual',
      parallel_tools: false,
      theme: 'default',
      show_thinking_in_chat: false,
      show_full_tool_output: false,
      show_tool_parameters_in_chat: false,
      diff_display_enabled: true,
      diff_display_max_file_size: 1048576,
      diff_display_context_lines: 3,
      diff_display_theme: 'github-dark',
      diff_display_color_removed: 'red',
      diff_display_color_added: 'green',
      diff_display_color_modified: 'yellow',
      tool_result_max_context_percent: 0.2,
      tool_result_min_tokens: 200,
      setup_completed: true,
      reasoning_effort: undefined,
    };

    const mockConfigManager = {
      getConfig: vi.fn().mockReturnValue(mockConfig),
      getValue: vi.fn().mockImplementation((key: string, defaultValue?: any) => {
        return mockConfig[key as keyof typeof mockConfig] ?? defaultValue;
      }),
    };

    const mockPermissionManager = {
      checkPermission: vi.fn().mockResolvedValue(true),
    };

    // Mock AgentPoolService
    const mockAgentPool = {
      acquire: vi.fn().mockImplementation(async () => {
        // Return mock pooled agent
        return {
          agent: {
            interrupt: vi.fn(),
            sendMessage: vi.fn().mockResolvedValue('Agent task completed successfully'),
            getTokenManager: vi.fn().mockReturnValue({
              getContextUsagePercentage: () => 0,
              getCurrentTokenCount: () => 0,
            }),
            getToolUseCount: vi.fn().mockReturnValue(0),
          },
          agentId: 'test-agent-id',
          release: async () => {},
        };
      }),
    };

    // Register with correct service names
    registry.registerInstance('background_agent_manager', new BackgroundAgentManager());
    registry.registerInstance('model_client', mockModelClient);
    registry.registerInstance('tool_manager', mockToolManager);
    registry.registerInstance('config_manager', mockConfigManager);
    registry.registerInstance('permission_manager', mockPermissionManager);
    registry.registerInstance('agent_pool', mockAgentPool);

    tool = new AgentTool(activityStream);
  });

  afterEach(async () => {

    await registry.get('background_agent_manager')?.shutdown();
    await registry.shutdown();

  });

  describe('metadata', () => {
    it('should have correct metadata', () => {
      expect(tool.name).toBe('agent');
      expect(tool.requiresConfirmation({})).toBe(false);
      expect(tool.suppressExecutionAnimation).toBe(true);
    });
  });

  describe('validation', () => {
    it('should reject missing task_prompt parameter', async () => {
      const result = await tool.execute({}, 'test-call-id');

      expect(result.success).toBe(false);
      expect(result.error).toContain('task_prompt');
    });

    it('should reject non-string task_prompt', async () => {
      const result = await tool.execute({
        task_prompt: 123,
      }, 'test-call-id');

      expect(result.success).toBe(false);
      expect(result.error).toContain('must be a string');
    });


    it('should reject invalid thoroughness value', async () => {
      const result = await tool.execute({
        task_prompt: 'Test task',
        thoroughness: 'invalid',
      }, 'test-call-id');

      expect(result.success).toBe(false);
      expect(result.error).toContain('thoroughness must be one of');
    });

    it('should reject agent delegation beyond maximum depth', async () => {
      // Mock a parent agent at maximum depth
      const mockParentAgent = {
        getInstanceId: () => 'parent-id',
        getAgentDepth: vi.fn().mockReturnValue(AGENT_CONFIG.MAX_AGENT_DEPTH),
      };

      registry.registerInstance('agent', mockParentAgent);

      const result = await tool.execute({
        task_prompt: 'Test task at excessive depth',
      }, 'test-call-id');

      expect(result.success).toBe(false);
      expect(result.error).toContain('maximum nesting depth');
      expect(result.error).toContain('exceeded');
      expect(result.error_type).toBe('depth_limit_exceeded');
    });

    it('should allow agent delegation at depth 1', async () => {
      // Mock a root agent at depth 0
      const mockRootAgent = {
        getInstanceId: () => 'parent-id',
        getAgentDepth: vi.fn().mockReturnValue(0),
      };

      registry.registerInstance('agent', mockRootAgent);

      const result = await tool.execute({
        task_prompt: 'Test task at depth 1',
      }, 'test-call-id');

      expect(result.success).toBe(true);
    });

    it('should reject delegation from a sub-agent (single-level delegation)', async () => {
      // Single-level delegation: a sub-agent (depth >= 1) is a leaf and cannot
      // delegate further, so newDepth would exceed MAX_AGENT_DEPTH (1). This is the
      // backstop for the delegated tool allowlist.
      const mockSubAgent = {
        getInstanceId: () => 'parent-id',
        getAgentDepth: vi.fn().mockReturnValue(1),
        getAgentName: vi.fn().mockReturnValue('task'),
      };

      registry.registerInstance('agent', mockSubAgent);

      const result = await tool.execute({
        task_prompt: 'Sub-agent attempting to delegate',
      }, 'test-call-id');

      expect(result.success).toBe(false);
      expect(result.error_type).toBe('depth_limit_exceeded');
    });
  });

  describe('access policy', () => {
    it('searches directly from the main assistant and a read-only delegate', async () => {
      const root = new ToolManager(createBuiltInTools(activityStream, DEFAULT_CONFIG));
      registry.registerInstance('tool_manager', root);
      const store = {
        isSearchConfigured: () => true,
        getSettings: () => ({ searchProvider: 'brave', searchAPIKey: 'fixture' }),
        incrementSearchCount: vi.fn(),
        saveSettings: vi.fn(),
      };
      registry.registerInstance('integration_store', store as any);
      const hit = { title: 'Reference', url: 'https://example.org/', snippet: 'Documentation' };
      const search = vi.spyOn(BraveProvider.prototype, 'search').mockResolvedValue([hit]);
      try {
        await tool.execute({ task_prompt: 'Review', read_only: true }, 'review');
        const [, child] = vi.mocked(registry.get('agent_pool')!.acquire).mock.calls[0]!;
        for (const [name, manager] of [['ally', root], ['task', child!]] as const) {
          const result = await manager.executeTool('web-search', { query: 'docs' }, name, false, undefined, false, false, name);
          expect(result).toMatchObject({ success: true, results: [hit] });
        }
        expect(search).toHaveBeenCalledTimes(2);
        expect(store.incrementSearchCount).toHaveBeenCalledTimes(2);
      } finally {
        search.mockRestore();
      }
    });

    it('passes a write scope to the agent and explains it', async () => {
      const result = await tool.execute({ task_prompt: 'Build it', write_paths: ['src/ui', 'README.md'] }, 'scoped');
      expect(result.success, result.error).toBe(true);
      const [config] = vi.mocked(registry.get('agent_pool')!.acquire).mock.calls[0]!;
      expect(config.writeScope?.describe()).toBe('src/ui, README.md');
      expect(config.baseAgentPrompt).toContain('Edit only: src/ui, README.md.');
    });

    it.each([
      { agent_type: 'task' }, { agent_type: 'reviewer' }, { read_only: 'false' },
      { write_paths: [] }, { write_paths: 'src' }, { write_paths: ['src/**'] }, { write_paths: ['src'], read_only: true },
    ])(
      'rejects unsupported parameters %j before starting a task', async args => {
        const result = await tool.execute({ task_prompt: 'Review', ...args }, 'invalid');
        expect(result.error_type).toBe('validation_error');
        expect(registry.get('agent_pool')!.acquire).not.toHaveBeenCalled();
      }
    );

    it.each([
      { plan: false, read_only: false },
      { plan: false, read_only: true },
      { plan: true, read_only: false },
      { plan: true, read_only: undefined },
    ])('enforces the task tool boundary %j', async ({ plan, read_only }) => {
      const tools = createBuiltInTools(activityStream, DEFAULT_CONFIG);
      vi.mocked(registry.get('tool_manager')!.getAllTools).mockReturnValue(tools);
      registry.registerInstance('plan_mode_manager', { isActive: () => plan } as any);
      const result = await tool.execute({ task_prompt: 'Review', read_only }, 'review');
      expect(result.success, result.error).toBe(true);
      const [config, manager] = vi.mocked(registry.get('agent_pool')!.acquire).mock.calls[0]!;
      expect(manager!.getAllTools().map(t => t.name)).toEqual(config.allowedTools);
      expect(config.allowedTools).toContain('read');
      for (const name of ['agent', 'sessions']) expect(manager!.getTool(name)).toBeFalsy();
      for (const name of ['web-search', 'web-fetch']) expect(!!manager!.getTool(name)).toBe(!plan);
      for (const name of ['write', 'apply-patch', 'bash', 'memory', 'scheduled-tasks']) {
        expect(!!manager!.getTool(name)).toBe(!plan && !read_only);
      }
      if (plan || read_only) {
        const denied = await manager!.executeTool('write', {});
        expect(denied.success).toBe(false);
      }
    });
  });

  describe('execution', () => {
    it.each([
      { read_only: true, requested: undefined, expected: 'medium' },
      { read_only: true, requested: 'quick', expected: 'quick' },
      { read_only: false, requested: undefined, expected: 'uncapped' },
    ])('selects the appropriate depth for $expected', async ({ read_only, requested, expected }) => {
      const execute = vi.spyOn(tool as any, 'executeSingleAgent').mockResolvedValue({ success: true });
      await tool.execute({ task_prompt: 'Test', read_only, thoroughness: requested }, 'task');
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({ thoroughness: expected }));
    });

    it('should execute single agent delegation', async () => {
      const result = await tool.execute({
        task_prompt: 'Test task for agent',
      }, 'test-call-id');

      expect(result.success).toBe(true);
      expect(result.agent_used).toBeDefined();
      expect(result.content).toBeDefined();
      const pool = registry.get('agent_pool') as any;
      expect(pool.acquire).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        registry.get('model_client'),
      );
    });

    it('runs the built-in task', async () => {
      const result = await tool.execute({
        task_prompt: 'Test task without agent name',
      }, 'test-call-id');

      expect(result.success).toBe(true);
      expect(result.agent_used).toBe('task');
    });

    it('preloads context files through one read call per path', async () => {
      const manager = registry.get('tool_manager') as any;
      manager.getTool = vi.fn().mockReturnValue({ name: 'read' });
      manager.executeTool = vi.fn(async (_name: string, args: any) => ({
        success: true,
        content: `contents of ${args.file_path}`,
        files_read: 1,
      }));

      const result = await tool.execute({
        task_prompt: 'Audit these files',
        context_files: ['src/one.ts', 'src/two.ts'],
      }, 'test-call-id');

      expect(result.success).toBe(true);
      expect(manager.executeTool).toHaveBeenCalledTimes(2);
      expect(manager.executeTool.mock.calls.map((call: any[]) => call[1].file_path))
        .toEqual(['src/one.ts', 'src/two.ts']);
      expect(manager.executeTool.mock.calls.every((call: any[]) => typeof call[1].file_path === 'string'))
        .toBe(true);
    });

    it('reports the specific context file whose read failed', async () => {
      const manager = registry.get('tool_manager') as any;
      manager.getTool = vi.fn().mockReturnValue({ name: 'read' });
      manager.executeTool = vi.fn()
        .mockResolvedValueOnce({ success: true, content: 'first file' })
        .mockResolvedValueOnce({ success: false, error: 'not found', error_type: 'file_error' });

      const result = await tool.execute({
        task_prompt: 'Audit these files',
        context_files: ['src/one.ts', 'src/missing.ts'],
      }, 'test-call-id');

      expect(result.success).toBe(false);
      expect(result.error).toContain('src/missing.ts');
      expect(result.error).toContain('not found');
    });



    it('should include duration in results', async () => {
      const result = await tool.execute({
        task_prompt: 'Test task',
      }, 'test-call-id');

      expect(result.success).toBe(true);
      expect(result.duration_seconds).toBeDefined();
      expect(typeof result.duration_seconds).toBe('number');
    });
  });

  describe('event emission', () => {
    it('should emit AGENT_START and AGENT_END events', async () => {
      const events: any[] = [];
      activityStream.subscribe('*', (event) => {
        events.push(event);
      });

      await tool.execute({
        task_prompt: 'Test task',
      }, 'test-call-id');

      const startEvents = events.filter((e) => e.type === 'agent_start');
      const endEvents = events.filter((e) => e.type === 'agent_end');

      expect(startEvents.length).toBeGreaterThan(0);
      await registry.get('background_agent_manager')!.listTasks()[0]!.promise;
      expect(events.filter((event: any) => event.type === 'agent_end').length).toBeGreaterThan(0);
    });
  });

  describe('function definition contract', () => {
    it('should expose the documented parameter schema', () => {
      const def = tool.getFunctionDefinition();
      expect(def.type).toBe('function');
      expect(def.function.name).toBe('agent');

      const props = def.function.parameters.properties as Record<string, any>;
      // The full public parameter surface the consolidation must preserve.
      expect(Object.keys(props).sort()).toEqual(
        ['read_only', 'write_paths', 'model', 'connection', 'context_files', 'context_images', 'description', 'notify_when_done', 'task_prompt', 'thoroughness'].sort()
      );
      expect(props.task_prompt.type).toBe('string');
      expect(props.read_only.type).toBe('boolean');
      expect(props.description.type).toBe('string');
      expect(props.thoroughness.type).toBe('string');
      expect(props.context_files.type).toBe('array');
      expect(props.context_files.items.type).toBe('string');
      expect(props.context_images.type).toBe('array');
      expect(props.context_images.items.type).toBe('string');
      expect(props).not.toHaveProperty('run_in_background');
      expect(props.notify_when_done.type).toBe('boolean');

      // task_prompt is the only required parameter.
      expect(def.function.parameters.required).toEqual(['task_prompt']);
    });
  });

  describe('extended validation', () => {
    it('should reject invalid or oversized display descriptions', async () => {
      const invalid = await tool.execute({
        task_prompt: 'Test task',
        description: 42,
      }, 'test-call-id');
      expect(invalid.success).toBe(false);
      expect(invalid.error).toContain('description must be a string');

      const oversized = await tool.execute({
        task_prompt: 'Test task',
        description: 'x'.repeat(121),
      }, 'test-call-id');
      expect(oversized.success).toBe(false);
      expect(oversized.error).toContain('Maximum length is 120');
    });

    it('should reject non-array context_files', async () => {
      const result = await tool.execute({
        task_prompt: 'Test task',
        context_files: 'src/file.ts',
      }, 'test-call-id');

      expect(result.success).toBe(false);
      expect(result.error).toContain('context_files must be an array');
    });

    it('should reject context_files containing non-strings', async () => {
      const result = await tool.execute({
        task_prompt: 'Test task',
        context_files: ['ok.ts', 42],
      }, 'test-call-id');

      expect(result.success).toBe(false);
      expect(result.error).toContain('context_files must contain only strings');
    });

    it('should reject non-array context_images', async () => {
      const result = await tool.execute({
        task_prompt: 'Test task',
        context_images: 'shot.png',
      }, 'test-call-id');

      expect(result.success).toBe(false);
      expect(result.error).toContain('context_images must be an array');
    });

    it('should reject context_images containing non-strings', async () => {
      const result = await tool.execute({
        task_prompt: 'Test task',
        context_images: ['shot.png', 7],
      }, 'test-call-id');

      expect(result.success).toBe(false);
      expect(result.error).toContain('context_images must contain only strings');
    });
  });

  describe('model selection', () => {
    const catalog = () => Response.json({ data: [{ id: 'main' }, { id: 'chosen', context_window: 8_000 }] });
    const acquired = () => vi.mocked(registry.get('agent_pool')!.acquire).mock.calls[0]!;

    beforeEach(() => {
      vi.stubGlobal('fetch', vi.fn(async () => catalog()));
      registry.registerInstance('config_manager', {
        getConfig: () => ({ ...DEFAULT_CONFIG, provider: 'openai-compat', endpoint: 'http://a', model: 'main', context_size: 32_000 }),
      } as any);
    });
    afterEach(() => vi.unstubAllGlobals());

    it('starts the agent on its own pinned client and names the model', async () => {
      const started = vi.fn();
      activityStream.subscribe(ActivityEventType.AGENT_START, event => started(event.data.model));
      const result = await tool.execute({ task_prompt: 'Review', model: 'chosen' }, 'call');
      expect(result).toMatchObject({ success: true, model: 'chosen', _agentModel: 'chosen' });
      expect(started).toHaveBeenCalledWith('chosen');
      const [config, , client] = acquired();
      expect(client!.modelName).toBe('chosen');
      expect(config).toMatchObject({
        _pinnedModel: true, _resourceOwnership: { modelClient: 'owned' }, config: { model: 'chosen', context_size: 8_000 },
      });
      await client!.close?.();
    });

    it('shares the primary client when no model is chosen', async () => {
      const result = await tool.execute({ task_prompt: 'Review' }, 'call');
      expect(result.model).toBe('main');
      const [config, , client] = acquired();
      expect(client).toBe(registry.get('model_client'));
      expect(config._pinnedModel).toBe(false);
      expect(config._resourceOwnership).toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
    });

    it.each([{ model: 'unknown' }, { model: ' ' }, { model: 7 }, { connection: 'default' }, { model: 'chosen', connection: 'nope' }])(
      'rejects %j without starting an agent', async args => {
        const result = await tool.execute({ task_prompt: 'Review', ...args }, 'call');
        expect(result.error_type).toBe('validation_error');
        expect(registry.get('agent_pool')!.acquire).not.toHaveBeenCalled();
      });

    it('closes the dedicated client when no agent can be acquired', async () => {
      const close = vi.spyOn(ConfigurableModelClient.prototype, 'close');
      vi.mocked(registry.get('agent_pool')!.acquire).mockRejectedValueOnce(new Error('pool closed'));
      const result = await tool.execute({ task_prompt: 'Review', model: 'chosen' }, 'call');
      expect(result.error).toContain('pool closed');
      expect(close).toHaveBeenCalledOnce();
      close.mockRestore();
    });
  });

  describe('empty-response recovery', () => {
    it('should fall back to a completion notice when the agent yields nothing', async () => {
      // Override the pool so the agent returns empty for both the task and the
      // explicit-summary retry, and has no extractable assistant messages.
      registry.registerInstance('agent_pool', {
        acquire: vi.fn().mockResolvedValue({
          agent: {
            interrupt: vi.fn(),
            sendMessage: vi.fn().mockResolvedValue(''),
            getMessages: vi.fn().mockReturnValue([]),
            getTokenManager: vi.fn().mockReturnValue({ getContextUsagePercentage: () => 0, getCurrentTokenCount: () => 0 }),
            getToolUseCount: vi.fn().mockReturnValue(0),
          },
          agentId: 'empty-agent-id',
          release: async () => {},
        }),
      });

      const result = await tool.execute({
        task_prompt: 'Task that produces no output',
      }, 'test-call-id');

      expect(result.success).toBe(true);
      await registry.get('background_agent_manager')!.listTasks()[0]!.promise;
      expect(registry.get('background_agent_manager')!.listTasks()[0]!.result).toContain('did not provide a summary');
    });
  });

  describe('display helpers', () => {
    it('formatSubtext returns the task prompt, or null when absent', () => {
      expect(tool.formatSubtext({ task_prompt: 'Do the thing' })).toBe('Do the thing');
      expect(tool.formatSubtext({})).toBeNull();
    });

    it('getSubtextParameters lists task_prompt and description', () => {
      expect(tool.getSubtextParameters()).toEqual(['task_prompt', 'description']);
    });

    it('getResultPreview shows duration and content for a successful result', () => {
      const preview = tool.getResultPreview({
        success: true,
        error: '',
        content: 'A short agent summary',
        duration_seconds: 2,
      } as any);

      expect(preview.some(l => l.startsWith('Duration:'))).toBe(true);
      expect(preview.some(l => l.includes('A short agent summary'))).toBe(true);
    });

    it('getResultPreview truncates long content with an ellipsis', () => {
      const long = 'x'.repeat(200);
      const preview = tool.getResultPreview({
        success: true,
        error: '',
        content: long,
      } as any, 3);

      const contentLine = preview.find(l => l.includes('x'));
      expect(contentLine).toBeDefined();
      expect(contentLine!.endsWith('...')).toBe(true);
      expect(contentLine!.length).toBeLessThan(long.length);
    });

    it('getResultPreview delegates to the base implementation for failures', () => {
      // A failed result should not surface a "Duration:" success line.
      const preview = tool.getResultPreview({
        success: false,
        error: 'something broke',
        content: '',
      } as any);

      expect(preview.some(l => l.startsWith('Duration:'))).toBe(false);
    });
  });
});
