import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { visibleLength } from '@utils/terminalText.js';
import { KEY, mountSurface, settle } from '../../components/__tests__/helpers/keys.js';
import { confirm } from '../confirmation.js';
import { textOf } from '../formState.js';
import { nested, page, type ListPage, type Next, type Page, type PageSource, type Row, type TextField } from '../page.js';
import { PageView } from '../PageView.js';

function show(sources: PageSource | PageSource[], geometry?: { columns: number; rows: number }) {
  // The app takes a surface away once it is closed.
  const host = { close: vi.fn(() => press.rerender(null)), open: vi.fn(), notify: vi.fn(), report: vi.fn() };
  const press: ReturnType<typeof mountSurface> = mountSurface(<PageView sources={[sources].flat()} {...host}/>, geometry);
  const see = (text: string) => vi.waitFor(() => expect(press.frame()).toContain(text));
  return { ...host, press, see };
}
const list = (title: string, rows: Row[], extra: Partial<ListPage> = {}): Page => ({ kind: 'list', title, rows, ...extra });
const hints = (frame: string) => frame.trimEnd().split('\n').at(-1)?.trim();
const end = '\x1b[F';

/** A promise to settle by hand. */
function later<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('moving between pages', () => {
  const child = page('child', () => list('Child', [{ id: 'x', label: 'Only row' }]));
  const parent = page('parent', () => list('Parent', [
    { id: 'a', label: 'First', open: { verb: 'open', page: child } },
    { id: 'b', label: 'Second', open: { verb: 'open', page: child } },
  ]));

  it('opens with Enter, goes one step back with Escape to the same row, then closes', async () => {
    const { press, close } = show(parent);
    expect(hints(press.frame())).toBe('↑↓ move · enter open · esc close');
    await press(KEY.down, KEY.enter);
    expect(press.frame()).toContain('Child');
    expect(hints(press.frame())).toBe('esc back');
    await press(KEY.escape);
    expect(press.frame()).toContain('> Second');
    expect(close).not.toHaveBeenCalled();
    await press(KEY.escape);
    expect(close).toHaveBeenCalledOnce();
  });

  it('starts on the last page given, with the others behind it', async () => {
    const { press, close } = show([parent, child]);
    expect(press.frame()).toContain('Child');
    await press(KEY.escape);
    expect(press.frame()).toContain('Parent');
    expect(close).not.toHaveBeenCalled();
  });

  it('clears the filter before it goes back', async () => {
    const rows = Array.from({ length: 12 }, (_, index) => ({ id: String(index), label: `Row ${index}` }));
    const { press, close } = show(page('rows', () => list('Rows', rows)));
    expect(press.frame()).toContain('Rows · 1 of 12');
    await press('1', '1');
    expect(press.frame()).toContain('Rows · 1 of 1');
    expect(hints(press.frame())).toBe('esc clear');
    await press(KEY.escape);
    expect(press.frame()).toContain('12 of 12');
    expect(close).not.toHaveBeenCalled();
  });

  it('stays on the row that was found when the filter is cleared', async () => {
    const rows = Array.from({ length: 12 }, (_, index) => ({ id: String(index), label: `Row ${index}` }));
    const { press } = show(page('rows', () => list('Rows', rows)));
    await press('7', KEY.escape);
    expect(press.frame()).toContain('> Row 7');
    await press('1', KEY.down, '\x7f');
    expect(press.frame()).toContain('> Row 10');
  });

  it.each(['root', 'close'] as const)('leaves a surface inside another one without closing both: %s', async to => {
    const inner = nested(page('inner', () => list('Inner', [{ id: 'more', label: 'More', open: { verb: 'open',
      page: page('deep', () => list('Deep', [{ id: 'do', label: 'Do it', run: { label: 'do', run: async () => ({ to, notice: 'Done' }) } }])),
    } }])));
    const { press, notify, close } = show(page('outer', () => list('Outer', [
      { id: 'a', label: 'First' }, { id: 'b', label: 'Inside', open: { verb: 'open', page: inner } },
    ])));
    await press(KEY.down, KEY.enter, KEY.enter);
    expect(press.frame()).toContain('Deep');
    await press(KEY.enter);
    expect(notify).toHaveBeenCalledWith('Done');
    expect(press.frame()).toContain(to === 'root' ? 'Inner' : '> Inside');
    expect(close).not.toHaveBeenCalled();
  });

  it('hands other surfaces to the host and says what was done', async () => {
    const surface = { kind: 'todos' } as const;
    const run = (next: Next) => ({ label: 'do', run: async () => next });
    const { press, open, notify, close } = show(page('rows', () => list('Rows', [
      { id: 'a', label: 'Elsewhere', run: run({ to: 'surface', surface }) },
      { id: 'b', label: 'Finish', run: run({ to: 'close', notice: 'Saved' }) },
    ])));
    await press(KEY.enter);
    expect(open).toHaveBeenCalledWith(surface);
    await press(KEY.down, KEY.enter);
    expect(notify).toHaveBeenCalledWith('Saved');
    expect(close).toHaveBeenCalledOnce();
  });
});

describe('reading', () => {
  it('says that it loads only when that takes long, and can be left', async () => {
    const reading = later<Page>();
    const { press, see, close } = show({ subject: 'saved sessions', load: () => reading.promise });
    await settle();
    expect(press.frame()).toBe('');
    await see('Loading saved sessions…');
    await press(KEY.escape);
    expect(close).toHaveBeenCalledOnce();
    reading.resolve(list('Too late', []));
    await settle();
    expect(press.frame()).not.toContain('Too late');
  });

  it('keeps the page before in view until the next one is there', async () => {
    const reading = later<Page>();
    const { press } = show(page('parent', () => list('Parent', [
      { id: 'a', label: 'First', open: { verb: 'open', page: { subject: 'child', load: () => reading.promise } } },
    ])));
    await press(KEY.enter);
    expect(press.frame()).toContain('Parent');
    reading.resolve(list('Child', []));
    await vi.waitFor(() => expect(press.frame()).toContain('Child'));
  });

  it.each([['r', 'r'], ['Enter', KEY.enter]])('says why it failed and reads again on %s', async (_, key) => {
    const load = vi.fn<PageSource['load']>()
      .mockRejectedValueOnce(new Error('Storage offline'))
      .mockResolvedValue(list('Schedules', [], { empty: 'Nothing here.' }));
    const { press, see } = show({ subject: 'scheduled tasks', load });
    await see('Cannot load scheduled tasks');
    expect(press.frame()).toContain('Storage offline');
    expect(hints(press.frame())).toBe('enter retry · esc close');
    await press(key);
    await see('Nothing here.');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('keeps a long reason, Retry and Escape inside a narrow terminal', async () => {
    const { press, see } = show(
      { subject: 'sessions', load: async () => { throw new Error('Long path /directory/ '.repeat(100)); } },
      { columns: 40, rows: 12 },
    );
    await see('esc close');
    expect(press.frame()).toContain('enter retry');
    expect(press.frame()).toContain('Cannot load sessions');
    const lines = press.frame().split('\n');
    expect(lines.length).toBeLessThanOrEqual(12);
    expect(lines.every(line => visibleLength(line) <= 40)).toBe(true);
  });

  it('reads again when the data changes, keeping the row by its identity', async () => {
    let names = ['one', 'two', 'three', 'four'];
    let changed = () => {};
    const stop = vi.fn();
    const { press } = show({
      subject: 'rows',
      load: () => list('Rows', names.map(name => ({ id: name, label: name }))),
      subscribe: listener => { changed = listener; return stop; },
    });
    await press(KEY.down, KEY.down);
    names = ['zero', 'three', 'one', 'four'];
    changed();
    await press();
    expect(press.frame()).toContain('> three');
    // What takes the place of a row that is gone is the one after it.
    names = ['zero', 'four'];
    changed();
    await press();
    expect(press.frame()).toContain('> four');
    await press(KEY.escape);
  });
});

describe('acting', () => {
  it('shows what goes on, holds the keys, and cancels what can be canceled', async () => {
    const { press, see, close, notify } = show(page('server', () => list('Server', [
      { id: 'connect', label: 'Connect', run: { label: 'connect', abortable: true, run: (_, signal) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Aborted')))) } },
      { id: 'other', label: 'Other' },
    ])));
    await press(KEY.enter);
    await see('Connect…');
    expect(hints(press.frame())).toBe('esc cancel');
    await press(KEY.down);
    expect(press.frame()).toContain('> Connect');
    await press(KEY.escape);
    expect(press.frame()).toContain('> Connect');
    expect(press.frame()).not.toContain('Connect…');
    expect(press.frame()).not.toContain('Aborted');
    expect(close).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('leaves what cannot be canceled running and reports it all the same', async () => {
    const saving = later<Next>();
    const { press, close, notify } = show(page('rows', () => list('Rows', [
      { id: 'save', label: 'Save file', run: { label: 'save', run: () => saving.promise } },
    ])));
    await press(KEY.enter, KEY.escape);
    expect(close).toHaveBeenCalledOnce();
    saving.reject(new Error('Disk full'));
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Save file: Disk full', { failed: true }));
  });

  it('claims nothing when the page is gone and there was only a question to come', async () => {
    const reading = later<Next>();
    const { press, notify } = show([page('home', () => list('Home', [])), page('rows', () => list('Rows', [
      { id: 'clear', label: 'Delete all…', run: { label: 'review', run: () => reading.promise } },
    ]))]);
    await press(KEY.enter, KEY.escape);
    reading.resolve({ to: 'page', page: confirm({ question: 'Delete all?', effect: '', verb: 'Delete', run: vi.fn() }) });
    await press();
    expect(press.frame()).toContain('Home');
    expect(notify).not.toHaveBeenCalled();
  });

  it('shows what came out of it, in the conversation when the page is gone', async () => {
    let running = later<Next>();
    const source = page('rows', () => list('Rows', [{ id: 'run', label: 'Run now', run: { label: 'run', run: () => running.promise } }]));
    const { press, see, report } = show([page('home', () => list('Home', [])), source]);
    await press(KEY.enter);
    running.resolve({ to: 'report', markdown: 'Exit code 0' });
    await see('Exit code 0');
    expect(report).not.toHaveBeenCalled();
    running = later();
    await press(KEY.escape, KEY.enter, KEY.escape);
    expect(press.frame()).toContain('Home');
    running.resolve({ to: 'report', markdown: 'Exit code 1' });
    await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith('Exit code 1'));
    expect(press.frame()).toContain('Home');
  });

  it('says why an action failed where it was asked for', async () => {
    const { press, see, notify } = show(page('rows', () => list('Rows', [
      { id: 'a', label: 'Break', run: { label: 'break', run: async () => { throw new Error('It is locked'); } } },
      { id: 'b', label: 'Other' },
    ])));
    await press(KEY.enter);
    await see('It is locked');
    expect(notify).not.toHaveBeenCalled();
    await press(KEY.down);
    expect(press.frame()).not.toContain('It is locked');
  });

  it.each([KEY.enter, KEY.escape])('does nothing when a question is answered with Cancel or Escape', async key => {
    const run = vi.fn();
    const { press, close } = show(confirm({ question: 'Clear this conversation?', effect: 'Its history is deleted.', verb: 'Clear', run }));
    expect(press.frame()).toContain('> Cancel');
    expect(hints(press.frame())).toBe('↑↓ move · enter cancel · esc close');
    await press(key);
    expect(close).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });
});

describe('typing', () => {
  const form = (submit: (value: string) => Promise<Next>, field: Partial<TextField> = {}): Page => ({
    kind: 'form', title: 'Name', layout: 'stack', fields: [{ kind: 'text', id: 'name', label: 'Name', ...field }],
    submit: { label: 'save', run: async values => submit(textOf(values, 'name')) },
  });

  it('needs a value, trims it, and keeps what was typed when it is refused', async () => {
    const submit = vi.fn(async (_: string): Promise<Next> => { throw new Error('Already taken'); });
    const { press, see } = show(page('name', () => form(submit)));
    await press(KEY.enter);
    await see('Enter the name');
    await press('mine ', KEY.enter);
    await see('Already taken');
    expect(submit).toHaveBeenCalledExactlyOnceWith('mine');
    expect(press.frame()).toContain('mine');
    expect(hints(press.frame())).toBe('enter save · esc close');
    await press('2');
    expect(press.frame()).toContain('mine 2');
    expect(press.frame()).not.toContain('Already taken');
  });

  it('says what goes on after Enter', async () => {
    const { press, see } = show(page('name', () => ({
      ...form(async () => ({ to: 'close' })), submit: { label: 'add', progress: 'Connecting', run: () => new Promise<Next>(() => {}) },
    } as Page)));
    await press('mine', KEY.enter);
    await see('Connecting…');
  });

  it('keeps a draft while its surface is open', async () => {
    const { press } = show(page('rows', () => list('Rows', [
      { id: 'add', label: 'Add…', open: { verb: 'write', page: page('name', () => form(async () => ({ to: 'back' }))) } },
    ])));
    await press(KEY.enter, 'half done', KEY.escape, KEY.enter);
    expect(press.frame()).toContain('half done');
    await press(KEY.enter, KEY.enter);
    expect(press.frame()).toContain('Name');
    expect(press.frame()).not.toContain('half done');
  });

  it('goes back through the steps of a form one at a time', async () => {
    const field = (id: string): TextField => ({ kind: 'text', id, label: id });
    const { press, close } = show(page('steps', () => ({
      kind: 'form', title: 'Steps', layout: 'steps', fields: [field('One'), field('Two')],
      submit: { label: 'save', run: async (): Promise<Next> => ({ to: 'close' }) },
    })));
    expect(hints(press.frame())).toContain('esc close');
    await press('first', KEY.enter, 'second');
    expect(hints(press.frame())).toContain('esc back');
    await press(KEY.escape);
    expect(press.frame()).toContain('1 of 2');
    expect(press.frame()).toContain('first');
    await press(KEY.enter);
    expect(press.frame()).toContain('second');
    expect(close).not.toHaveBeenCalled();
  });

  it('asks once before the surface closes with something that was typed', async () => {
    const { press, close } = show(page('rows', () => list('Rows', [
      { id: 'add', label: 'Add…', open: { verb: 'write', page: page('name', () => form(async () => ({ to: 'back' }))) } },
    ])));
    await press(KEY.enter, KEY.escape, KEY.enter, 'half done', KEY.escape);
    expect(press.frame()).toContain('Rows');
    await press(KEY.escape);
    expect(press.frame()).toContain('Discard what you entered?');
    expect(press.frame()).toContain('"Name" is not saved.');
    // Cancel is selected, and nothing is lost.
    await press(KEY.enter, KEY.enter);
    expect(press.frame()).toContain('half done');
    expect(close).not.toHaveBeenCalled();
    await press(KEY.escape, KEY.escape, KEY.down, KEY.enter);
    expect(close).toHaveBeenCalledOnce();
  });

  it('closes without a question when what was typed is what was there', async () => {
    const { press, close } = show(page('name', () => form(async () => ({ to: 'close' }), { initial: 'mine' })));
    await press('x', '\x7f', KEY.escape);
    expect(close).toHaveBeenCalledOnce();
  });

  it('says what closing means when the page that started it knows', async () => {
    let asks = true;
    const { press, close } = show({ ...page('name', () => form(async () => ({ to: 'close' }))),
      leaving: () => asks ? { question: 'Leave setup?', effect: 'Nothing can answer yet.', verb: 'Leave' } : undefined });
    await press(KEY.escape);
    expect(press.frame()).toContain('Leave setup?');
    await press(KEY.escape);
    expect(press.frame()).toContain('Name');
    expect(close).not.toHaveBeenCalled();
    asks = false;
    await press(KEY.escape);
    expect(close).toHaveBeenCalledOnce();
  });

  it('wraps what is wider than the surface where the surface ends', async () => {
    const value = Array.from({ length: 60 }, (_, index) => String.fromCharCode(65 + index % 26)).join('');
    const { press } = show(page('name', () => form(async () => ({ to: 'close' }))), { columns: 44, rows: 16 });
    await press(value);
    // The terminal, less the padding of the root and of the surface on both sides, and the margin of the field.
    const typed = press.frame().split('\n').map(line => line.trim()).filter(line => /^[A-Z]+$/.test(line));
    expect(typed).toEqual([value.slice(0, 39), value.slice(39)]);
  });

  it('never shows a secret', async () => {
    const submit = vi.fn(async (): Promise<Next> => ({ to: 'close' }));
    const { press } = show(page('key', () => form(submit, { secret: true })));
    for (const key of ['private-token', KEY.left, KEY.enter]) {
      await press(key);
      expect(press.frame()).not.toContain('private-token');
    }
    expect(submit).toHaveBeenCalledWith('private-token');
  });
});

describe('reports', () => {
  it('scroll to their last line and are not mistaken for an error', async () => {
    const text = `Error: example from a manual\n${'detail\n'.repeat(40)}Last line`;
    const { press } = show(page('manual', () => ({ kind: 'report', title: 'Manual', body: { text } })), { columns: 60, rows: 15 });
    expect(press.frame()).toContain('Error: example from a manual');
    for (let count = 0; count < 7; count++) await press(KEY.pageDown);
    expect(press.frame()).toContain('Last line');
    expect(press.frame()).toContain('Manual');
  });

  it('give their body the blank rows that a short terminal has no room for', () => {
    const review = page('review', () => ({
      kind: 'report', title: 'Rewind', body: { text: Array.from({ length: 20 }, (_, at) => `Line ${at + 1}`).join('\n') },
      rows: [{ id: 'all', label: 'Rewind and undo', detail: 'Deletes notes.txt.' }, { id: 'only', label: 'Rewind only', detail: 'Files stay.' }],
    }));
    const between = (rows: number) => {
      const lines = show(review, { columns: 44, rows }).press.frame().split('\n');
      const at = (text: string) => lines.findIndex(line => line.includes(text));
      return at('Deletes notes.txt.') - at('Rewind only') - 1;
    };
    expect(between(16)).toBe(0);
    expect(between(24)).toBe(1);
  });

  it('wrap a fact beside its label, and end one that is far too long with an ellipsis', () => {
    const value = 'stdio · auto-start · does not ask before use';
    const { press } = show(page('server', () => ({ kind: 'list', title: 'files', rows: [], actions: [{ id: 'a', label: 'Connect' }],
      facts: [{ label: 'From profile', value }, { label: 'Error', value: 'word '.repeat(200) }] })), { columns: 44, rows: 16 });
    const lines = press.frame().split('\n').map(line => line.trim());
    expect(lines).toContain('From profile  stdio · auto-start · does');
    expect(lines).toContain('not ask before use');
    expect(press.frame()).toContain('…');
    expect(press.frame()).toContain('> Connect');
  });

  it('drop control characters from what they show', () => {
    const { press } = show(page('notes', () => ({
      kind: 'report', title: 'Notes\x1b[2J', facts: [{ label: 'Path', value: '/a\x1b]0;title\x07b' }], body: { text: 'one\x1b[31mtwo' },
    })));
    expect(press.frame()).toContain('onetwo');
    expect(press.frame()).toContain('Path  /ab');
  });

  it.each([{ columns: 40, rows: 12 }, { columns: 80, rows: 24 }])(
    'keep the choices in view while every line of a change can be read at $columns×$rows', async geometry => {
      const { press } = show(confirm({
        question: 'Undo the change to notes.txt?',
        effect: 'The file will be deleted.',
        verb: 'Undo',
        details: { diffs: [
          { path: '/tmp/very-long-fixture-directory-name/complete-filename-FIRST.txt',
            before: Array.from({ length: 25 }, (_, index) => `REMOVED-${index}`).join('\n'), after: '' },
          { path: '/tmp/another-very-long-fixture-directory-name/complete-filename-SECOND.txt', before: '', after: 'LAST-RESTORED-LINE' },
        ] },
        run: async () => ({ to: 'close' }),
      }), geometry);
      const seen: string[] = [];
      for (let count = 0; count < 40; count++) {
        const frame = press.frame();
        seen.push(frame);
        for (const text of ['Undo the change', 'Cancel', 'esc close']) expect(frame).toContain(text);
        expect(frame).toMatch(/^ +(> )? *Undo$/m);
        expect(frame.split('\n').length).toBeLessThanOrEqual(geometry.rows);
        await press(KEY.pageDown);
      }
      const all = seen.join('\n');
      for (const text of ['REMOVED-0', 'REMOVED-24', 'LAST-RESTORED-LINE', 'SECOND.txt']) expect(all).toContain(text);
    }, 20_000);
});

it('wraps text without starting a line with a space', async () => {
  const { press } = show(page('report', () => ({
    kind: 'report', title: 'Report', text: `${'a'.repeat(30)} bbbbbbb ${'c'.repeat(20)}`, body: { text: `${'d'.repeat(30)} eeeeeee ${'f'.repeat(20)}` },
  })), { columns: 42, rows: 24 });
  for (const word of ['c', 'f']) {
    const line = press.frame().split('\n').find(row => row.includes(word.repeat(20)))!;
    expect(line.indexOf(word)).toBe(press.frame().split('\n').find(row => row.includes('Report'))!.indexOf('Report'));
  }
});

it('uses the space of the terminal and no more', async () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({ id: String(index), label: `Session ${index} ${'界'.repeat(80)}`, meta: '5 messages', detail: 'x '.repeat(300) }));
  const source = page('sessions', () => list('Resume session', rows));
  const tall = show(source, { columns: 100, rows: 34 });
  await tall.see('Resume session · 1 of 40');
  expect(tall.press.frame().match(/Session \d/g)!.length).toBeGreaterThan(20);
  const short = show(source, { columns: 40, rows: 12 });
  await short.press(end);
  await short.see('40 of 40');
  const lines = short.press.frame().split('\n');
  expect(lines.length).toBeLessThanOrEqual(12);
  expect(lines.every(line => visibleLength(line) <= 40)).toBe(true);
  // A short list is as short as it can be.
  const few = show(page('models', () => list('Models', rows.slice(0, 2).map(({ id }) => ({ id, label: `Model ${id}` })))));
  expect(few.press.frame().split('\n').filter(line => line.trim())).toHaveLength(5);
});

describe('typing before the page is there', () => {
  it('goes to the filter once the list has been read', async () => {
    const { promise, resolve } = later<Page>();
    const { press, see } = show(page('sessions', () => promise));
    await press('wrong', '\x15', 'log', 'inx', '\x7f');
    resolve(list('Sessions', Array.from({ length: 12 }, (_, at) => ({ id: String(at), label: at === 7 ? 'Fix login' : `Row ${at}` }))));
    await see('Filter login');
    expect(press.frame()).toContain('> Fix login');
  });

  it('goes to the first field of a form', async () => {
    const { promise, resolve } = later<Page>();
    const { press, see } = show(page('form', () => promise));
    await press('Notes');
    resolve({ kind: 'form', title: 'Edit', layout: 'stack', fields: [{ kind: 'text', id: 'name', label: 'Name', initial: 'My ' }], submit: { label: 'save', run: async () => ({ to: 'close' }) } });
    await see('My Notes');
  });
});

it('shows what is said about each thing beside its name, below a heading', async () => {
  const sections = [
    { title: 'Writing a prompt', rows: [{ label: 'enter', value: 'Send the message. While Ally works it is queued.' }, { label: 'shift+tab', value: 'Mode' }] },
    { title: 'Lists', rows: [{ label: 'esc', value: 'Back' }] },
  ];
  const { press } = show(page('keys', () => ({ kind: 'report', title: 'Keys', body: { sections } })), { columns: 44, rows: 24 });
  await settle();
  const lines = press.frame().split('\n').map(line => line.trimEnd());
  const at = (text: string) => lines.findIndex(line => line.includes(text));
  const column = lines[at('Send the')]!.indexOf('Send');
  expect(lines[at('shift+tab')]!.indexOf('Mode')).toBe(column);
  expect(lines[at('esc  ')]!.indexOf('Back')).toBe(column);
  // What wraps stays in its column.
  expect(lines[at('Send the') + 1]!.search(/\S/)).toBe(column);
  expect(lines[at('Lists') - 1]).toBe('');
});

it('keeps the actions out of the count and in view, and says when there is nothing else', async () => {
  const actions = [{ id: 'new', label: 'New prompt…' }];
  const rows = Array.from({ length: 17 }, (_, at) => ({ id: String(at), label: `Prompt ${at}` }));
  const { press } = show(page('prompts', () => list('Prompt library', rows, { actions, empty: 'No saved prompts yet.' })), { columns: 44, rows: 16 });
  await settle();
  expect(press.frame()).toContain('Prompt library · 1 of 17');
  expect(press.frame()).toContain('New prompt…');
  expect(press.frame()).not.toContain('No saved prompts');
  const none = show(page('prompts', () => list('Prompt library', [], { actions, empty: 'No saved prompts yet.' })));
  await settle();
  expect(none.press.frame()).toMatch(/No saved prompts yet\.\n\n *> New prompt…/);
});
