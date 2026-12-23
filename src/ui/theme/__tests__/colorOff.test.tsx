import React from 'react';
import { Box } from 'ink';
import chalk from 'chalk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ActivityProvider } from '../../contexts/ActivityContext.js';
import { DiffDisplay } from '../../components/DiffDisplay.js';
import { MarkdownText } from '../../transcript/markdown/blocks.js';
import { MessageDisplay } from '../../components/MessageDisplay.js';
import { SelectionIndicator } from '../../components/SelectionIndicator.js';
import { ToolCallDisplay } from '../../components/ToolCallDisplay.js';
import { renderToString } from '../../components/__tests__/helpers/keys.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { SyntaxHighlighter } from '@services/SyntaxHighlighter.js';
import { stripAnsi } from '@utils/terminalText.js';
import { ThemeProvider } from '../ThemeProvider.js';

const CODE = '```ts\nconst answer = 42;\n```\n\n**bold** and `code` and [link](https://example.test)';
const call = (status: 'success' | 'error' | 'denied', extra = {}) => ({
  id: status, toolName: 'bash', arguments: { command: 'npm test' }, status, startTime: 1, endTime: 2, ...extra,
});

function screen(color: boolean): string {
  SyntaxHighlighter.setColorEnabled(color);
  return renderToString(
    <ThemeProvider setting="dark" color={color}>
      <ActivityProvider activityStream={new ActivityStream()}>
        <Box flexDirection="column">
          <SelectionIndicator isSelected>Allow</SelectionIndicator>
          <SelectionIndicator isSelected={false}>Deny</SelectionIndicator>
          <MessageDisplay message={{ role: 'user', content: 'Run the tests' }}/>
          <MarkdownText content={CODE}/>
          <ToolCallDisplay toolCall={call('success')}/>
          <ToolCallDisplay toolCall={call('error', { error: 'Exit code 1' })}/>
          <ToolCallDisplay toolCall={call('denied', { error_type: 'permission_denied' })}/>
          <DiffDisplay oldContent={'one\ntwo\n'} newContent={'one\n2\n'} filePath="a.ts"/>
        </Box>
      </ActivityProvider>
    </ThemeProvider>, { columns: 80 });
}
/** Parameters of every text style on the screen. */
const styles = (text: string): string[] => [...text.matchAll(/\x1b\[([\d;]*)m/g)].map(match => match[1]!);
const isColor = (parameters: string): boolean => /^(?:3[0-8]|4[0-8]|9\d|10[0-7])(?:;|$)/.test(parameters);

describe('a terminal without color', () => {
  const level = chalk.level;
  beforeEach(() => { chalk.level = 3; });
  afterEach(() => {
    chalk.level = level;
    SyntaxHighlighter.setColorEnabled(true);
  });

  it('gets no color codes and still tells every state apart in words and glyphs', () => {
    const shown = screen(false);
    expect(styles(shown).filter(isColor)).toEqual([]);
    expect(styles(shown)).toContain('1');
    const text = stripAnsi(shown);
    expect(text).toContain('> Allow');
    expect(text).toContain('  Deny');
    expect(text).toMatch(/✓.*npm test|✓ Bash/);
    expect(text).toMatch(/✕/);
    expect(text).toContain('Exit code 1');
    expect(text).toMatch(/⊗.*Denied/);
    expect(text).toMatch(/\+ ?2/);
  });

  it('is the exception', () => {
    expect(styles(screen(true)).filter(isColor)).not.toEqual([]);
  });
});
