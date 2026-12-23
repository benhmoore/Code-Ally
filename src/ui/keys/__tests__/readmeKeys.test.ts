import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { KEY_HELP } from '../keyHelp.js';

const README = readFileSync(new URL('../../../../README.md', import.meta.url), 'utf8');

it.each(KEY_HELP)('documents "$title" as the keymap has it', ({ title, rows }) => {
  const section = README.split(`### ${title}\n`)[1]?.split(/\n##/)[0];
  const table = /\| Key \| Action \|\n\| --- \| --- \|\n((?:\|.*\|\n)+)/.exec(section ?? '')?.[1];
  expect(table?.trimEnd().split('\n')).toEqual(rows.map(({ keys, help }) => `| \`${keys}\` | ${help} |`));
});
