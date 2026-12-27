import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import React, { useState } from 'react';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandHistory } from '@services/CommandHistory.js';
import type { Completion } from '@services/completion.js';
import type { CompletionProvider } from '@services/CompletionProvider.js';
import { clearImageAttachments } from '@services/ImageAttachments.js';
import { BottomAlignedLayout } from '../../components/BottomAlignedLayout.js';
import { KEY, mount, settle } from '../../components/__tests__/helpers/keys.js';
import { deriveWidths, TerminalContext } from '../../contexts/TerminalContext.js';
import { useKeys } from '../../keys/KeyRouter.js';
import { Composer, type ComposerProps } from '../Composer.js';
import { editorState } from '../editor.js';

const ALT_ENTER = '\x1b\r', CTRL_ENTER = '\x1b[13;5u', UNDO = '\x1a';
/** Long enough for suggestions to have been asked for. */
const suggested = () => settle(200);

const history = (...commands: string[]) => {
  const newest = [...commands].reverse();
  const entry = (index: number) => (newest[index] === undefined ? null : { index, command: newest[index] });
  return { getPrevious: (index: number) => entry(index + 1), getNext: (index: number) => entry(index - 1) } as unknown as CommandHistory;
};

type Suggest = (input: string, cursor: number) => Array<Omit<Completion, 'replaceStart' | 'replaceEnd'> & Partial<Completion>>;
/** Suggestions for the whole of the text, unless they say otherwise. */
const completing = (suggest: Suggest) => {
  const getCompletions = vi.fn(async (input: string, cursor: number) =>
    suggest(input, cursor).map(completion => ({ replaceStart: 0, replaceEnd: input.length, ...completion })));
  return { getCompletions } as unknown as CompletionProvider & { getCompletions: typeof getCompletions };
};
const commands = (...names: string[]): Suggest => input => names.filter(name => `/${name}`.startsWith(input))
  .map(name => ({ value: name, type: 'command', insertText: `/${name}`, complete: true }));

function compose(props: Partial<ComposerProps> = {}, { draft = editorState(), geometry = { columns: 80, rows: 24 }, around = (node: React.ReactNode) => node } = {}) {
  const sent: string[][] = [];
  const onSubmit = vi.fn(() => true);
  let set!: (next: typeof draft) => void;
  function Harness() {
    [draft, set] = useState(draft);
    const { onSubmit: submit = onSubmit } = props;
    return <Composer {...props} draft={draft} onDraftChange={set}
      onSubmit={(intent, prompt) => { sent.push([intent, prompt.text]); return submit(intent, prompt); }}/>;
  }
  const element = <TerminalContext.Provider value={deriveWidths(geometry.columns, geometry.rows)}>{around(<Harness/>)}</TerminalContext.Provider>;
  const press = mount(element, geometry);
  return {
    press, sent, frame: press.frame, element, rerender: press.rerender,
    text: () => `${draft.text.slice(0, draft.cursor)}|${draft.text.slice(draft.cursor)}`,
  };
}

describe('sending', () => {
  it('sends what is shown, and clears it', async () => {
    const ui = compose();
    await ui.press('first message', KEY.enter, 'second message', KEY.enter);
    expect(ui.sent).toEqual([['send', 'first message'], ['send', 'second message']]);
    expect(ui.text()).toBe('|');
  });

  it('keeps a prompt that could not be sent', async () => {
    const ui = compose({ onSubmit: () => false });
    await ui.press('keep me', KEY.enter);
    expect(ui.text()).toBe('keep me|');
  });

  it('says by the key what is meant', async () => {
    const ui = compose();
    await ui.press('now', KEY.enter, 'later', ALT_ENTER, 'behind', CTRL_ENTER);
    expect(ui.sent).toEqual([['send', 'now'], ['queue', 'later'], ['background-and-send', 'behind']]);
  });

  it('has a use for Enter on an empty prompt', async () => {
    const onEmptySubmit = vi.fn();
    const ui = compose({ onEmptySubmit });
    await ui.press(KEY.enter, ' ', KEY.enter);
    expect(onEmptySubmit).toHaveBeenCalledTimes(2);
    expect(ui.sent).toEqual([]);
  });

  it('leaves pasted prose with a path in it alone', async () => {
    const ui = compose();
    const message = `Build the project in ${process.cwd()} and verify it.`;
    await ui.press(message, KEY.enter);
    expect(ui.sent).toEqual([['send', message]]);
  });

  it('ignores key releases instead of inserting or submitting twice', async () => {
    const ui = compose();
    await ui.press('\x1b[97;1:1u', '\x1b[97;1:3u');
    expect(ui.text()).toBe('a|');
    await ui.press('\x1b[13;1:3u');
    expect(ui.sent).toEqual([]);
    await ui.press(KEY.enter);
    expect(ui.sent).toEqual([['send', 'a']]);
  });
});

describe('the draft', () => {
  it('has its cursor and its past back after a dialog was in the place of the prompt', async () => {
    const ui = compose({}, { draft: { ...editorState('abcd'), cursor: 2 } });
    await ui.press('X');
    expect(ui.text()).toBe('abX|cd');
    ui.rerender(null);
    await settle();
    ui.rerender(ui.element);
    await ui.press('Y');
    expect(ui.text()).toBe('abXY|cd');
    await ui.press(UNDO, UNDO);
    expect(ui.text()).toBe('ab|cd');
  });

  it('keeps the cursor of a long text in view, and sends all of it', async () => {
    const ui = compose({}, { geometry: { columns: 80, rows: 12 } });
    const draft = Array.from({ length: 40 }, (_, i) => `Draft line ${i}`).join('\n');
    await ui.press(draft);
    expect(ui.frame()).toContain('Draft line 39');
    expect(ui.frame()).not.toContain('Draft line 0');
    expect(ui.frame().split('\n').length).toBeLessThanOrEqual(5);
    await ui.press(KEY.up, KEY.up);
    expect(ui.frame()).toContain('Draft line 37');
    await ui.press(KEY.enter);
    expect(ui.sent).toEqual([['send', draft]]);
  });

  it('is left alone while a finished agent is in view, which has no use for a new one', async () => {
    expect(compose({ finished: true }).frame()).toBe('');
    const ui = compose({ finished: true }, { draft: editorState('unsent') });
    await ui.press();
    expect(ui.frame()).toContain('unsent');
  });

  it('does not bring back an earlier prompt that nobody is left to read', async () => {
    const onOpenFleet = vi.fn();
    const ui = compose({ finished: true, history: history('older'), onOpenFleet });
    await ui.press(KEY.up);
    expect(ui.frame()).toBe('');
    await ui.press(KEY.down);
    expect(onOpenFleet).toHaveBeenCalledOnce();
  });
});

describe('history', () => {
  it('goes back and forth, with the draft as the newest entry', async () => {
    const ui = compose({ history: history('oldest', 'older') });
    await ui.press('draft', KEY.left, KEY.up);
    expect(ui.text()).toBe('older|');
    await ui.press(KEY.up, KEY.up);
    expect(ui.text()).toBe('oldest|');
    await ui.press(KEY.down, KEY.down);
    expect(ui.text()).toBe('draf|t');
    await ui.press(KEY.down);
    expect(ui.text()).toBe('draf|t');
  });

  it('gives the draft back once a recalled prompt is sent', async () => {
    const ui = compose({ history: history('again') });
    await ui.press('draft', KEY.up, KEY.enter);
    expect(ui.sent).toEqual([['send', 'again']]);
    expect(ui.text()).toBe('draft|');
  });

  it('keeps an edited recall for undo', async () => {
    const ui = compose({ history: history('again') });
    await ui.press('draft', KEY.up, '!', KEY.down);
    expect(ui.text()).toBe('draft|');
    await ui.press(UNDO);
    expect(ui.text()).toBe('again!|');
  });

  it('leaves the arrows to a text of several lines until its edge', async () => {
    const ui = compose({ history: history('older') });
    await ui.press(KEY.paste('one\ntwo'), KEY.up);
    expect(ui.text()).toBe('one|\ntwo');
    await ui.press(KEY.up);
    expect(ui.text()).toBe('older|');
  });

  it('goes on through recalled prompts of several lines and ones with suggestions', async () => {
    const ui = compose({ history: history('oldest', 'one\ntwo', '/config set '), completions: completing(() => [{ value: 'model', type: 'option' }]) });
    await ui.press('draft', KEY.up);
    await suggested();
    expect(ui.frame()).not.toContain('suggestion');
    await ui.press(KEY.up, KEY.up);
    expect(ui.text()).toBe('oldest|');
    await ui.press(KEY.down, KEY.down, KEY.down);
    expect(ui.text()).toBe('draft|');
  });

  it('gives Down to the agents only from an empty prompt', async () => {
    const onOpenFleet = vi.fn();
    const ui = compose({ onOpenFleet });
    await ui.press('draft', KEY.down);
    expect(onOpenFleet).not.toHaveBeenCalled();
    await ui.press('\x15', KEY.down);
    expect(onOpenFleet).toHaveBeenCalledOnce();
  });
});

describe('suggestions', () => {
  it('have the arrows, around both ends, and leave the cursor alone', async () => {
    const ui = compose({ completions: completing(() => ['first', 'second', 'third'].map(value => ({ value, type: 'option' }))) });
    await ui.press('/config set ');
    await suggested();
    expect(ui.frame()).toContain('> first');
    await ui.press(KEY.up);
    expect(ui.frame()).toContain('> third');
    await ui.press(KEY.down);
    expect(ui.frame()).toContain('> first');
    expect(ui.text()).toBe('/config set |');
  });

  it('send what is typed when that is a suggestion in full', async () => {
    const ui = compose({ completions: completing(() => [{ value: '32768', type: 'option', insertText: '32768', replaceStart: 25 }]) });
    await ui.press('/config set context_size=32768');
    await suggested();
    await ui.press(KEY.enter);
    expect(ui.sent).toEqual([['send', '/config set context_size=32768']]);
  });

  it('send what is typed when that is valid, until one is gone to', async () => {
    const completions = completing(input => [{ value: 'src/', type: 'directory', settled: true, continueInput: true, replaceStart: 10, replaceEnd: input.length }]);
    const ui = compose({ completions });
    await ui.press('/dirs add src');
    await suggested();
    expect(ui.frame()).toContain('send as typed');
    await ui.press(KEY.enter, '/dirs add src');
    expect(ui.sent).toEqual([['send', '/dirs add src']]);
    await suggested();
    await ui.press(KEY.down);
    expect(ui.frame()).toContain('enter accept');
    await ui.press(KEY.enter);
    expect(ui.text()).toBe('/dirs add src/|');
    expect(ui.sent).toHaveLength(1);
  });

  it('stay in view while newer ones are on their way', async () => {
    const ui = compose({ completions: completing(input => (input === '/co' ? commands('config') : commands('clear'))(input, 0)) });
    await ui.press('/c');
    await suggested();
    expect(ui.frame()).toContain('clear');
    await ui.press('o');
    expect(ui.frame()).toContain('clear');
    await suggested();
    expect(ui.frame()).toContain('config');
  });

  it('are asked for again before a stale one is accepted', async () => {
    const completions = completing(input => (input === '/co' ? commands('config') : commands('clear'))(input, 0));
    const ui = compose({ completions });
    await ui.press('/c');
    await suggested();
    await ui.press('o', KEY.tab);
    expect(completions.getCompletions).toHaveBeenLastCalledWith('/co', 3, false);
    expect(ui.text()).toBe('/config |');
  });

  it('that arrive for an earlier text are not shown', async () => {
    let answer!: (value: Completion[]) => void;
    const completions = { getCompletions: vi.fn((input: string) => input === '/a'
      ? new Promise<Completion[]>(resolve => { answer = resolve; }) : Promise.resolve([])) } as unknown as CompletionProvider;
    const ui = compose({ completions });
    await ui.press('/a');
    await suggested();
    await ui.press('b');
    answer([{ value: 'agent', type: 'command', replaceStart: 0, replaceEnd: 2 }]);
    await settle();
    expect(ui.frame()).not.toContain('suggestion');
  });

  it('are completed with Tab, never run or indented', async () => {
    const ui = compose({ completions: completing(commands('example')) });
    await ui.press('/ex');
    await suggested();
    await ui.press(KEY.tab);
    expect(ui.text()).toBe('/example |');
    expect(ui.sent).toEqual([]);
    await ui.press(UNDO);
    expect(ui.text()).toBe('/ex|');
  });

  it('run a complete command with Enter, and take an argument into the text', async () => {
    const ui = compose({ completions: completing(input => input.startsWith('/config ')
      ? [{ value: 'model', type: 'option', insertText: 'model=', replaceStart: 12, continueInput: true }] : commands('help')(input, 0)) });
    await ui.press('/he');
    await suggested();
    await ui.press(KEY.enter);
    expect(ui.sent).toEqual([['send', '/help']]);
    await ui.press('/config set mo');
    await suggested();
    await ui.press(KEY.enter);
    expect(ui.text()).toBe('/config set model=|');
    expect(ui.sent).toHaveLength(1);
  });

  it('are closed by Escape', async () => {
    const ui = compose({ completions: completing(commands('config')) });
    await ui.press('/co');
    await suggested();
    expect(ui.frame()).toContain('suggestion');
    await ui.press(KEY.escape);
    expect(ui.frame()).not.toContain('suggestion');
    expect(ui.text()).toBe('/co|');
  });

  it('fit a short window, with the one selected next to the text', async () => {
    const description = 'long description '.repeat(10);
    const ui = compose({ completions: completing(() => ['first', 'second'].map(value => ({ value, type: 'command', description }))) },
      { geometry: { columns: 40, rows: 12 } });
    await ui.press('/foo');
    await suggested();
    await ui.press(KEY.down);
    expect(ui.frame()).toContain('> /foo');
    expect(ui.frame()).toContain('> second');
    expect(ui.frame()).toContain('esc dismiss');
    expect(ui.frame()).not.toContain('╭');
    expect(ui.frame().trimEnd().split('\n').length).toBeLessThanOrEqual(4);
  });

  it.each([
    { columns: 100, rows: 34, names: 11 }, { columns: 44, rows: 16, names: 4 }, { columns: 40, rows: 12, names: 2 },
  ])('take the rows that are free at $columns×$rows, and say that there are more', async ({ names, ...geometry }) => {
    const ui = compose({ completions: completing(() => Array.from({ length: 31 }, (_, index) => ({ value: `name-${index}`, type: 'command' }))) }, { geometry });
    await ui.press('/');
    await suggested();
    expect(ui.frame().match(/name-\d+/g)).toHaveLength(names);
    expect(ui.frame()).toContain(`↓ ${31 - names} more`);
    expect(ui.frame()).toContain('↑↓ move');
  });

  it('give way to a long draft', async () => {
    const ui = compose({ completions: completing(() => Array.from({ length: 31 }, (_, index) => ({ value: `name-${index}`, type: 'command' }))) },
      { geometry: { columns: 80, rows: 24 } });
    await ui.press(KEY.paste(Array.from({ length: 20 }, (_, index) => `line ${index}`).join('\n')), ' /x');
    await suggested();
    expect(ui.frame()).toContain('name-0');
    expect(ui.frame().trimEnd().split('\n').length).toBeLessThanOrEqual(19);
  });
});

describe('images', () => {
  let directory: string;
  let file: string;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'prompt-'));
    file = path.join(directory, 'a.png');
    await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } }).png().toFile(file);
  });
  afterEach(async () => {
    clearImageAttachments();
    await rm(directory, { recursive: true, force: true });
  });

  it.each([['bracketed', KEY.paste], ['unbracketed', (text: string) => text]])('are named in the text when dropped (%s)', async (_name, wrap) => {
    const ui = compose();
    await ui.press('fix', wrap(`${file} `), 'please', KEY.enter);
    expect(ui.sent).toEqual([['send', 'fix [Image #1] please']]);
  });

  it('lose their whole name with one key', async () => {
    const ui = compose();
    await ui.press('keep ', KEY.paste(file), '\x7f', '\x7f', KEY.paste(file), '\x17', 'done', KEY.enter);
    expect(ui.sent).toEqual([['send', 'keep done']]);
  });

  it('are paths in a shell command', async () => {
    const ui = compose();
    await ui.press('!open ', KEY.paste(file), KEY.enter);
    expect(ui.sent).toEqual([['send', `!open ${file}`]]);
  });
});

it('gives a paste to the search of the transcript while that is open', async () => {
  const searched = vi.fn();
  function Search() {
    useKeys('search', (_action, { input, pasted }) => {
      searched(input, pasted);
      return true;
    });
    return null;
  }
  const ui = compose({}, { around: composer => <BottomAlignedLayout historyKey="main" footer={composer}><Search/></BottomAlignedLayout> });
  await ui.press(KEY.paste('needle'));
  expect(searched).toHaveBeenCalledExactlyOnceWith('needle', true);
  expect(ui.text()).toBe('|');
});

it('does not send a pasted text of several lines', async () => {
  const ui = compose();
  await ui.press(KEY.paste('a\r\nb\r'));
  expect(ui.sent).toEqual([]);
  expect(ui.text()).toBe('a\nb\n|');
});

it('previews a queued message without inserting it into the draft', async () => {
  const ui = compose({ queuedPreview: '[Image #3] first\nsecond', focused: false });
  await ui.press();
  expect(ui.frame()).toContain('[Image #3] first second');
  expect(ui.text()).toBe('|');
});
