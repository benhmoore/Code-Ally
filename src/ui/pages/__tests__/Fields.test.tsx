import React, { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { InteractiveSurface } from '../../components/InteractiveSurface.js';
import { KEY, mountSurface } from '../../components/__tests__/helpers/keys.js';
import { hint } from '../../keys/KeyHints.js';
import { Fields } from '../Fields.js';
import { isChanged, proceed, startForm, valuesOf } from '../formState.js';
import type { Field, FormPage } from '../page.js';

function show(fields: readonly Field[], { layout = 'stack' as FormPage['layout'], geometry = undefined as { columns: number; rows: number } | undefined } = {}) {
  const submit = vi.fn();
  function Harness() {
    const [draft, setDraft] = useState(() => startForm(fields));
    return (
      <InteractiveSurface title="Edit prompt" hints={[hint('surface', 'back', 'close')]}>
        <Fields title="Edit prompt" fields={fields} layout={layout} draft={draft} scope="surface" active onChange={setDraft} onEnter={() => {
          const next = proceed(fields, draft);
          setDraft(next.draft);
          if (next.ready) submit(valuesOf(fields, next.draft));
        }}/>
      </InteractiveSurface>
    );
  }
  return { press: mountSurface(<Harness/>, geometry), submit };
}
const PROMPT: readonly Field[] = [
  { kind: 'text', id: 'title', label: 'Title', example: 'Release notes' },
  { kind: 'text', id: 'content', label: 'Content', multiline: true },
  { kind: 'text', id: 'tags', label: 'Tags', optional: true, hint: 'Separated by commas' },
];

describe('text fields', () => {
  it('keep what was typed while Tab goes around them', async () => {
    const { press, submit } = show(PROMPT);
    await press('Notes', KEY.tab, 'Write them', KEY.tab, KEY.tab, ' v2', KEY.shiftTab, 'docs', KEY.enter);
    expect(submit).toHaveBeenCalledExactlyOnceWith({ title: { text: 'Notes v2' }, content: { text: 'Write them' }, tags: { text: 'docs' } });
  });

  it('lead on with Enter, and from the last one back to the one that needs a value', async () => {
    const { press, submit } = show(PROMPT);
    await press('Notes', KEY.enter, KEY.tab, KEY.enter);
    expect(press.frame()).toContain('Enter the content');
    await press('Body');
    expect(press.frame()).not.toContain('Enter the content');
    await press(KEY.enter, KEY.enter);
    expect(submit).toHaveBeenCalledOnce();
  });

  it('check a value on Enter, then while it is changed, and show the hint again once it is right', async () => {
    const { press } = show([{ kind: 'text', id: 'port', label: 'Port', hint: 'Any free one',
      validate: text => /^\d+$/.test(text) ? undefined : 'Use digits' }, ...PROMPT]);
    await press('80a');
    expect(press.frame()).toContain('Any free one');
    expect(press.frame()).not.toContain('Use digits');
    await press(KEY.enter);
    expect(press.frame()).toContain('Use digits');
    expect(press.frame()).not.toContain('Any free one');
    await press('b');
    expect(press.frame()).toContain('Use digits');
    await press('\x7f', '\x7f');
    expect(press.frame()).toContain('Any free one');
    expect(press.frame()).not.toContain('Use digits');
  });

  it('leave the arrows to text of several lines, and move with them otherwise', async () => {
    const { press } = show([PROMPT[0]!, { ...PROMPT[1]!, initial: 'first\nsecond' } as Field, PROMPT[2]!]);
    await press(KEY.down, KEY.up, KEY.up, KEY.up, 'A', KEY.tab, KEY.up, 'B');
    // The cursor is where it was left.
    expect(press.frame()).toMatch(/ABfirst\n\s*second/);
    await press(KEY.down, KEY.down, 'C');
    expect(press.frame()).toContain('secondC');
  });

  it('keep their places when another one is in use', async () => {
    const { press } = show([{ kind: 'text', id: 'one', label: 'One' }, { kind: 'text', id: 'two', label: 'Two' }]);
    await press();
    const before = press.frame();
    await press(KEY.tab);
    expect(press.frame().split('\n').map(line => line.trim())).toEqual(before.split('\n').map(line => line.trim()));
  });

  it('do not take the release of a key for a press', async () => {
    const { press, submit } = show([{ kind: 'text', id: 'name', label: 'Name' }]);
    await press('typed\x1b[27;1:3u', '\x1b[13;1:3u');
    expect(press.frame()).toContain('typed');
    expect(submit).not.toHaveBeenCalled();
  });

  it('never show a secret, and leave it out only where that is allowed', async () => {
    const { press, submit } = show([{ kind: 'text', id: 'key', label: 'API key', secret: true, optional: true, hint: 'Leave empty to keep the saved key' }]);
    expect(press.frame()).toContain('Leave empty to keep the saved key');
    await press('private');
    expect(press.frame()).toContain('•••••••');
    expect(press.frame()).not.toContain('private');
    await press(KEY.enter);
    expect(submit).toHaveBeenCalledWith({ key: { text: 'private' } });
  });

  it.each([{ columns: 40, rows: 12 }, { columns: 80, rows: 24 }])(
    'keep the title, the label, the cursor and the way out in view at $columns×$rows', async geometry => {
      const { press } = show([PROMPT[0]!, { ...PROMPT[1]!, initial: Array.from({ length: 16 }, (_, at) => `INSPECT-${at}`).join('\n') } as Field, PROMPT[2]!], { geometry });
      await press(KEY.tab);
      expect(press.frame()).toContain('Edit prompt');
      expect(press.frame()).toMatch(/^ *Content$/m);
      expect(press.frame()).toContain('INSPECT-15');
      expect(press.frame()).toContain('esc close');
      expect(press.frame().split('\n').length).toBeLessThanOrEqual(geometry.rows);
    });
});

describe('choices', () => {
  const COLOUR: Field = { kind: 'choice', id: 'colour', label: 'Colour', custom: true, options: [{ id: 'blue', label: 'Blue' }, { id: 'red', label: 'Red' }] };

  it('hold a custom answer beside the options, never among them', async () => {
    const { press, submit } = show([COLOUR], { layout: 'steps' });
    await press(KEY.down, KEY.down, 'red', KEY.enter);
    expect(submit).toHaveBeenLastCalledWith({ colour: { chosen: [], custom: 'red' } });
    await press(KEY.up, KEY.enter);
    expect(submit).toHaveBeenLastCalledWith({ colour: { chosen: ['red'] } });
  });

  it.each([['single', false], ['several', true]] as const)('take what is typed on an option for an answer in words (%s)', async (_, many) => {
    const { press, submit } = show([{ ...COLOUR, many }], { layout: 'steps' });
    await press('neither, use teal', KEY.enter);
    expect(submit).toHaveBeenCalledExactlyOnceWith({ colour: { chosen: [], custom: 'neither, use teal' } });
  });

  it('show their answer while another field is in use', async () => {
    const { press } = show([COLOUR, PROMPT[0]!]);
    await press(KEY.down, KEY.tab);
    expect(press.frame()).toMatch(/Colour\n\s*Red/);
    expect(press.frame()).not.toContain('Blue');
    await press(KEY.tab, KEY.down, 'Teal', KEY.tab);
    expect(press.frame()).toMatch(/Colour\n\s*Teal/);
    await press(KEY.tab, KEY.up, KEY.tab);
    expect(press.frame()).toMatch(/Colour\n\s*Red *\n/);
  });

  it('count as changed only when the answer is another one', () => {
    const fields = [{ ...COLOUR, initial: ['red'] }];
    const start = startForm(fields);
    expect(start.fields.colour).toMatchObject({ option: 1 });
    expect(isChanged(fields, { ...start, focus: 0 })).toBe(false);
    expect(isChanged(fields, { ...start, fields: { colour: { ...start.fields.colour!, chosen: ['blue'], option: 0 } } })).toBe(false);
    expect(isChanged(fields, { ...start, fields: { colour: { ...start.fields.colour!, answered: true, chosen: ['blue'], option: 0 } } })).toBe(true);
  });
});
