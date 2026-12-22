import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { MemoryService } from '../../services/MemoryService.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import { ToolManager } from '../../tools/ToolManager.js';
import type { Config, Message } from '../../types/index.js';
import { Agent } from '../Agent.js';

const registry = ServiceRegistry.getInstance();
let dir: string;
let previousMemory: unknown;
let requests: Message[][];
let agent: Agent;

const git = (...args: string[]) => execFileSync('git', [
  '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args,
], { cwd: dir, stdio: 'ignore' });
const lastRequest = () => requests.at(-1)!.map(message => message.content).join('\n');
const count = (text: string) => lastRequest().split(text).length - 1;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ally-notices-'));
  git('init', '-q', '-b', 'main');
  git('commit', '--allow-empty', '-m', 'base');
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  previousMemory = registry.get('memory_service');
  const memory = new MemoryService({ memoryDir: join(dir, 'memory') });
  await memory.initialize();
  await memory.save({ name: 'deploy-target', description: 'ships to fly.io', type: 'project', body: 'UNIQUE_BODY' });
  registry.registerInstance('memory_service', memory);
  requests = [];
  const client = {
    send: vi.fn(async (messages: Message[]) => {
      requests.push(messages.map(message => ({ ...message })));
      return { role: 'assistant', content: 'done', usage: { promptTokens: 10, completionTokens: 1 } };
    }),
    close: vi.fn(), cancel: vi.fn(), setModelName: vi.fn(), providerId: 'p', modelName: 'm',
  } as any;
  agent = new Agent(client, new ToolManager([]), new ActivityStream(), {
    config: { ...DEFAULT_CONFIG, context_size: 32768, setup_completed: true } as Config,
  });
});
afterEach(async () => {
  await agent.cleanup();
  registry.registerInstance('memory_service', previousMemory as any);
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it('keeps a recalled memory in the conversation without repeating it', async () => {
  await agent.sendMessage('where do we deploy?');
  expect(count('UNIQUE_BODY')).toBe(1);
  await agent.sendMessage('and how often do we deploy?');
  expect(count('UNIQUE_BODY')).toBe(1);
});

it('tells the model once that someone else committed', async () => {
  await agent.sendMessage('hello');
  expect(lastRequest()).not.toContain('HEAD moved');
  git('commit', '--allow-empty', '-m', 'external work');
  await agent.sendMessage('continue');
  expect(count('HEAD moved')).toBe(1);
  expect(lastRequest()).toContain('external work');
  await agent.sendMessage('continue');
  expect(count('HEAD moved')).toBe(1);
});
