import { KEY_HELP } from '../keys/keyHelp.js';
import { page, type PageSource, type Row } from '../pages/page.js';
import type { SurfaceContext } from './context.js';
import { joined } from '@utils/format.js';

/** Reading help never runs a command and never changes the draft. */
export const helpPage = ({ registry, child }: Pick<SurfaceContext, 'registry' | 'child'>): PageSource =>
  page('help', () => {
    const rows: Row[] = [
      { id: 'keys', label: 'Keys', meta: KEY_HELP.map(section => section.title).join(', '), open: { verb: 'open', page: keysPage } },
      ...registry.getRequired('command_registry').helpSections(child).flatMap(({ name, entries }) => entries.map(({ usage, description }) => ({
        id: usage, label: usage, meta: description, detail: joined(name, description),
      }))),
    ];
    return {
      kind: 'list',
      title: child ? 'Help for this agent' : 'Help',
      rows,
      search: [...rows, ...KEY_HELP.flatMap(({ title, rows: keys }) => keys.map(({ keys: label, help }): Row => ({
        id: `key:${title}:${label}`, label, meta: help, detail: joined(title, help), open: { verb: 'open', page: keysPage },
      })))],
    };
  });

const keysPage = page('keys', () => ({
  kind: 'report',
  title: 'Keys',
  body: { sections: KEY_HELP.map(({ title, rows }) => ({ title, rows: rows.map(({ keys, help }) => ({ label: keys, value: help })) })) },
}));
