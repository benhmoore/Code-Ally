import React from 'react';
import { EventEmitter } from 'events';
import { Text } from 'ink';
import { render } from './helpers/keys.js';
import { describe, expect, test } from 'vitest';
import { InteractiveSurface } from '../InteractiveSurface.js';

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
