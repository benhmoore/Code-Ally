/** What a surface needs from the application, and what several surfaces share. */
import type { Agent } from '@agent/Agent.js';
import type { CommandRegistryClass } from '@agent/commands/CommandRegistry.js';
import { confirmationOf, nextFrom, type CommandResult } from '@agent/commands/CommandResult.js';
import type { Interaction } from '@agent/commands/types.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { ActivityEventType, Message } from '@shared/index.js';
import type { AppActions } from '../contexts/AppContext.js';
import { confirm } from '../pages/confirmation.js';
import { textOf } from '../pages/formState.js';
import { page, type Next, type PageSource, type TextField } from '../pages/page.js';

export interface SurfaceContext {
  registry: ServiceRegistry;
  /** The main conversation. */
  agent: Agent;
  actions: AppActions;
  /** The commands of this session, plugins included. */
  commands?: CommandRegistryClass;
  /** An agent's conversation is in front. */
  child: boolean;
  /** Put text in the prompt, ready to edit or send. */
  insert(text: string): void;
  /** Continue a saved session. Rejects with the reason when that fails. */
  resume(sessionId: string): Promise<void>;
}

interface Runnable {
  execute(args: string[], messages: Message[], registry: ServiceRegistry, context: Interaction): Promise<CommandResult>;
}

/** Change something the way the command does: the same checks, questions, effects and words. */
export async function runCommand(
  command: Runnable,
  registry: ServiceRegistry,
  args: string[],
  to: 'stay' | 'back' | 'root' = 'stay',
): Promise<Next> {
  const run = () => command.execute(args, [], registry, { interactive: true });
  const result = await run();
  return result.kind === 'confirm' ? { to: 'page', page: confirm(confirmationOf(result, run, to)) } : nextFrom(result, to);
}

/** One question with a typed answer. */
export const question = (
  title: string,
  field: Omit<TextField, 'kind' | 'id' | 'label'>,
  label: string,
  next: (value: string, signal: AbortSignal) => Next | Promise<Next>,
): PageSource => page(title, () => ({
  kind: 'form', title, layout: 'stack',
  fields: [{ kind: 'text', id: 'value', label: title, ...field }],
  submit: { label, run: async (values, signal) => next(textOf(values, 'value'), signal) },
}));

/** Read the page again when one of these happens. */
export const onActivity = (registry: ServiceRegistry, ...types: ActivityEventType[]) => (changed: () => void): (() => void) => {
  const stream = registry.get('activity_stream');
  const unsubscribes = types.map(type => stream?.subscribe(type, changed));
  return () => unsubscribes.forEach(unsubscribe => unsubscribe?.());
};
