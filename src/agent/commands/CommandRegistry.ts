/** The slash commands, for running, completing and explaining them. */
import { usageOf } from './parseArgs.js';
import type { CommandSpec, HelpCategory } from './spec.js';

export interface HelpEntry {
  usage: string;
  description: string;
}

export interface HelpSection {
  name: HelpCategory | 'Input modes';
  entries: HelpEntry[];
}

const INPUT_MODES: HelpSection = {
  name: 'Input modes',
  entries: [
    { usage: '!', description: 'Run a shell command' },
    { usage: '#', description: 'Save a memory to ALLY.md' },
    { usage: '@', description: 'Mention a file or directory' },
  ],
};

export class CommandRegistry {
  private readonly commands: ReadonlyMap<string, CommandSpec>;

  constructor(commands: readonly CommandSpec[]) {
    this.commands = new Map(commands.map(command => [command.name, command]));
  }

  get(name: string): CommandSpec | undefined {
    return this.commands.get(name.toLowerCase());
  }

  /** By name. In the conversation of an agent, only what applies there. */
  list(child = false): CommandSpec[] {
    return [...this.commands.values()]
      .filter(({ scope }) => !child || scope !== 'primary-conversation')
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  helpSections(child = false): HelpSection[] {
    const sections = new Map<HelpCategory, HelpEntry[]>();
    for (const command of this.list(child)) {
      const entries = command.actions.map(action => ({
        usage: usageOf(command, action), description: action.description ?? command.description,
      }));
      sections.set(command.category, [...sections.get(command.category) ?? [], ...entries]);
    }
    return [
      INPUT_MODES,
      ...[...sections].map(([name, entries]) => ({ name, entries })).sort((a, b) => a.name.localeCompare(b.name)),
    ];
  }

  /** Help about one command, or everything that mentions some words. */
  searchHelp(query: string, child = false): HelpSection[] {
    const sections = this.helpSections(child);
    const term = query.toLowerCase().trim().replace(/^\//, '');
    if (!term) return sections;
    for (const { name, entries } of sections) {
      const matched = entries.filter(({ usage }) => usage === `/${term}` || usage.startsWith(`/${term} `));
      if (matched.length) return [{ name, entries: matched }];
    }
    return sections.map(({ name, entries }) => ({
      name,
      entries: name.toLowerCase().includes(term) ? entries
        : entries.filter(({ usage, description }) => `${usage} ${description}`.toLowerCase().includes(term)),
    })).filter(({ entries }) => entries.length);
  }
}
