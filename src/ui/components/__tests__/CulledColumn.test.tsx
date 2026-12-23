import React from 'react';
import { Box, Text, render } from 'ink';
import { afterEach, describe, expect, it } from 'vitest';
import { CulledColumn, FollowingLatest, culledPrefix } from '../CulledColumn.js';
import { MarkdownText } from '../../transcript/markdown/blocks.js';
import { TerminalContext, deriveWidths } from '../../contexts/TerminalContext.js';
import { TerminalScreen } from './helpers/TerminalScreen.js';

describe('culledPrefix', () => {
  it('counts only items with a full distance of rows after them', () => {
    expect(culledPrefix([3, 2, 4, 1], 5)).toEqual({ count: 2, rows: 5 });
    expect(culledPrefix([3, 2, 4, 1], 6)).toEqual({ count: 1, rows: 3 });
    expect(culledPrefix([3, 2, 4, 1], Infinity)).toEqual({ count: 0, rows: 0 });
    expect(culledPrefix([], 5)).toEqual({ count: 0, rows: 0 });
  });

  it('treats unknown heights as zero rows and never skips over them', () => {
    expect(culledPrefix([3, 5, undefined], 5)).toEqual({ count: 1, rows: 3 });
    expect(culledPrefix([undefined, 3, 5], 5)).toEqual({ count: 0, rows: 0 });
  });
});

const ROWS = 12;
const mounted: Array<() => void> = [];
afterEach(() => mounted.splice(0).forEach(unmount => unmount()));

/** The bottom of a bottom-anchored column, as the transcript draws it. */
async function bottomOf(content: React.ReactNode, following: boolean, columns = 40): Promise<string[]> {
  const screen = new TerminalScreen(columns, ROWS);
  const app = render(<TerminalContext.Provider value={deriveWidths(columns, ROWS)}>
    <FollowingLatest.Provider value={following}>
      <Box height={ROWS - 1} width={columns} flexDirection="column" justifyContent="flex-end" overflow="hidden">
        <Box flexDirection="column" flexShrink={0}>{content}</Box>
      </Box>
    </FollowingLatest.Provider>
  </TerminalContext.Provider>, { stdout: screen as unknown as NodeJS.WriteStream, interactive: true, patchConsole: false, exitOnCtrlC: false });
  mounted.push(() => app.unmount());
  await new Promise(resolve => setTimeout(resolve, 120));
  return screen.screen;
}

describe('CulledColumn', () => {
  it('mounts only reachable items while following and all of them otherwise', async () => {
    const items = Array.from({ length: 60 }, (_, id) => ({ id }));
    for (const following of [true, false]) {
      let last: number[] = [];
      const column = <CulledColumn items={items} width={40} render={({ id }) => {
        if (id === items.length - 1) last = [...last, id];
        return <Probe id={id}/>;
      }}/>;
      live.clear();
      const rows = await bottomOf(column, following);
      expect(rows.join('\n')).toContain('row 59');
      expect(last.length).toBeGreaterThan(0);
      expect(live.size).toBe(following ? ROWS : 60);
      mounted.splice(0).forEach(unmount => unmount());
    }
  });

  it.each([
    ['prose', Array.from({ length: 40 }, (_, index) => `Paragraph ${index} that is long enough to wrap here.`).join('\n\n')],
    ['code', ['```ts', ...Array.from({ length: 80 }, (_, index) => `const value${index} = ${'x'.repeat(index % 50)};`), '```'].join('\n')],
    ['mixed', Array.from({ length: 12 }, (_, index) => `## H${index}\n\n- a\n- b\n\n\`\`\`sh\necho ${index}\n\`\`\``).join('\n\n')],
  ])('draws the same screen for long %s with and without culling', async (_name, content) => {
    const view = <MarkdownText content={content} width={40}/>;
    const culled = await bottomOf(view, true);
    expect(culled.join('').trim()).not.toBe('');
    expect(culled).toEqual(await bottomOf(view, false));
  });
});

const live = new Set<number>();
function Probe({ id }: { id: number }) {
  React.useEffect(() => {
    live.add(id);
    return () => { live.delete(id); };
  }, [id]);
  return <Text>row {id}</Text>;
}
