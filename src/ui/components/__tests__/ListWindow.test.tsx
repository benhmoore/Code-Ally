import React from 'react';
import { Text } from 'ink';
import { expect, it } from 'vitest';
import { mount } from './helpers/keys.js';
import { useListWindow, WindowedList } from '../ListWindow.js';

function List({ count, room, selected }: { count: number; room: number; selected: number }) {
  const view = useListWindow({ count, room, selected });
  return <WindowedList window={view}>
    {Array.from({ length: count }, (_, row) => <Text key={row}>{row === selected ? '> ' : '  '}{row}</Text>).slice(view.start, view.end)}
  </WindowedList>;
}

it.each([[9, 4], [9, 5], [9, 8], [30, 10], [6, 3]])('goes through %i rows in %i lines one line at a time, counting the others', async (count, room) => {
  const press = mount(<List count={count} room={room} selected={0}/>);
  const lines = () => press.frame().split('\n').map(line => line.trimEnd());
  const there = Array.from({ length: count }, (_, row) => row);
  let before = lines();
  for (const selected of [...there, ...there.reverse()]) {
    press.rerender(<List count={count} room={room} selected={selected}/>);
    await press();
    const now = lines();
    expect(now).toHaveLength(room);
    expect(now).toContain(`> ${selected}`);
    const shown = now.filter(line => !line.includes('more')).map(line => Number(line.slice(2)));
    expect(now[0]).toEqual(shown[0] ? `↑ ${shown[0]} more` : expect.stringMatching(/ 0$/));
    expect(now.at(-1)).toEqual(shown.at(-1)! < count - 1 ? `↓ ${count - 1 - shown.at(-1)!} more` : expect.stringMatching(new RegExp(` ${count - 1}$`)));
    // Rows that stay in view move by one line at most.
    const place = (frame: string[], row: number) => frame.findIndex(line => line.slice(2) === String(row));
    for (const row of shown) {
      if (place(before, row) >= 0) expect(Math.abs(place(before, row) - place(now, row))).toBeLessThanOrEqual(1);
    }
    before = now;
  }
});

it('shows only rows where there is no line to spare, and all of a list that fits', async () => {
  const press = mount(<List count={9} room={2} selected={5}/>);
  await press();
  expect(press.frame().trimEnd()).toBe('  4\n> 5');
  press.rerender(<List count={3} room={8} selected={0}/>);
  await press();
  expect(press.frame().trimEnd()).toBe('> 0\n  1\n  2');
});
