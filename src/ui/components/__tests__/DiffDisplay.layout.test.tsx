import React from 'react';
import { EventEmitter } from 'node:events';
import { Box, render, renderToString } from 'ink';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { combineFileDiffs, createUnifiedDiff } from '@utils/diffUtils.js';
import { stripAnsi } from '@utils/terminalText.js';
import { boundToolCalls } from '../../../services/conversationBounds.js';
import { DiffDisplay, DiffList } from '../DiffDisplay.js';

class FakeStdout extends EventEmitter {
  public readonly frames: string[] = [];
  columns = 160;
  rows = 40;
  isTTY = true;
  write = (frame: string): boolean => { this.frames.push(frame); return true; };
}

const mounted: Array<{ unmount: () => void }> = [];

afterEach(() => {
  for (const instance of mounted.splice(0)) instance.unmount();
});

const oldContent = 'const answer = 41;\nconst label = "old";\n';
const newContent = 'const answer = 42;\nconst label = "new";\nconst extra = true;\n';

const renderDiff = async (layout: 'unified' | 'side-by-side', width: number): Promise<string[]> => {
  const stdout = new FakeStdout();
  stdout.columns = width;
  const instance = render(
    <Box width={width}>
      <DiffDisplay oldContent={oldContent} newContent={newContent} filePath="answer.ts" layout={layout} syntaxHighlight={false} />
    </Box>,
    { stdout: stdout as unknown as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false }
  );
  mounted.push(instance);
  await vi.waitFor(() => expect(stdout.frames.length).toBeGreaterThan(0));
  return stripAnsi(stdout.frames.at(-1) ?? '').split('\n');
};

describe('DiffDisplay layout', () => {
  it('puts a removed line and its replacement on one row side by side', async () => {
    const lines = await renderDiff('side-by-side', 160);
    const row = lines.find((line) => line.includes('const answer = 41;'));

    expect(row).toBeDefined();
    expect(row).toContain('const answer = 42;');
    expect(row).toMatch(/-\s+const answer = 41;.*│.*\+\s+const answer = 42;/);
    expect(lines.find((line) => line.includes('const extra = true;'))).not.toContain('const label');
  });

  it('keeps removed and added lines on separate rows in unified layout', async () => {
    const lines = await renderDiff('unified', 160);
    const removed = lines.find((line) => line.includes('const answer = 41;'));

    expect(removed).toBeDefined();
    expect(removed).not.toContain('const answer = 42;');
  });
});

it.each([40, 60, 120])('shows changed suffixes in scrollable review diffs at %i columns', width => {
  const prefix = 'export const label = opts => opts.label ';
  const files = [{ path: 'options.js', before: prefix + '|| OLD_VALUE;\n', after: prefix + '=== undefined ? NEW_VALUE : opts.label;\n' }];
  for (const layout of ['auto', 'side-by-side', 'unified'] as const) {
    const text = stripAnsi(renderToString(
      <Box width={width}><DiffList files={files} layout={layout} syntaxHighlight={false} width={width - 2}/></Box>,
      { columns: width },
    ));
    expect(text).toContain('OLD_VALUE');
    expect(text).toContain('NEW_VALUE');
    expect(text).not.toContain('…');
  }
});

it('continues a long line below itself in its own column', () => {
  const newLine = 'const label = "a label that is far too long for one half of the view";';
  const lines = stripAnsi(renderToString(<Box width={100}>
    <DiffDisplay oldContent={'const label = "old";\n'} newContent={`${newLine}\n`} filePath="answer.ts" layout="side-by-side" syntaxHighlight={false} wrapLines />
  </Box>, { columns: 100 })).split('\n').slice(1).filter(line => line.trim());
  expect(lines.length).toBeGreaterThan(1);
  const separator = lines[0]!.indexOf('│', lines[0]!.indexOf('old'));
  for (const line of lines) expect(line[separator]).toBe('│');
  expect(lines.map(line => line.slice(separator + 1).replace(/^[\s\d]*│ [+ ] /, '').trim()).join(' ')).toBe(newLine);
});

it('renders a change after the old preview cutoff with the original line number', () => {
  const prefix = 'unchanged\n'.repeat(8000);
  const [call] = boundToolCalls([{
    id: 'edit', toolName: 'apply-patch', status: 'success', startTime: 1, arguments: {},
    diffPreview: { filePath: 'registry.ts', operationType: 'apply-patch',
      oldContent: prefix + 'old\n', newContent: prefix + 'replacement\n' },
  }]);
  const text = stripAnsi(renderToString(<DiffDisplay {...call!.diffPreview!}/>));
  expect(text).toContain('registry.ts');
  expect(text).toContain('1 addition');
  expect(text).toMatch(/8001.*replacement/);
  expect(text).not.toMatch(/content omitted|no changes/);
});

it('reports oversized previews honestly and suppresses empty diffs', () => {
  const props = { oldContent: '', newContent: '', filePath: 'file.ts' };
  expect(renderToString(<DiffDisplay {...props}/>)).toBe('');
  expect(renderToString(<DiffDisplay {...props} tooLarge/>)).toContain('Diff too large to preview');
});

it('keeps a heading for each file of a combined diff', () => {
  const patch = combineFileDiffs([
    { label: 'a.txt', diff: createUnifiedDiff('one\n', 'ONE\n', 'a.txt') },
    { label: 'b.txt', diff: createUnifiedDiff('two\n', 'TWO\n', 'b.txt') },
  ]);
  const shown = stripAnsi(renderToString(<DiffDisplay oldContent="" newContent="" filePath="a.txt" patch={patch} fileCount={2}/>));
  expect(shown).toContain('2 files');
  expect(shown).toMatch(/a\.txt[\s\S]*ONE[\s\S]*b\.txt[\s\S]*TWO/);
});
