import { CommandRegistry, type HelpEntry } from '@agent/commands/CommandRegistry.js';
import { KEY_HELP } from '../keys/keyHelp.js';
import type { MenuPage } from './ManagementMenu.js';

/** Read-only discovery never executes a command or changes the draft. */
export function helpPage(child = false, registry = CommandRegistry): MenuPage {
  const results = (title: string, entries: HelpEntry[]): MenuPage => ({
    title,
    description: entries.length ? 'Select a command to see its description.' : 'No matches. Go back to try a different search.',
    rows: entries.length ? entries.map(({ usage, description }) => ({
      id: usage, label: usage, detail: description,
    })) : [{ id: 'back', label: 'Back to search', back: true }],
  });
  const sections = registry.helpSections(child);
  return {
    title: 'Command help',
    description: child ? 'Commands available in this agent.' : 'Search by command or description, or browse a category.',
    rows: [
      {
        id: 'search', label: 'Search commands',
        open: () => ({
          title: 'Search commands', rows: [],
          input: {
            placeholder: 'Command or keyword',
            next: query => results('Search · ' + query, registry.searchHelp(query, child).flatMap(section => section.entries)),
          },
        }),
      },
      {
        id: 'keys', label: 'Keys', detail: KEY_HELP.map(section => section.title).join(' · '),
        open: () => ({
          title: 'Keys',
          body: KEY_HELP.map(({ title, rows }) => [
            title,
            ...rows.map(({ keys, help }) => `${keys} · ${help}`),
          ].join('\n')).join('\n\n'),
          rows: [],
        }),
      },
      ...sections.map(({ name, entries }) => ({
        id: name, label: name, detail: entries.map(entry => entry.usage).join(' · '),
        open: () => results(name, entries),
      })),
    ],
  };
}
