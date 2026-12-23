import React from 'react';
import { Text } from 'ink';
import { mountSurface as mount, settle } from './helpers/keys.js';
import { expect, it, vi } from 'vitest';
import { ProjectWizardView } from '../ProjectWizardView.js';
import { PromptAddWizard } from '../PromptAddWizard.js';
import { InteractiveSurface } from '../InteractiveSurface.js';
import { SelectionIndicator } from '../SelectionIndicator.js';

it('cancels the project name editor exactly once for one Escape', async () => {
  const cancel = vi.fn();
  const press = mount(<ProjectWizardView onSkip={cancel} onComplete={vi.fn()} />);
  await press('\r');
  await press('typed\x1b[27;1:3u');
  expect(cancel).not.toHaveBeenCalled();
  await press('\x1b');
  expect(cancel).toHaveBeenCalledOnce();
});

it('gives prompt Escape and Enter to the focused editor and moves backward with Shift+Tab', async () => {
  const cancel = vi.fn(); const submit = vi.fn(); const focus = vi.fn();
  const press = mount(<PromptAddWizard editing title="Title" content="Body" tags="" focusedField="title"
    onCancel={cancel} onSubmit={submit} onFieldChange={vi.fn()} onFieldFocus={focus} />);
  await press('\x1b[Z');
  expect(focus).toHaveBeenCalledExactlyOnceWith('tags');
  await press('\r');
  expect(submit).toHaveBeenCalledOnce();
  await press('\x1b');
  expect(cancel).toHaveBeenCalledOnce();
});

it('reserves vertical arrows for inspecting multiline prompt content', async () => {
  const focus = vi.fn();
  const press = mount(<PromptAddWizard editing title="Title" content={'first\nsecond\nlast'} tags="" focusedField="content"
    onCancel={vi.fn()} onSubmit={vi.fn()} onFieldChange={vi.fn()} onFieldFocus={focus} />);
  await press('\x1b[A'); await press('\x1b[B');
  expect(focus).not.toHaveBeenCalled();
});


it.each([{ columns: 40, rows: 12 }, { columns: 80, rows: 24 }])(
  'keeps heading, multiline cursor and cancel controls visible at $columns×$rows', async geometry => {
    const value = Array.from({ length: 16 }, (_, i) => `INSPECT-${i}`).join('\n');
    const press = mount(<PromptAddWizard editing title="Title" content={value} tags="" focusedField="content"
      onCancel={vi.fn()} onSubmit={vi.fn()} onFieldChange={vi.fn()} onFieldFocus={vi.fn()} />, geometry);
    await settle();
    expect(press.frame()).toContain('Edit prompt');
    expect(press.frame()).toMatch(/^ *Content$/m);
    expect(press.frame()).toContain('INSPECT-15');
    expect(press.frame()).toContain('esc cancel');
    expect(press.frame().split('\n').length).toBeLessThanOrEqual(geometry.rows);
  }
);

it('lets a short-terminal confirmation summary be inspected while keeping title and actions visible', async () => {
  const press = mount(<InteractiveSurface scrollable title="Confirm agent" footer={<Text>enter create · esc cancel</Text>}>
    <Text>SUMMARY NAME</Text>
    {Array.from({ length: 30 }, (_, index) => <Text key={index}>DETAIL {index}</Text>)}
    <SelectionIndicator isSelected>Create Agent</SelectionIndicator>
  </InteractiveSurface>, { columns: 40, rows: 12 });
  await settle();
  expect(press.frame()).toContain('Create Agent');
  for (let index = 0; index < 8; index++) await press('\x1b[5~');
  expect(press.frame()).toContain('SUMMARY NAME');
  expect(press.frame()).toContain('Confirm agent');
  expect(press.frame()).toContain('enter create · esc cancel');
  expect(press.frame().split('\n').length).toBeLessThanOrEqual(12);
});
