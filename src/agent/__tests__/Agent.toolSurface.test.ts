import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../Agent.js';
import { ToolManager } from '@tools/ToolManager.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import { ReadTool } from '../../tools/ReadTool.js';
import { WaitTool } from '../../tools/WaitTool.js';
import { BashOutputTool } from '../../tools/BashOutputTool.js';
import { KillShellTool } from '../../tools/KillShellTool.js';
import { ToolSearchTool } from '../../tools/ToolSearchTool.js';
import { WebFetchTool } from '../../tools/WebFetchTool.js';
import { MCPTool } from '../../mcp/MCPTool.js';
import type { Config } from '@shared/index.js';

function makeAgent(opts: { stablePromptPrefix?: boolean; setting?: Config['prompt_stability']; model?: string; extension?: boolean }) {
  const stream = new ActivityStream();
  const client = {
    send: vi.fn(), close: vi.fn(), cancel: vi.fn(), setModelName: vi.fn(),
    providerId: 'prov', modelName: opts.model ?? 'm1',
    capabilities: { stablePromptPrefix: opts.stablePromptPrefix },
  } as any;
  const tools = new ToolManager([
    new ReadTool(stream), new WaitTool(stream), new BashOutputTool(stream), new KillShellTool(stream),
    new ToolSearchTool(stream), new WebFetchTool(stream),
    ...(opts.extension ? [new MCPTool('wiki', { name: 'search', description: 'Search', inputSchema: {} }, [], {} as never, stream)] : []),
  ]);
  const agent = new Agent(client, tools, stream, {
    config: { model: 'm1', endpoint: 'http://x', context_size: 8192, max_tokens: 1024,
      prompt_stability: opts.setting, setup_completed: true } as Config,
    isDelegatedAgent: false,
  });
  const surface = () => {
    const s = agent as any;
    const exposure = s.stabilizeToolSurface(s.selectRequestTools());
    return exposure.exposed.map((d: any) => d.function.name) as string[];
  };
  return { agent, client, surface };
}

describe('Agent tool surface mode', () => {
  it('adaptive (local default) keeps hiding state-dependent tools', () => {
    const { surface } = makeAgent({ stablePromptPrefix: false });
    const names = surface();
    expect(names).not.toContain('wait');
    expect(names).not.toContain('bash-output');
  });

  it('auto follows the stablePromptPrefix capability; explicit setting overrides', () => {
    expect(makeAgent({ stablePromptPrefix: true }).surface()).toContain('wait');
    expect(makeAgent({ stablePromptPrefix: true, setting: 'adaptive' }).surface()).not.toContain('wait');
    expect(makeAgent({ stablePromptPrefix: false, setting: 'stable' }).surface()).toContain('wait');
  });

  it('defers the tools of MCP servers only in automatic mode', () => {
    const options = { stablePromptPrefix: true, extension: true };
    expect(makeAgent(options).surface()).not.toContain('mcp-wiki-search');
    expect(makeAgent(options).surface()).toContain('tool-search');
    expect(makeAgent({ ...options, setting: 'stable' }).surface()).toContain('mcp-wiki-search');
  });

  it('stable surface is identical across background-task state flips and resets on model switch', () => {
    const { client, surface } = makeAgent({ stablePromptPrefix: true });
    const first = surface();
    expect(first).toEqual([...first].sort());
    const registry = ServiceRegistry.getInstance();
    const previous = registry.get('background_task_registry');
    registry.registerInstance('background_task_registry', { list: () => [{ kind: 'shell', status: 'running' }] } as any);
    try {
      expect(surface()).toEqual(first);
    } finally { registry.registerInstance('background_task_registry', previous as any); }
    expect(surface()).toEqual(first);
    client.modelName = 'm2';
    expect(surface()).toEqual(first); // same universe after reset
  });

  it('epoch follows the checkpoint generation', () => {
    const { agent, surface } = makeAgent({ stablePromptPrefix: true });
    const requested = ['web-fetch'];
    const registry = ServiceRegistry.getInstance();
    const activation = { get: () => [], getRequested: () => requested, setAvailable: () => {} };
    const previous = registry.get('tool_activation_registry');
    registry.registerInstance('tool_activation_registry', activation as any);
    try {
      // Large-context providers get every eligible tool from the first request:
      // nothing has to be loaded later, so nothing changes the cached prefix.
      requested.length = 0;
      const first = surface();
      expect(first).toContain('web-fetch');
      expect(first).not.toContain('tool-search');
      expect(surface()).toEqual(first);
      vi.spyOn(agent.getConversationManager(), 'getCheckpointId').mockReturnValue('ckpt-2');
      expect(surface()).toEqual(first);
    } finally { registry.registerInstance('tool_activation_registry', previous as any); }
  });
});
