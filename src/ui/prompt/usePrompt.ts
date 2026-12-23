/** What is written in the prompt of each conversation, and where it goes. */
import { useCallback, useMemo, useState } from 'react';
import { useApp } from 'ink';
import type { Agent } from '@agent/Agent.js';
import type { CommandHandler } from '@agent/CommandHandler.js';
import type { ActivityStream } from '@services/ActivityStream.js';
import type { CommandHistory } from '@services/CommandHistory.js';
import { childRoute, primaryRoute } from '@services/ConversationRoute.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { ParsedPrompt } from '@utils/parsePrompt.js';
import type { Notify } from '../shell/notices.js';
import { edit, EMPTY_EDITOR, type EditorState } from './editor.js';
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
  draft: EditorState;
  isEmpty: boolean;
  /** The text was put here, by a saved prompt or a rewind, and is not edited yet. */
  isInserted: boolean;
  write: (next: EditorState) => void;
  /** Undo brings the text back. */
  clear: () => void;
  /** Replace what is written to the main conversation. */
  insert: (text: string) => void;
  /** Add text to what is written to a conversation. */
  append: (conversationId: string, text: string) => void;
  /** Send to the conversation in view. False when it could not be sent, so that it stays here. */
  submit: (intent: SubmitIntent, prompt: ParsedPrompt) => boolean;
  /** Tell the agent that asked what to do instead, whichever conversation is in view. */
  instruct: (instruction: string, agentId?: string) => void;
  /** Start a turn of the main conversation about work that has finished. */
  wake: (text: string) => void;
}

export function usePrompt({
  conversationId, primaryAgent, foregroundAgent, foregroundAgentId, activityStream, commands, history, open, resume, notify,
}: PromptOptions): Prompt {
  // Each conversation has a draft of its own, with its own undo.
  const [drafts, setDrafts] = useState<Record<string, EditorState>>({});
  const [insertedText, setInsertedText] = useState<string>();
  const draft = drafts[conversationId] ?? EMPTY_EDITOR;
  const change = useCallback((id: string, next: (current: EditorState) => EditorState) =>
    setDrafts(current => ({ ...current, [id]: next(current[id] ?? EMPTY_EDITOR) })), []);
  const insert = useCallback((text: string) => {
    change('main', current => edit(current, { type: 'replace', text }));
    setInsertedText(text);
  }, [change]);

  const { exit } = useApp();
  const registry = ServiceRegistry.getInstance();
  const submitter = useMemo(() => createSubmitter({
    registry, commands, history: history ?? undefined, notify,
    terminal: { open, insert, resume, exit: () => exit() },
  }), [registry, commands, history, notify, open, insert, resume, exit]);

  const agents = registry.get('background_agent_manager');
  const mainRoute = useMemo(() => primaryRoute(primaryAgent, activityStream), [primaryAgent, activityStream]);
  // Captured per submission, so navigation cannot redirect one that is under way.
  const route = useMemo(() => foregroundAgentId === 'main' ? mainRoute : childRoute(foregroundAgent, foregroundAgentId, agents),
    [mainRoute, foregroundAgent, foregroundAgentId, agents]);

  return {
    draft,
    isEmpty: draft.text === '',
    isInserted: draft.text !== '' && draft.text === insertedText,
    write: next => change(conversationId, () => next),
    clear: () => change(conversationId, current => edit(current, { type: 'replace', text: '' })),
    insert,
    append: (id, text) =>
      change(id, current => edit(current, { type: 'replace', text: [current.text, text].filter(Boolean).join('\n') })),
    submit: (intent, prompt) => submitter.submit(intent, prompt, route) !== undefined,
    instruct: (instruction, agentId) => {
      const task = agents?.listTasks().find(({ subAgent }) => subAgent.getInstanceId() === agentId);
      if (task) void submitter.instruct(instruction, childRoute(task.subAgent, task.id, agents));
      else if (!agentId || agentId === primaryAgent.getInstanceId()) void submitter.instruct(instruction, mainRoute);
      else notify('Instruction not sent: the agent that asked has finished', { failed: true });
    },
    wake: text => void submitter.wake(text, mainRoute),
  };
}
