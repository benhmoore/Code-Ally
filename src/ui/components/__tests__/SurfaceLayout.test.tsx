import React from 'react';
import { EventEmitter } from 'events';
import { Text } from 'ink';
import { KEY, mountSurface, render, settle } from './helpers/keys.js';
import { describe, expect, test } from 'vitest';
import { InteractiveSurface } from '../InteractiveSurface.js';
import { footerHints } from '../../keys/KeyHints.js';
import { SelectionIndicator } from '../SelectionIndicator.js';

class FakeStdout extends EventEmitter {
  public frames: string[] = [];
  public columns: number;
  public rows: number;

  constructor(columns = 80, rows = 24) {
    super();
    this.columns = columns;
    this.rows = rows;
  }

  write = (frame: string): boolean => {
    this.frames.push(frame);
    return true;
  };
}

const stripAnsi = (value: string): string => value.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

function renderFrame(node: React.ReactElement, columns = 80, rows = 24): string[] {
  const stdout = new FakeStdout(columns, rows);
  const instance = render(node, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  instance.unmount();
  const frame = stdout.frames.findLast(candidate => stripAnsi(candidate).trim().length > 0) ?? '';
  return stripAnsi(frame).split('\n');
}

const HINTS = footerHints('surface', { enter: 'create', leave: 'cancel' });
const lines = (count: number) => Array.from({ length: count }, (_, index) => <Text key={index}>LINE {index + 1}</Text>);

describe('compact interactive surfaces', () => {
  test('a long summary can be read with its title and actions in view', async () => {
    const press = mountSurface(<InteractiveSurface title="Confirm agent" hints={HINTS}>
      <Text>SUMMARY NAME</Text>
      {Array.from({ length: 30 }, (_, index) => <Text key={index}>DETAIL {index}</Text>)}
      <SelectionIndicator isSelected>Create Agent</SelectionIndicator>
    </InteractiveSurface>, { columns: 40, rows: 12 });
    await settle();
    expect(press.frame()).toContain('Create Agent');
    for (let index = 0; index < 8; index++) await press(KEY.pageUp);
    expect(press.frame()).toContain('SUMMARY NAME');
    expect(press.frame()).toContain('Confirm agent');
    expect(press.frame()).toContain('enter create · esc cancel');
    expect(press.frame().split('\n').length).toBeLessThanOrEqual(12);
  });

  test('long titles and metadata share one bounded row on narrow terminals', () => {
    const shown = renderFrame(
      <InteractiveSurface title="A very long surface title that needs truncation" meta={['20 of 100']} hints={HINTS}>
        <Text>Content</Text>
      </InteractiveSurface>, 40, 12
    );
    expect(shown.filter(line => line.trim())).toHaveLength(3);
    expect(shown.every(line => line.length <= 40)).toBe(true);
    expect(shown.join('\n')).toContain('Content');
  });

  test('a long title takes a second row where there is room, and the metadata follows it', () => {
    const shown = renderFrame(
      <InteractiveSurface title='Install "release-notes" from ally-examples?' meta={['2 of 20']} hints={HINTS}><Text>Content</Text></InteractiveSurface>, 44, 24
    ).map(line => line.trim());
    expect(shown.join(' ')).toContain('Install "release-notes" from ally-examples? · 2 of 20');
  });

  test('what is beside the title is left out from the end as a whole, never cut', () => {
    const title = (columns: number, rows: number, text = 'Permission · write') => renderFrame(
      <InteractiveSurface title={text} meta={['explore', '3 waiting', 'tab next']} hints={HINTS}><Text>Content</Text></InteractiveSurface>, columns, rows
    ).map(line => line.trim()).filter(line => line && !line.startsWith('─')).slice(0, -2);
    expect(title(60, 24)).toEqual(['Permission · write · explore · 3 waiting · tab next']);
    expect(title(44, 24)).toEqual(['Permission · write · explore · 3 waiting']);
    expect(title(32, 24)).toEqual(['Permission · write · explore']);
    // The first of them gets a row of its own before it goes.
    expect(title(24, 24)).toEqual(['Permission · write', 'explore · 3 waiting']);
    expect(title(24, 12)).toEqual(['Permission · write']);
  });

  test('says where the reader is and which keys move, and takes them', async () => {
    const press = mountSurface(<InteractiveSurface title="Changes" hints={HINTS}>{lines(40)}</InteractiveSurface>, { columns: 100, rows: 24 });
    const position = () => /(\d+)–(\d+) of 40 · (.*)/.exec(press.frame())!.slice(1).map(value => value.trim());
    await settle();
    const [, page] = position();
    expect(position()).toEqual(['1', page, '↑↓ scroll · pgup/pgdn page · home/end top/bottom']);
    await press(KEY.down);
    expect(position().slice(0, 2)).toEqual(['2', String(Number(page) + 1)]);
    await press(KEY.pageDown);
    expect(position()[0]).toBe(String(2 + Number(page)));
    await press('\x1b[F');
    expect(press.frame()).toContain('LINE 40');
    expect(position()[1]).toBe('40');
    await press('\x1b[H');
    expect(position()[0]).toBe('1');
  });

  test('leaves the arrows to the choices, and says nothing where everything fits', async () => {
    const surface = (count: number) => (
      <InteractiveSurface title="Changes" hints={HINTS} choices={<Text>Cancel</Text>}>{lines(count)}</InteractiveSurface>
    );
    const press = mountSurface(surface(40), { columns: 100, rows: 24 });
    await press(KEY.down);
    expect(press.frame()).toContain('1–');
    expect(press.frame()).toMatch(/of 40 · pgup\/pgdn scroll · home\/end/);
    expect(press.frame().split('\n').length).toBeLessThanOrEqual(24);
    const short = mountSurface(surface(3), { columns: 100, rows: 24 });
    await short();
    expect(short.frame()).not.toMatch(/ of 3|scroll/);
  });

  test('has one blank row between the head and the body, until the rows are needed', () => {
    const shown = (rows: number) => renderFrame(
      <InteractiveSurface title="Delete it?" head={<Text>For good.</Text>} hints={HINTS} choices={<Text>Cancel</Text>}><Text>Body</Text></InteractiveSurface>,
      60, rows
    ).map(line => line.trim()).filter(line => !line.startsWith('─'));
    expect(shown(24).slice(0, 7)).toEqual(['Delete it?', 'For good.', '', 'Body', '', 'Cancel', '']);
    expect(shown(16).slice(0, 4)).toEqual(['Delete it?', 'For good.', 'Body', 'Cancel']);
  });
});
