import React from 'react';
import { expect, it } from 'vitest';
import { stripAnsi } from '@utils/terminalText.js';
import { ConversationView } from '../../components/ConversationView.js';
import { renderToString } from '../../components/__tests__/helpers/keys.js';
import { deriveWidths, TerminalContext } from '../../contexts/TerminalContext.js';
import type { AgentRun } from '../AgentHeader.js';

const RUN: AgentRun = {
  id: 'agent-one', subject: 'Review the parser', instruction: 'Read `parser.ts` and report every *unhandled* case.',
  model: 'claude-opus', status: 'done', startTime: 1000, endTime: 4000,
};
const show = (run: Partial<AgentRun> = {}, columns = 100, props: Partial<React.ComponentProps<typeof ConversationView>> = {}) =>
  stripAnsi(renderToString(<TerminalContext.Provider value={deriveWidths(columns, 34)}>
    <ConversationView messages={[]} transcriptViewKey={0} run={{ ...RUN, ...run }} {...props}/>
  </TerminalContext.Provider>, { columns })).split('\n').map(line => line.trimEnd());

it('starts the conversation of an agent with its task instead of the start screen', () => {
  expect(show().slice(0, 4)).toEqual([
    '  ✓ Agent · Review the parser',
    '    Completed · 3s · claude-opus',
    '',
    '    Read parser.ts and report every unhandled case.',
  ]);
  expect(show().join('\n')).not.toContain('/resume');
});

it('says how the agent is doing', () => {
  expect(show({ status: 'running', endTime: null })[1]).toBe('    Running · claude-opus');
  expect(show({ status: 'running', endTime: null, stopping: true })[1]).toBe('    Stopping · claude-opus');
  expect(show({ status: 'error' })[0]).toContain('✕ Agent');
  expect(show({ status: 'cancelled' })[1]).toContain('Canceled · 3s');
});

it('keeps the name and the state on one row each in a small window', () => {
  const lines = show({ subject: 'Review the parser and everything that calls it' }, 44);
  expect(lines[0]).toMatch(/^ {2}✓ Agent · Review .*…$/);
  expect(lines[0]!.length).toBeLessThanOrEqual(44);
  expect(lines[1]).toContain('Completed');
});

it('does not put a name in front of what the agent says in its own conversation', () => {
  const lines = show({}, 100, { messages: [{ role: 'assistant', content: 'All cases are handled.', timestamp: 3000, metadata: { agentName: 'agent' } }] });
  expect(lines).toContain('  All cases are handled.');
  expect(lines.join('\n')).not.toContain('Agent:');
});
