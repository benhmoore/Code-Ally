import React, { useState } from 'react';
import { Text } from 'ink';
import { describe, expect, it, vi } from 'vitest';
import { visibleLength } from '@utils/terminalText.js';
import { mount, KEY } from '../../components/__tests__/helpers/keys.js';
import { deriveWidths, TerminalContext } from '../../contexts/TerminalContext.js';
import type { Row } from '../page.js';
import { filterRows, selectedRow } from '../rows.js';
import { SelectList } from '../SelectList.js';

const clicks = vi.hoisted(() => ({ rows: [] as Array<(() => void) | undefined> }));
vi.mock('../../contexts/PointerContext.js', () => ({
  useClickable: (_ref: unknown, handler?: () => void) => { clicks.rows.push(handler); },
}));

const many = (count: number): Row[] => Array.from({ length: count }, (_, index) => ({ id: String(index), label: `Row ${index}` }));

function Harness({ rows, height = 10, columns = 80, filterable = false, onActivate = () => {}, onMove }: {
  rows: readonly Row[]; height?: number; columns?: number; filterable?: boolean;
  onActivate?(row: Row): void; onMove?(id: string): void;
}) {
  const [chosen, choose] = useState<string>();
  const [filter, setFilter] = useState('');
  const visible = filterRows(rows, filter);
  const selected = selectedRow(visible, chosen);
  return (
    <TerminalContext.Provider value={deriveWidths(columns, 30)}>
      <SelectList rows={visible} every={rows} selected={selected} height={height} filter={filterable ? filter : undefined}
        onSelect={id => { choose(id); onMove?.(id); }} onActivate={onActivate} onFilter={setFilter}/>
    </TerminalContext.Provider>
  );
}
const selectedLine = (frame: string) => frame.split('\n').find(line => line.trimStart().startsWith('>'))?.trim();

describe('moving', () => {
  it('stops at both ends', async () => {
    const press = mount(<Harness rows={many(3)}/>);
    await press(KEY.up);
    expect(selectedLine(press.frame())).toBe('> Row 0');
    await press(KEY.down, KEY.down, KEY.down, KEY.down);
    expect(selectedLine(press.frame())).toBe('> Row 2');
  });

  it('pages by what fits and goes to the first and last row', async () => {
    const press = mount(<Harness rows={many(30)} height={10}/>);
    await press(KEY.pageDown);
    expect(selectedLine(press.frame())).toBe('> Row 9');
    await press('\x1b[F');
    expect(selectedLine(press.frame())).toBe('> Row 29');
    expect(press.frame()).toContain('↑ 21 more');
    await press(KEY.pageUp);
    expect(selectedLine(press.frame())).toBe('> Row 20');
    await press('\x1b[H');
    expect(selectedLine(press.frame())).toBe('> Row 0');
    expect(press.frame()).toContain('↓ 21 more');
  });

  it('skips rows that cannot be used and says why', async () => {
    const onActivate = vi.fn();
    const rows: Row[] = [
      { id: 'a', label: 'First', unavailable: 'offline' },
      { id: 'b', label: 'Second' },
      { id: 'c', label: 'Third', unavailable: 'stopping' },
      { id: 'd', label: 'Fourth' },
    ];
    const press = mount(<Harness rows={rows} onActivate={onActivate}/>);
    expect(selectedLine(press.frame())).toBe('> Second');
    expect(press.frame()).toContain('First · offline');
    await press(KEY.up);
    expect(selectedLine(press.frame())).toBe('> Second');
    await press(KEY.down);
    expect(selectedLine(press.frame())).toBe('> Fourth');
    await press(KEY.enter);
    expect(onActivate).toHaveBeenCalledExactlyOnceWith(rows[3]);
  });
});

it('follows the selection through a resize without leaving empty rows', async () => {
  const press = mount(<Harness rows={many(30)} height={20}/>);
  await press('\x1b[F', KEY.up);
  press.rerender(<Harness rows={many(30)} height={8}/>);
  await press();
  expect(selectedLine(press.frame())).toBe('> Row 28');
  press.rerender(<Harness rows={many(30)} height={32}/>);
  await press();
  expect(press.frame()).toContain('Row 0');
  expect(press.frame()).toContain('Row 29');
  expect(press.frame()).not.toContain('more');
});

describe('filtering', () => {
  const rows: Row[] = [
    { id: 'a', label: 'Fix login', meta: '3 messages' },
    { id: 'b', label: 'Port the parser', meta: '9 messages', detail: 'finish the login form' },
    { id: 'c', label: 'Update docs', current: true },
  ];

  it('matches every word anywhere in a row, whatever the case', () => {
    const ids = (filter: string) => filterRows(rows, filter).map(({ id }) => id);
    expect(ids('LOGIN')).toEqual(['a', 'b']);
    expect(ids('login port')).toEqual(['b']);
    expect(ids('current')).toEqual(['c']);
    expect(ids('  ')).toEqual(['a', 'b', 'c']);
    expect(ids('nothing')).toEqual([]);
  });

  it('narrows as it is typed or pasted, selects a match, and widens on backspace', async () => {
    const press = mount(<Harness rows={rows} filterable/>);
    expect(press.frame()).toContain('Type to filter');
    await press(' ');
    expect(press.frame()).toContain('Type to filter');
    await press('d', 'o');
    expect(press.frame()).toContain('Filter do');
    expect(selectedLine(press.frame())).toContain('Update docs');
    expect(press.frame()).not.toContain('Fix login');
    await press(KEY.paste('zz\nq'));
    expect(press.frame()).toContain('Nothing matches “dozz q”');
    await press(...Array.from({ length: 6 }, () => '\x7f'));
    expect(press.frame()).toContain('Type to filter');
    expect(press.frame()).toContain('Fix login');
  });
});

it('keeps its height while it is filtered, so that nothing around it moves', async () => {
  const rows = many(30).map(row => ({ ...row, detail: `About ${row.label}` }));
  const press = mount(<><Harness filterable rows={rows} height={12}/><Text>BELOW</Text></>);
  await press();
  const below = () => press.frame().split('\n').findIndex(line => line.includes('BELOW'));
  const before = below();
  await press('29');
  expect(press.frame()).toContain('Row 29');
  expect(press.frame()).toContain('About Row 29');
  expect(below()).toBe(before);
  await press('x');
  expect(press.frame()).toContain('Nothing matches');
  expect(below()).toBe(before);
});

it('keeps a row to one line, giving the label most of it', () => {
  const press = mount(
    <Harness columns={40} rows={[{ id: 'a', label: 'A very long label '.repeat(5), meta: 'and as much beside it '.repeat(5), detail: '界'.repeat(200) }]}/>,
    { columns: 40, rows: 12 },
  );
  const lines = press.frame().split('\n').filter(line => line.trim());
  expect(lines.every(line => visibleLength(line) <= 40)).toBe(true);
  expect(selectedLine(press.frame())).toMatch(/^> A very long label.*…/);
  expect(lines).toHaveLength(3);
});

it('gives details the rows they need, and always says that it filters', async () => {
  const rows = many(3).map((row, index) => ({ ...row, detail: `Detail ${index}` }));
  const press = mount(<Harness rows={rows} filterable columns={40}/>, { columns: 40, rows: 12 });
  expect(press.frame().trimEnd().split('\n')).toHaveLength(5);
  expect(press.frame()).toMatch(/Detail 0 *$/);
  await press(`${'nothing '.repeat(10)}end`);
  expect(press.frame()).toMatch(/Filter ….*end/);
});

it('does on a click what Enter does, for the row under the pointer', async () => {
  const onActivate = vi.fn();
  const rows = many(30);
  const press = mount(<Harness rows={rows} height={8} onActivate={onActivate}/>);
  await press('\x1b[F');
  clicks.rows.at(-1)!();
  expect(onActivate).toHaveBeenCalledExactlyOnceWith(rows[29]);
});
