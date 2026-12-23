/** What a surface needs from the application, and what several surfaces share. */
import type { Agent } from '@agent/Agent.js';
import type { CommandRegistryClass } from '@agent/commands/CommandRegistry.js';
import { nextFrom, type CommandResult } from '@agent/commands/CommandResult.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { ActivityEventType, Message } from '@shared/index.js';
import type { AppActions } from '../contexts/AppContext.js';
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
  execute(args: string[], messages: Message[], registry: ServiceRegistry): Promise<CommandResult>;
}

/** Change something the way the command does: the same checks, the same effects and the same words. */
export const runCommand = async (
  command: Runnable,
  registry: ServiceRegistry,
  args: string[],
  to: 'stay' | 'back' | 'root' = 'stay',
): Promise<Next> => nextFrom(await command.execute(args, [], registry), to);

/** Someone agreed to what they read. Do nothing when it is no longer that. */
export function unchanged(expected: unknown, actual: unknown): void {
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    throw new Error('This changed in the meantime. Go back and look again.');
  }
}

/** One question with a typed answer. */
export const question = (
  title: string,
  field: TextField,
  label: string,
  next: (value: string, signal: AbortSignal) => Next | Promise<Next>,
): PageSource => page(title, () => ({ kind: 'form', title, field, submit: { label, run: async (value, signal) => next(value, signal) } }));

/** Read the page again when one of these happens. */
export const onActivity = (registry: ServiceRegistry, ...types: ActivityEventType[]) => (changed: () => void): (() => void) => {
  const stream = registry.get('activity_stream');
  const unsubscribes = types.map(type => stream?.subscribe(type, changed));
  return () => unsubscribes.forEach(unsubscribe => unsubscribe?.());
};
