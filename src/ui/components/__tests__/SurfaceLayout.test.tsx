import React from 'react';
import { EventEmitter } from 'events';
import { Text } from 'ink';
import { KEY, mountSurface, render, settle } from './helpers/keys.js';
import { describe, expect, test } from 'vitest';
import { InteractiveSurface } from '../InteractiveSurface.js';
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

describe('compact interactive surfaces', () => {
  test('a long summary can be read with its title and actions in view', async () => {
    const press = mountSurface(<InteractiveSurface scrollable title="Confirm agent" footer={<Text>enter create · esc cancel</Text>}>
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
    const lines = renderFrame(
      <InteractiveSurface title="A very long surface title that needs truncation" meta="20 of 100">
        <Text>Content</Text>
      </InteractiveSurface>, 40, 12
    );
    expect(lines.filter(line => line.trim())).toHaveLength(3);
    expect(lines.every(line => line.length <= 40)).toBe(true);
    expect(lines.join('\n')).toContain('Content');
  });
});
