/** Help, completion and the parser read one description, so what one of them says the others have to accept. */
import { describe, expect, it } from 'vitest';
import { CompletionProvider } from '@services/CompletionProvider.js';
import { createCommandRegistry } from '../builtInCommands.js';
import { parseArgs, usageOf } from '../parseArgs.js';
import type { ActionSpec, ArgSpec, CommandSpec } from '../spec.js';
import { movedTo } from '../renamed.js';
import { commandSession } from './helpers/commandSession.js';

const { commands, registry } = commandSession();
const provider = new CompletionProvider(registry);
const complete = async (input: string) => (await provider.getCompletions(input, input.length, false)).map(({ value }) => value);

const sample = ({ name, complete: values }: ArgSpec): string => typeof values === 'object' ? values[0]! : `some-${name}`;
/** An action as someone would type it, with everything it takes. */
const typed = ({ args = [], flags = {} }: ActionSpec, name?: string): string => [
  name,
  ...Object.entries(flags).map(([flag, spec]) => spec === true ? `--${flag}` : `--${flag} ${sample(spec)}`),
  ...args.map(sample),
].filter(Boolean).join(' ');

describe.each(commands.list().map(command => [command.name, command] as const))('/%s', (name, command) => {
  it('is found by completion and explained by help', async () => {
    expect(await complete(`/${name}`)).toContain(name);
    const [section] = commands.searchHelp(name);
    expect(section).toEqual({
      name: command.category,
      entries: command.actions.map(action => ({ usage: usageOf(command, action), description: action.description ?? command.description })),
    });
  });

  it('has every action parsed as help and completion write it', async () => {
    const offered = await complete(`/${name} `);
    for (const action of command.actions) {
      expect(parseArgs(command, typed(action, action.name))).toMatchObject({ action });
      if (action.name) {
        expect(offered).toContain(action.name);
        expect(parseArgs(command, action.name.toUpperCase())).toMatchObject(
          action.args?.some(({ optional }) => !optional) ? { usage: usageOf(command, action) } : { action },
        );
      }
      const flags = Object.keys(action.flags ?? {}).map(flag => `--${flag}`);
      if (flags.length) expect(await complete(`/${name} ${action.name ? `${action.name} ` : ''}--`)).toEqual(flags);
    }
  });

  it('is described in the house style', () => {
    const texts = [command.description, ...command.actions.flatMap(({ description }) => description ?? [])];
    for (const text of texts) expect(text).toMatch(/^[A-Z].*[^.]$/);
    // An argument that takes the rest cannot have anything after it.
    for (const { args = [] } of command.actions) expect(args.findIndex(({ rest }) => rest)).toBeOneOf([-1, args.length - 1]);
    const names = command.actions.map(action => action.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

it('sends every former name to one that is there', () => {
  const registry = createCommandRegistry();
  const former = ['add-dir', 'defocus', 'init', 'list-dirs', 'remove-dir', 'task', 'marketplace uninstall', 'mcp status', 'memory delete',
    'memory forget', 'model ally', 'model main', 'model service', 'project clear', 'prompt delete', 'schedule delete', 'schedule delete-all', 'schedule remove-all'];
  for (const name of former) {
    const [command = '', action = ''] = name.split(' ');
    const [, newName = '', newAction] = /renamed to \/(\S+)(?: (\S+))?$/.exec(movedTo(command, action, !!registry.get(command)) ?? '') ?? [];
    const target: CommandSpec | undefined = registry.get(newName);
    expect(target, name).toBeDefined();
    if (newAction) expect(target?.actions.map(action => action.name), name).toContain(newAction);
  }
});
