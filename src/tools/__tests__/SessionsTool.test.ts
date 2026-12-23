import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentConfig } from '@agent/Agent.js';
import * as paths from '@config/paths.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { SessionsTool } from '../SessionsTool.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ally-sessions-tool-'));
  vi.spyOn(paths, 'getProjectSessionsDir').mockReturnValue(dir);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it('asks an agent that can read the earlier sessions and nothing else', async () => {
  await mkdir(join(dir, 'now', 'transcript-segments'), { recursive: true });
  for (const file of ['old.json', 'now.json']) await writeFile(join(dir, file), '{}');
  let current = 'now';
  const configs: AgentConfig[] = [];
  const agent = { sendMessage: async () => 'We chose the blue one, as the session of Monday says.', getMessages: () => [] };
  const services: Record<string, unknown> = {
    session_manager: { getCurrentSession: () => current }, config_manager: { getConfig: () => ({}) },
    model_client: {}, tool_manager: {}, permission_manager: {},
    agent_pool: { acquire: async (config: AgentConfig) => { configs.push(config); return { agent, agentId: 'a', release: vi.fn() }; } },
  };
  vi.spyOn(ServiceRegistry.getInstance(), 'get').mockImplementation(name => (services[name] ?? null) as never);

  const tool = new SessionsTool(new ActivityStream());
  expect(await tool.execute({ task: 'What did we choose?' }, 'call')).toMatchObject({ success: true, content: expect.stringContaining('the blue one') });
  current = 'old';
  await tool.execute({ task: 'And now?' }, 'call-2');

  const [first, second] = configs;
  const covered = (config: AgentConfig) => Promise.all(['old.json', 'now.json', 'now/transcript-segments', '../config.json']
    .map(file => config.readScope!.covers(join(dir, file))));
  expect(await covered(first!)).toEqual([true, false, false, false]);
  expect(await covered(second!)).toEqual([false, true, true, false]);
  expect(first!.baseAgentPrompt).toContain(dir);
  // Otherwise the pool would hand out the first agent again, which cannot read what the second may.
  expect(first!._poolKey).not.toBe(second!._poolKey);
});
