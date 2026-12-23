/** What a surface needs from the application, and what several surfaces share. */
import type { Agent } from '@agent/Agent.js';
import { confirmationOf, nextFrom, type Destination } from '../pages/commandResult.js';
import { actionNamed } from '@agent/commands/parseArgs.js';
import type { CommandSpec, ParsedArgs } from '@agent/commands/spec.js';
import { primaryRoute } from '@services/ConversationRoute.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { ActivityEventType } from '@shared/index.js';
import type { AppActions } from '../contexts/AppContext.js';
import { confirm } from '../pages/confirmation.js';
import { textOf } from '../pages/formState.js';
import { page, type FormPage, type Next, type PageSource, type TextField, type Verb } from '../pages/page.js';

export interface SurfaceContext {
  registry: ServiceRegistry;
  /** The main conversation. */
  agent: Agent;
  actions: AppActions;
  /** An agent's conversation is in front. */
  child: boolean;
  /** Put text in the prompt, ready to edit or send. */
  insert(text: string): void;
  /** Continue a saved session. Rejects with the reason when that fails. */
  resume(sessionId: string): Promise<void>;
}

/** Change something the way an action of a command does: the same checks, questions, effects and words. */
export async function runCommand(
  registry: ServiceRegistry,
  command: CommandSpec,
  name: string,
  args: ParsedArgs = {},
  to: Destination = 'stay',
): Promise<Next> {
  const action = actionNamed(command, name);
  if (!action) throw new Error(`/${command.name} has no action "${name}"`);
  const route = primaryRoute(registry.getRequired('agent'), registry.getRequired('activity_stream'));
  const run = async () => action.run(args, { registry, route });
  const result = await run();
  return result.kind === 'confirm' ? { to: 'page', page: confirm(confirmationOf(result, run, to)) } : nextFrom(result, to);
}

/** One question with a typed answer. The title says what to enter, unless a label does. */
export const question = (
  heading: string | Pick<FormPage, 'title' | 'meta'>,
  field: Omit<TextField, 'kind' | 'id' | 'label'> & Partial<Pick<TextField, 'label'>>,
  submit: Verb<string>,
): PageSource => {
  const head = typeof heading === 'string' ? { title: heading } : heading;
  return page(head.title, () => ({
    kind: 'form', ...head, layout: 'stack',
    fields: [{ kind: 'text', id: 'value', label: head.title, ...field }],
    submit: { ...submit, run: (values, signal) => submit.run(textOf(values, 'value'), signal) },
  }));
};

/** Read the page again when one of these happens. */
export const onActivity = (registry: ServiceRegistry, ...types: ActivityEventType[]) => (changed: () => void): (() => void) => {
  const stream = registry.get('activity_stream');
  const unsubscribes = types.map(type => stream?.subscribe(type, changed));
  return () => unsubscribes.forEach(unsubscribe => unsubscribe?.());
};
