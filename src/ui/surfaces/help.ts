import { KEY_HELP } from '../keys/keyHelp.js';
import { page, type PageSource } from '../pages/page.js';
import type { SurfaceContext } from './context.js';
import { joined } from '@utils/format.js';

/** Reading help never runs a command and never changes the draft. */
export const helpPage = ({ registry, child }: Pick<SurfaceContext, 'registry' | 'child'>): PageSource =>
  page('help', () => ({
    kind: 'list',
    title: child ? 'Help for this agent' : 'Help',
    rows: [
      { id: 'keys', label: 'Keys', meta: KEY_HELP.map(section => section.title).join(', '), open: { verb: 'open', page: keysPage } },
      ...registry.getRequired('command_registry').helpSections(child).flatMap(({ name, entries }) => entries.map(({ usage, description }) => ({
        id: usage, label: usage, meta: description, detail: joined(name, description),
      }))),
    ],
  }));

const keysPage = page('keys', () => ({
  kind: 'report',
  title: 'Keys',
  body: { text: KEY_HELP.map(({ title, rows }) =>
    [title, ...rows.map(({ keys, help }) => joined(keys, help))].join('\n')).join('\n\n') },
}));
