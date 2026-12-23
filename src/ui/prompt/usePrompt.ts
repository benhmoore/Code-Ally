/** The drafts of the conversations, and where they go when they are sent. */
import { useMemo, useState } from 'react';
import { useApp } from 'ink';
import type { Agent } from '@agent/Agent.js';
import type { CommandHandler } from '@agent/CommandHandler.js';
import type { ActivityStream } from '@services/ActivityStream.js';
import type { CommandHistory } from '@services/CommandHistory.js';
import { childRoute, primaryRoute } from '@services/ConversationRoute.js';
import { runningWork, type RunningWork } from '@services/runningWork.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { ConversationArrival } from '@shared/index.js';
import type { ParsedPrompt } from '@utils/parsePrompt.js';
import type { Confirmation } from '../pages/page.js';
import type { Notify } from '../shell/notices.js';
import { Drafts, useIsEmpty } from './drafts.js';
import { createSubmitter, type CommandTerminal, type SubmitIntent } from './submit.js';

export interface PromptOptions extends Pick<CommandTerminal, 'open' | 'resume'> {
  /** The conversation in view, `main` or the id of a task. */
  conversationId: string;
  primaryAgent: Agent;
  /** Who is written to. It can be behind the view for a moment. */
  foregroundAgent: Agent;
  foregroundAgentId: string;
  activityStream: ActivityStream;
  commands: CommandHandler | null;
  history: CommandHistory | null;
  notify: Notify;
}

export interface Prompt {
  drafts: Drafts;
  /** Nothing is written to the conversation in view. */
  isEmpty: boolean;
  /** Send to the conversation in view. False when it could not be sent, so that it stays here. */
  submit: (intent: SubmitIntent, prompt: ParsedPrompt) => boolean;
  /** Tell the agent that asked what to do instead, whichever conversation is in view. */
  instruct: (instruction: string, agentId?: string) => void;
  /** Start a turn of the main conversation about work that has finished. */
  wake: (text: string, work: readonly ConversationArrival[]) => void;
}

const exitQuestion = ({ summary, subjects }: RunningWork, exit: () => void): Confirmation => ({
  question: `Exit and stop ${summary}?`,
  effect: 'What runs in the background ends together with Ally.',
  verb: 'Exit',
  details: { text: subjects.join('\n') },
  run: async () => {
    exit();
    return { to: 'close' };
  },
});

export function usePrompt({
  conversationId, primaryAgent, foregroundAgent, foregroundAgentId, activityStream, commands, history, open, resume, notify,
}: PromptOptions): Prompt {
  const [drafts] = useState(() => new Drafts());
  const isEmpty = useIsEmpty(drafts, conversationId);

  const { exit } = useApp();
  const registry = ServiceRegistry.getInstance();
  const submitter = useMemo(() => createSubmitter({
    registry, commands, history: history ?? undefined, notify,
    terminal: {
      open, insert: text => drafts.insert(text), resume,
      exit: () => {
        const work = runningWork(registry);
        if (work) open({ kind: 'confirm', confirmation: exitQuestion(work, exit) });
        else exit();
      },
    },
  }), [registry, commands, history, notify, drafts, open, resume, exit]);

  const agents = registry.get('background_agent_manager');
  const mainRoute = useMemo(() => primaryRoute(primaryAgent, activityStream), [primaryAgent, activityStream]);
  // Captured per submission, so navigation cannot redirect one that is under way.
  const route = useMemo(() => foregroundAgentId === 'main' ? mainRoute : childRoute(foregroundAgent, foregroundAgentId, agents),
    [mainRoute, foregroundAgent, foregroundAgentId, agents]);

  return {
    drafts,
    isEmpty,
    submit: (intent, prompt) => submitter.submit(intent, prompt, route) !== undefined,
    instruct: (instruction, agentId) => {
      const task = agents?.listTasks().find(({ subAgent }) => subAgent.getInstanceId() === agentId);
      if (task) void submitter.instruct(instruction, childRoute(task.subAgent, task.id, agents));
      else if (!agentId || agentId === primaryAgent.getInstanceId()) void submitter.instruct(instruction, mainRoute);
      else notify('Instruction not sent: the agent that asked has finished', { failed: true });
    },
    wake: (text, work) => void submitter.wake(text, work, mainRoute),
  };
}
