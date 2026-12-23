/** Reading what the user named outside the project is allowed in the conversation in which they named it. */
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import type { ModelClient } from '../../llm/ModelClient.js';
import { grantUserReferencedPaths, isUserReferencedPath, resetUserReferencedPaths } from '../../security/UserReferencedPaths.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { ToolManager } from '../../tools/ToolManager.js';
import type { Message } from '../../types/index.js';
import { Agent } from '../Agent.js';

describe('read access to paths named in a message', () => {
  let directory: string;
  let files: Record<'first' | 'second' | 'tool', string>;
  const agents: Agent[] = [];
  const setup = (agentDepth = 0): Agent => {
    const model = { modelName: 'fixture', endpoint: 'http://fixture.invalid', close: async () => {} } as Partial<ModelClient> as ModelClient;
    const agent = new Agent(model, new ToolManager([]), new ActivityStream(), { agentDepth, config: { ...DEFAULT_CONFIG, model: 'fixture' } });
    agents.push(agent);
    return agent;
  };
  const say = async (agent: Agent, id: string, content: string, metadata?: Message['metadata']) => {
    await agent.recordTogether([{ id, role: 'user', content, metadata, timestamp: 1 }, { role: 'assistant', content: `Read ${files.tool}`, timestamp: 2 }]);
    grantUserReferencedPaths(metadata?.submittedContent ?? content);
  };
  const readable = () => Object.entries(files).filter(([, file]) => isUserReferencedPath(file)).map(([name]) => name);

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'ally-named-')));
    files = { first: join(directory, 'first.txt'), second: join(directory, 'second.txt'), tool: join(directory, 'tool.txt') };
    await Promise.all(Object.values(files).map(file => writeFile(file, 'text')));
  });
  afterEach(async () => {
    resetUserReferencedPaths();
    await Promise.all(agents.splice(0).map(agent => agent.cleanup()));
    await rm(directory, { recursive: true, force: true });
  });

  it('ends when the conversation is cleared', async () => {
    const agent = setup();
    await say(agent, 'one', `Look at ${files.first}`);
    expect(readable()).toEqual(['first']);
    await agent.clearConversation();
    expect(readable()).toEqual([]);
  });

  it('goes back with a rewind', async () => {
    const agent = setup();
    await say(agent, 'one', `Look at ${files.first}`);
    await say(agent, 'two', `Now at ${files.second}`);
    expect(readable()).toEqual(['first', 'second']);
    await agent.rewindToMessage(1);
    expect(readable()).toEqual(['first']);
  });

  it('is that of the messages in a resumed conversation, and only of what the user wrote', async () => {
    const saved = setup();
    await say(saved, 'one', `Context from a hook: ${files.tool}\nLook at ${files.first}`, { submittedContent: `Look at ${files.first}` });
    await saved.recordTogether([{ role: 'user', content: `Report about ${files.tool}`, metadata: { source: 'agent' }, timestamp: 3 }]);
    const agent = setup();
    await say(agent, 'other', `Look at ${files.second}`);
    agent.getSession().resume({ messages: [...saved.getContextMessages()], transcript: [...saved.getTranscript()] });
    expect(readable()).toEqual(['first']);
  });

  it('does not change when an agent starts over', async () => {
    await say(setup(), 'one', `Look at ${files.first}`);
    setup(1).clearConversationHistory();
    expect(readable()).toEqual(['first']);
  });
});
