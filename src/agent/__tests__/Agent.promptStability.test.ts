import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Agent } from '../Agent.js';
import { ToolManager } from '@tools/ToolManager.js';
import { MemoryTool } from '@tools/MemoryTool.js';
import type { BaseTool } from '@tools/BaseTool.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import type { Config } from '@shared/index.js';
import type { Message } from '../../types/index.js';

const live = vi.hoisted(() => ({ branch: 'main' as string | null, instructionFile: '' }));
vi.mock('../../utils/gitUtils.js', () => ({ getGitBranch: () => live.branch }));
vi.mock('../../config/paths.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../config/paths.js')>()),
  resolveProjectInstructionFiles: () => (live.instructionFile && fs.existsSync(live.instructionFile) ? [live.instructionFile] : []),
}));

const memory = { text: 'index v1' };
const dirs: string[] = [];
let tmp: string;

function setup(opts: { stablePromptPrefix?: boolean; setting?: Config['prompt_stability']; delegated?: boolean; tools?: BaseTool[] } = {}) {
  const requests: Message[][] = [];
  const client = {
    send: vi.fn(async (messages: Message[]) => {
      requests.push(messages.map(m => ({ ...m })));
      return { role: 'assistant', content: 'done', usage: { promptTokens: 10, completionTokens: 1 } };
    }),
    close: vi.fn(), cancel: vi.fn(), setModelName: vi.fn(),
    providerId: 'prov', modelName: 'm1',
    capabilities: { stablePromptPrefix: opts.stablePromptPrefix },
  } as any;
  const config = { ...DEFAULT_CONFIG, context_size: 32768, prompt_stability: opts.setting ?? 'auto', setup_completed: true } as Config;
  const agent = new Agent(client, new ToolManager(opts.tools ?? []), new ActivityStream(), opts.delegated
    ? { config, isDelegatedAgent: true, baseAgentPrompt: 'Explore.', taskPrompt: 'Find it.' }
    : { config });
  const ask = async () => {
    await agent.sendMessage('go');
    const last = requests.at(-1)!;
    return {
      system: last[0]!.content,
      updates: last.filter(m => m.metadata?.promptContextUpdate).map(m => m.content),
    };
  };
  return { agent, client, config, ask };
}

describe('Agent system prompt stability', () => {
  const registry = ServiceRegistry.getInstance();
  let previousMemory: unknown; let previousDirs: unknown;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ally-prompt-'));
    live.branch = 'main';
    live.instructionFile = path.join(tmp, 'ALLY.md');
    fs.writeFileSync(live.instructionFile, 'rule one');
    memory.text = 'index v1';
    previousMemory = registry.get('memory_service');
    previousDirs = registry.get('additional_dirs_manager');
    registry.registerInstance('memory_service', { getPromptContext: async () => ({ text: memory.text }) } as any);
    registry.registerInstance('additional_dirs_manager', { getDisplayPaths: () => dirs } as any);
    dirs.length = 0;
  });
  afterEach(() => {
    registry.registerInstance('memory_service', previousMemory as any);
    registry.registerInstance('additional_dirs_manager', previousDirs as any);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('holds msg[0] across every live-source change and announces each distinct change once', async () => {
    const { config, ask } = setup({ stablePromptPrefix: true });
    const first = await ask();
    expect(first.system).toContain('rule one');
    expect(first.system).toContain('branch: main');
    expect(first.updates).toEqual([]);

    const unchanged = await ask();
    expect(unchanged.system).toBe(first.system);
    expect(unchanged.updates).toEqual([]);

    fs.writeFileSync(live.instructionFile, 'rule two');
    const edited = await ask();
    expect(edited.system).toBe(first.system);
    expect(edited.updates).toHaveLength(1);
    expect(edited.updates[0]).toContain('[project instructions]');
    expect(edited.updates[0]).toContain('rule two');
    expect(edited.updates[0]).not.toContain('[git]');

    live.branch = 'feature/x';
    dirs.push('/extra');
    config.reasoning_effort = 'high';
    const many = await ask();
    expect(many.system).toBe(first.system);
    expect(many.updates).toHaveLength(2); // history keeps the earlier reminder, plus one new
    const latest = many.updates[1];
    for (const name of ['git', 'additional directories', 'reasoning effort']) expect(latest).toContain(`[${name}]`);
    expect(latest).toContain('feature/x');
    expect(latest).toContain('/extra');
    expect(latest).not.toContain('[project instructions]');

    expect((await ask()).updates).toHaveLength(2);

    live.branch = null;
    const removed = await ask();
    expect(removed.updates).toHaveLength(3);
    expect(removed.updates[2]).toContain('[git] removed');

    live.branch = 'main';
    const reverted = await ask();
    expect(reverted.system).toBe(first.system);
    expect(reverted.updates).toHaveLength(4);
    expect(reverted.updates[3]).toContain('branch: main');
  });

  it('re-latches on a checkpoint change and a model switch, resetting announced state', async () => {
    const { agent, client, ask } = setup({ stablePromptPrefix: true });
    await ask();
    live.branch = 'feature/x';
    expect((await ask()).updates).toHaveLength(1);

    client.modelName = 'm2';
    const switched = await ask();
    expect(switched.system).toContain('branch: feature/x');
    expect(switched.updates).toHaveLength(1); // the earlier reminder only; nothing new

    live.branch = 'other';
    await ask();
    vi.spyOn(agent.getConversationManager(), 'getCheckpointId').mockReturnValue('ckpt-2');
    const compacted = await ask();
    expect(compacted.system).toContain('branch: other');
    expect(compacted.updates).toHaveLength(2);
  });

  it('creates a fresh latched prompt when msg[0] is missing after a resume', async () => {
    const { agent, ask } = setup({ stablePromptPrefix: true });
    await ask();
    live.branch = 'feature/x';
    const conversation = agent.getConversationManager();
    conversation.replaceActiveMessages(conversation.getMessages().slice(1));
    const resumed = await ask();
    expect(resumed.system).toContain('branch: feature/x');
    expect(resumed.updates).toEqual([]);
  });

  it('adaptive mode regenerates msg[0] every request and never adds update reminders', async () => {
    const { ask } = setup({ stablePromptPrefix: false });
    await ask();
    live.branch = 'feature/x';
    fs.writeFileSync(live.instructionFile, 'rule two');
    const next = await ask();
    expect(next.system).toContain('branch: feature/x');
    expect(next.system).toContain('rule two');
    expect(next.updates).toEqual([]);
  });

  it.each([true, false])('keeps the memory index until the window is re-prefilled anyway (stable prefix: %s)', async stablePromptPrefix => {
    const { agent, ask } = setup({ stablePromptPrefix, tools: [new MemoryTool(new ActivityStream())] });
    const first = await ask();
    expect(first.system).toContain('index v1');

    // The agent sees its own save in the conversation, so nothing needs announcing.
    memory.text = 'index v2';
    const saved = await ask();
    expect(saved.system).toBe(first.system);
    expect(saved.updates).toEqual([]);

    agent.clearConversationHistory();
    expect((await ask()).system).toContain('index v2');
  });

  it.each([
    ['a delegated agent', { delegated: true, tools: true }],
    ['a run without the memory tool', { tools: false }],
  ])('never mentions memory to %s', async (_, { tools, ...options }) => {
    const { client, ask } = setup({ ...options, tools: tools ? [new MemoryTool(new ActivityStream())] : [] });
    expect((await ask()).system).not.toContain('- Memory: ');
    expect(JSON.stringify(client.send.mock.calls[0][1].functions)).not.toContain('"memory"');
  });

  it('says when to save while nothing is saved yet', async () => {
    registry.registerInstance('memory_service', { getPromptContext: async () => null } as any);
    const { client, ask } = setup({ tools: [new MemoryTool(new ActivityStream())] });
    expect((await ask()).system).toContain('- Memory: ');
    expect(JSON.stringify(client.send.mock.calls[0][1].functions)).toContain('"memory"');
  });

  it('auto follows stablePromptPrefix and an explicit setting overrides it', async () => {
    for (const [capability, setting, latched] of [
      [true, 'auto', true], [false, 'auto', false], [false, 'stable', true], [true, 'adaptive', false],
    ] as const) {
      const { ask } = setup({ stablePromptPrefix: capability, setting });
      const first = await ask();
      live.branch = `b-${capability}-${setting}`;
      expect((await ask()).system === first.system).toBe(latched);
      live.branch = 'main';
    }
  });

  it('delegated agents latch their own prompt, without project instructions', async () => {
    const { ask } = setup({ stablePromptPrefix: true, delegated: true });
    const first = await ask();
    expect(first.system).toContain('**Current Task:**');
    expect(first.system).not.toContain('rule one');
    live.branch = 'feature/x';
    const next = await ask();
    expect(next.system).toBe(first.system);
    expect(next.updates).toHaveLength(1);
    expect(next.updates[0]).toContain('feature/x');
    expect(next.updates[0]).not.toContain('[project instructions]');
  });
});
