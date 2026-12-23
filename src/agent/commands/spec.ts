/** What a slash command is. Parsing, help, completion and execution all read this one description. */
import type { ConversationRoute } from '@services/ConversationRoute.js';
import type { ServiceMap, ServiceName } from '@services/ServiceMap.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { CommandResult } from './CommandResult.js';

export type HelpCategory =
  | 'Core'
  | 'Plugins'
  | 'Marketplace'
  | 'MCP'
  | 'Project'
  | 'Memory'
  | 'Todos'
  | 'Tasks'
  | 'Prompts';

/** Where a command can be typed: anywhere, in the main conversation only, or about whichever conversation is in front. */
export type CommandScope = 'application' | 'primary-conversation' | 'foreground-conversation';

/** What the values of an argument are, for the suggestions while it is typed. */
export type CompletionSource =
  | 'added-directory'
  | 'connection'
  | 'directory'
  | 'effort'
  | 'help-topic'
  | 'marketplace'
  | 'marketplace-plugin'
  | 'mcp-preset'
  | 'mcp-server'
  | 'memory'
  | 'model'
  | 'objective'
  | 'path'
  | 'plugin'
  | 'process'
  | 'prompt'
  | 'scheduled-task'
  | 'session'
  | 'setting'
  | 'setting-assignment'
  | 'skill';

export interface ArgSpec {
  name: string;
  optional?: boolean;
  /** Takes everything that is left as it was typed, spaces and quotes included. */
  rest?: boolean;
  /** Where its values come from, or all of them. */
  complete?: CompletionSource | readonly string[];
}

/** `true` for a flag without a value. */
export type FlagSpecs = Readonly<Record<string, ArgSpec | true>>;

/** The values by the name of their argument or flag. */
export type ParsedArgs = Readonly<Record<string, string | true | undefined>>;

export interface CommandContext {
  readonly registry: ServiceRegistry;
  /** The conversation the command was given in. */
  readonly route: ConversationRoute;
}

type Awaitable<T> = T | Promise<T>;

export interface ActionSpec {
  /** Omitted for what the bare command does. */
  name?: string;
  /** Omitted when the description of the command says it. */
  description?: string;
  args?: readonly ArgSpec[];
  flags?: FlagSpecs;
  run(args: ParsedArgs, context: CommandContext): Awaitable<CommandResult>;
}

export interface CommandSpec {
  /** Without the slash, in lower case. */
  name: string;
  description: string;
  category: HelpCategory;
  scope: CommandScope;
  actions: readonly ActionSpec[];
}

type ArgValues<Args extends readonly ArgSpec[]> = {
  readonly [Arg in Args[number] as Arg['name']]: Arg extends { optional: true } ? string | undefined : string;
};
type FlagValues<Flags extends FlagSpecs> = {
  readonly [Flag in keyof Flags]?: Flags[Flag] extends true ? true : string;
};

/** An action whose `run` gets the arguments it declares, by name and type. */
export const action = <
  const Args extends readonly ArgSpec[] = readonly [],
  const Flags extends FlagSpecs = Record<never, never>,
>(spec: ({ name: string; description: string } | { name?: undefined; description?: string }) & {
  args?: Args;
  flags?: Flags;
  run(args: ArgValues<Args> & FlagValues<Flags>, context: CommandContext): Awaitable<CommandResult>;
}): ActionSpec => spec as ActionSpec;

/** A service a command cannot do without, or an error in the words of the user. */
export function service<Name extends ServiceName>(
  { registry }: Pick<CommandContext, 'registry'>,
  name: Name,
  what: string,
): NonNullable<ServiceMap[Name]> {
  const found = registry.get(name);
  if (!found) throw new Error(`${what} is unavailable`);
  return found as NonNullable<ServiceMap[Name]>;
}
