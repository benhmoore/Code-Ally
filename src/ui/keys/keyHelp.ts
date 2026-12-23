/** The keys worth knowing, for /help and the README. Both are written from the keymap. */
import { EDITING, KEYMAP, keyNames, type Binding } from './keymap.js';

export interface KeyHelpSection {
  title: string;
  rows: { keys: string; help: string }[];
}

const bindingsOf = (...groups: Record<string, Binding>[]): Binding[] => groups.flatMap(group => Object.values(group));

const SECTIONS: { title: string; bindings: Binding[] }[] = [
  { title: 'Reading a conversation',
    bindings: [...bindingsOf(KEYMAP.transcript), KEYMAP.app.details, KEYMAP.composer.find, ...bindingsOf(KEYMAP.search, KEYMAP.browsing)] },
  { title: 'Writing a prompt',
    bindings: [...bindingsOf(KEYMAP.composer).filter(binding => binding !== KEYMAP.composer.find), KEYMAP.app.interrupt] },
  { title: 'Editing text', bindings: bindingsOf(EDITING) },
  { title: 'Lists and dialogs', bindings: bindingsOf(KEYMAP.surface) },
];

export const KEY_HELP: readonly KeyHelpSection[] = SECTIONS.map(({ title, bindings }) => ({
  title,
  rows: bindings
    .filter((binding): binding is Binding & { help: string } => binding.help !== undefined)
    .reduce<{ help: string; bindings: Binding[] }[]>((rows, binding) => {
      const last = rows.at(-1);
      if (last?.help === binding.help) last.bindings.push(binding);
      else rows.push({ help: binding.help, bindings: [binding] });
      return rows;
    }, [])
    .map(row => ({ keys: keyNames(row.bindings), help: row.help })),
}));
