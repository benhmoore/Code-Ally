import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { AskUserQuestionTool } from '@tools/AskUserQuestionTool.js';
import { ActivityStream } from '@services/ActivityStream.js';
import type { FormField, FormRequest as Request, FormSchema, FormValues } from '@shared/index.js';
import { KEY, mount } from '../../components/__tests__/helpers/keys.js';
import { KeyScope } from '../../keys/KeyRouter.js';
import { FormRequest } from '../FormRequest.js';

function ask(schema: Partial<FormSchema> & { fields: FormField[] }, { initialValues, queueLength = 1, geometry }: {
  initialValues?: FormValues; queueLength?: number; geometry?: { columns: number; rows: number };
} = {}) {
  const onAnswer = vi.fn();
  const request = { requestId: 'one', toolName: 'fixture', schema: { title: 'Form', ...schema }, initialValues } as Request;
  const press = mount(<KeyScope scope="request"><FormRequest request={request} queueLength={queueLength} onAnswer={onAnswer}/></KeyScope>, geometry);
  return { press, onAnswer };
}
const hints = (frame: string) => frame.trimEnd().split('\n').at(-1)?.trim();
const choices = (...values: string[]) => values.map(value => ({ value, label: value }));

/** What the question tool asks with, so that the two cannot drift apart. */
function questions(asked: object[]): FormSchema {
  const tool = new AskUserQuestionTool(new ActivityStream());
  return (tool as unknown as { buildFormSchema(from: object[]): FormSchema }).buildFormSchema(asked);
}
const THREE = [{ label: 'Blue', description: 'Calm, and used everywhere else.' },
  { label: 'Green', description: 'Reads as success.' }, { label: 'Red', description: 'Reads as an error.' }];

describe('questions', () => {
  it.each([80, 40])('say what is asked once, at %i columns', async columns => {
    const { press } = ask(questions([{ header: 'Fixture text', question: 'What label should I use?' }]), { geometry: { columns, rows: 24 } });
    await press();
    expect(press.frame().match(/Fixture text/g)).toHaveLength(1);
    expect(press.frame().match(/What label should I use\?/g)).toHaveLength(1);
    expect(hints(press.frame())).toBe('enter submit · esc cancel');
  });

  it('answer with the option that keys arriving together lead to', async () => {
    const { press, onAnswer } = ask(questions([{ header: 'Colour', question: 'Which?', options: THREE }]));
    await press(KEY.down + KEY.down + KEY.enter);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ data: { Colour: 'Red' } });
  });

  it('keep every answer while Tab and Shift+Tab go between them', async () => {
    const { press, onAnswer } = ask(questions([
      { header: 'Colour', question: 'Which colour?', options: THREE },
      { header: 'Name', question: 'What name?', context: 'It is shown in the list.' },
    ]));
    await press(KEY.down);
    expect(press.frame()).toContain('Questions · 1 of 2 · Colour');
    expect(hints(press.frame())).toBe('↑↓ move · enter next · esc cancel');
    await press(KEY.tab, 'Fixture');
    expect(hints(press.frame())).toBe('enter submit · shift+tab previous field · esc back');
    expect(press.frame()).toContain('2 of 2 · Name');
    expect(press.frame()).toContain('It is shown in the list.');
    await press(KEY.shiftTab);
    expect(press.frame()).toMatch(/> Green/);
    await press(KEY.tab);
    expect(press.frame()).toContain('Fixture');
    await press(KEY.enter);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ data: { Colour: 'Green', Name: 'Fixture' } });
  });

  it('say on a narrow terminal how to choose several', async () => {
    const { press } = ask(questions([{ header: 'Checks', question: 'Which?', options: THREE, multiSelect: true }]), { geometry: { columns: 44, rows: 16 } });
    await press();
    expect(hints(press.frame())).toBe('enter submit · space toggle · esc cancel');
  });

  it('offer Space only where it chooses something', async () => {
    const { press } = ask(questions([{ header: 'Checks', question: 'Which?', options: THREE, multiSelect: true }]));
    await press(KEY.up);
    expect(hints(press.frame())).toContain('space toggle');
    await press('\x1b[F');
    expect(hints(press.frame())).toBe('↑↓ move · enter submit · esc cancel');
  });

  it('show a custom answer and give its text, not the row it was typed on', async () => {
    const { press, onAnswer } = ask(questions([
      { header: 'Colour', question: 'Which colour?', options: THREE }, { header: 'Name', question: 'What name?' },
    ]));
    await press(KEY.down, KEY.down, KEY.down, KEY.enter);
    expect(press.frame()).toContain('Type your answer to continue');
    await press('Teal', KEY.tab, 'N', KEY.shiftTab);
    expect(press.frame()).toContain('> Teal');
    await press(KEY.up);
    expect(press.frame()).toMatch(/> Red[\s\S]*Teal/);
    await press(KEY.down, KEY.enter, KEY.enter);
    expect(onAnswer).toHaveBeenCalledWith({ data: { Colour: 'Teal', Name: 'N' } });
  });

  it('do not take the option in view of a skipped question for an answer', async () => {
    const { press, onAnswer } = ask(questions([
      { header: 'Colour', question: 'Which colour?', options: THREE }, { header: 'Name', question: 'What name?' },
    ]));
    await press(KEY.tab, 'N', KEY.enter);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(press.frame()).toContain('1 of 2 · Colour');
    expect(press.frame()).toContain('Choose one to continue');
  });

  it('send the words that were typed on an option, not the option', async () => {
    const { press, onAnswer } = ask(questions([{ header: 'Colour', question: 'Which?', options: THREE }]));
    await press('neither, use red', KEY.enter);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ data: { Colour: 'neither, use red' } });
  });

  it('go back one step on Esc with everything kept, and leave at once only when nothing was entered', async () => {
    const { press, onAnswer } = ask(questions([
      { header: 'Colour', question: 'Which colour?', options: THREE },
      { header: 'Checks', question: 'Which checks?', options: THREE, multiSelect: true },
    ]));
    await press(KEY.down, KEY.enter, ' ', KEY.escape);
    expect(press.frame()).toContain('1 of 2 · Colour');
    expect(press.frame()).toMatch(/> Green/);
    await press(KEY.enter);
    expect(press.frame()).toMatch(/☑ Blue/);
    await press(KEY.escape, KEY.escape);
    expect(press.frame()).toContain('Discard what you entered?');
    await press(KEY.escape);
    expect(press.frame()).toContain('1 of 2 · Colour');
    expect(onAnswer).not.toHaveBeenCalled();
    const fresh = ask(questions([{ header: 'Colour', question: 'Which?', options: THREE }]));
    await fresh.press(KEY.down, KEY.escape);
    expect(fresh.onAnswer).toHaveBeenCalledExactlyOnceWith({ cancelled: true });
  });

  it('take several options and a custom one together', async () => {
    const { press, onAnswer } = ask(questions([{ header: 'Colours', question: 'Which?', options: THREE, multiSelect: true }]));
    await press(KEY.enter);
    expect(press.frame()).toContain('Choose at least one to continue');
    expect(hints(press.frame())).toBe('↑↓ move · enter submit · space toggle · esc cancel');
    await press(KEY.down, KEY.down, ' ', KEY.up, KEY.up, ' ', KEY.down, KEY.down, KEY.down, 'light grey', KEY.enter);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ data: { Colours: ['Blue', 'Red', 'light grey'] } });
  });

  it('fit three options and the custom one in a small window', async () => {
    const { press } = ask(questions([{ header: 'Colour', question: 'Which colour should the header of the page have?', options: THREE }]),
      { geometry: { columns: 44, rows: 14 } });
    await press();
    for (const text of ['Blue', 'Green', 'Red', 'Type your own answer', 'Calm', 'esc cancel']) expect(press.frame()).toContain(text);
    expect(press.frame()).not.toContain('pgup');
    await press(KEY.down);
    expect(press.frame()).toContain('Reads as success.');
  });
});

it('refuses two questions with the same header, whose answers could not be told apart', async () => {
  const same = { header: 'Scope', question: 'Which?' };
  const result = await new AskUserQuestionTool(new ActivityStream()).execute({ questions: [same, { ...same, question: 'How much?' }] });
  expect(result).toMatchObject({ success: false, error: expect.stringContaining('header "Scope" is used already') });
});

describe('fields of a tool', () => {
  const field = (type: FormField['type'], rest: Partial<FormField> = {}): FormField => ({ name: 'value', label: 'Value', type, ...rest });

  it('give each kind of value as the tool expects it', async () => {
    const { press, onAnswer } = ask({ fields: [
      { name: 'count', label: 'Count', type: 'number', required: true },
      { name: 'force', label: 'Force', type: 'boolean' },
      { name: 'size', label: 'Size', type: 'choice', choices: choices('s', 'm', 'l'), default: 'm' },
      { name: 'note', label: 'Note', type: 'textarea' },
    ] }, { initialValues: { kept: 'as it was' } });
    await press('12', KEY.enter, KEY.up, KEY.enter, KEY.enter, KEY.enter);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ data: { kept: 'as it was', count: 12, force: true, size: 'm', note: undefined } });
  });

  it.each<[string, FormField, string]>([
    ['x', field('number'), 'Enter a number'],
    ['1', field('number', { validation: { min: 2 } }), 'Enter 2 or more'],
    ['9', field('number', { validation: { max: 8 } }), 'Enter 8 or less'],
    ['a', field('string', { validation: { minLength: 2 } }), 'Enter at least 2 characters'],
    ['ab', field('string', { validation: { maxLength: 1 } }), 'Enter at most 1 character'],
    ['a', field('string', { validation: { pattern: '^\\d+$' } }), 'This does not have the expected format'],
  ])('refuse %s and say why', async (typed, spec, problem) => {
    const { press, onAnswer } = ask({ fields: [spec] });
    await press(typed, KEY.enter);
    expect(press.frame()).toContain(problem);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('take only spaces in an optional number for no number', async () => {
    const { press, onAnswer } = ask({ fields: [field('number')] });
    await press('  ', KEY.enter);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ data: { value: undefined } });
  });

  it('can be answered when the pattern of the tool is not valid', async () => {
    const { press, onAnswer } = ask({ fields: [field('string', { validation: { pattern: '(' } })] });
    await press('a', KEY.enter);
    expect(onAnswer).toHaveBeenCalledWith({ data: { value: 'a' } });
  });

  it('never show a secret, and leave Tab to the next request', async () => {
    const { press, onAnswer } = ask({ title: 'Credentials', description: 'Stored encrypted.', fields: [field('string', { secret: true, required: true })] }, { queueLength: 2 });
    await press('private');
    expect(press.frame()).toContain('Credentials · Value · 2 waiting');
    expect(press.frame()).toContain('Stored encrypted.');
    expect(press.frame()).not.toContain('private');
    expect(hints(press.frame())).toBe('enter submit · esc cancel');
    await press(KEY.escape);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(press.frame()).toContain('Discard what you entered?');
    await press(KEY.enter);
    expect(press.frame()).toContain('•••••••');
    await press(KEY.escape, KEY.down, KEY.enter);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ cancelled: true });
  });
});
