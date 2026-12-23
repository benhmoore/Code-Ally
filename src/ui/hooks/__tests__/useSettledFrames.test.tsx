import React from 'react';
import { Text } from 'ink';
import { describe, expect, it } from 'vitest';
import { PermissionChoice, SensitivityTier } from '@agent/TrustManager.js';
import { BottomAlignedLayout } from '../../components/BottomAlignedLayout.js';
import { PermissionPrompt } from '../../components/PermissionPrompt.js';
import { mount, settle } from '../../components/__tests__/helpers/keys.js';
import { deriveWidths, TerminalContext } from '../../contexts/TerminalContext.js';
import { KeyScope } from '../../keys/KeyRouter.js';
import { page, type Page } from '../../pages/page.js';
import { PageView } from '../../pages/PageView.js';

const text = Array.from({ length: 60 }, (_, index) => `Line ${index} of a text that is long enough to wrap on a narrow terminal`).join('\n');
const read = 'Something to read before that. '.repeat(6);
const PAGES: Record<string, Page> = {
  'long report': { kind: 'report', title: 'TITLE', text: read, body: { text } },
  'short report': { kind: 'report', title: 'TITLE', body: { text: 'Short' } },
  question: { kind: 'report', title: 'TITLE', text: read, body: { text }, rows: [{ id: 'cancel', label: 'Cancel' }, { id: 'go', label: 'Delete' }] },
  list: { kind: 'list', title: 'TITLE', text: read, rows: Array.from({ length: 30 }, (_, index) => ({ id: String(index), label: `Row ${index}`, detail: read })),
    actions: [{ id: 'add', label: 'Add' }] },
  form: { kind: 'form', title: 'TITLE', layout: 'stack', text: read, submit: { label: 'save', run: async () => ({ to: 'close' }) },
    fields: Array.from({ length: 8 }, (_, index) => ({ kind: 'text', id: String(index), label: `Field ${index}`, hint: 'Hint' })) },
};
const host = { close: () => {}, open: () => {}, notify: () => {}, report: () => {} };
const surfaces: [string, React.ReactNode][] = [
  ...Object.entries(PAGES).map(([name, shown]): [string, React.ReactNode] =>
    [name, <KeyScope scope="surface"><PageView sources={[page(name, () => shown)]} {...host}/></KeyScope>]),
  ['permission', (
    <KeyScope scope="request">
      <PermissionPrompt onAnswer={() => {}} request={{ toolName: 'TITLE', command: text, sensitivity: SensitivityTier.SENSITIVE,
        options: [PermissionChoice.ALLOW, PermissionChoice.DENY], decisionReason: read }}/>
    </KeyScope>
  )],
];

describe('what is opened over the conversation', () => {
  it.each(surfaces.flatMap(([name, node]) => [[100, 34], [44, 16]].map(([columns, rows]) => [name, columns!, rows!, node] as const)))(
    'is drawn once, in its final layout: %s at %i×%i', async (_, columns, rows, surface) => {
      const app = (footer: React.ReactNode) => (
        <TerminalContext.Provider value={deriveWidths(columns, rows)}>
          <BottomAlignedLayout historyKey="main" footer={footer}><Text>Conversation</Text></BottomAlignedLayout>
        </TerminalContext.Provider>
      );
      const press = mount(app(<Text>Prompt</Text>), { columns, rows });
      await settle();
      const before = press.frames().length;
      press.rerender(app(surface));
      await settle(60);
      const drawn = press.frames().slice(before);
      expect(drawn.at(-1)).toContain('TITLE');
      expect(new Set(drawn).size).toBe(1);
    });
});
