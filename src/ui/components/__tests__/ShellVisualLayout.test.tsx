import React from 'react';
import { Box, Text } from 'ink';
import { Owner, renderToString } from './helpers/keys.js';
import { visibleLength } from '@utils/terminalText.js';
import { describe, expect, it } from 'vitest';
import { MarkdownText } from '../../transcript/markdown/blocks.js';
import { StatusIndicator } from '../StatusIndicator.js';
import { AgentFleetView } from '../AgentFleetView.js';
import { CallView } from '../../transcript/Details.js';
import { TerminalContext, deriveWidths } from '../../contexts/TerminalContext.js';
import type { Scope } from '../../keys/keymap.js';
import type { BackgroundAgentInfo } from '../../hooks/useBackgroundAgents.js';

/** `keys` is the scope that has them; the composer unless something covers it. */
function frame(element: React.ReactNode, columns: number, rows: number, keys: Scope = 'composer'): string[] {
  return renderToString(<TerminalContext.Provider value={deriveWidths(columns, rows)}>
    <Owner scope={keys}/>
    <Box width={columns} flexDirection="column">{element}</Box>
  </TerminalContext.Provider>, { columns }).split('\n');
}

describe.each([[80, 24], [40, 12]])('shell visual geometry %ix%i', (columns, rows) => {
  it('keeps a long activity label on one row while retaining elapsed time and the interrupt action', () => {
    const lines = frame(<StatusIndicator isProcessing activeToolCalls={[{id:'wait',toolName:'wait',status:'executing',startTime:0,arguments:{task_ids:['agent-one']}}]}/>, columns, rows);
    expect(lines).toHaveLength(1);
    expect(visibleLength(lines[0]!)).toBeLessThanOrEqual(columns);
    expect(lines[0]).toContain('esc interrupt');
    expect(lines[0]).toContain('0s');
    expect(lines[0]?.indexOf('Waiting')).toBe(3);
    expect(lines[0]).not.toContain('Thinking');
  });

  it('keeps the compact fleet summary below input with the footer gutter and singular count', () => {
    const agents = [{ id: 'agent-one', agentType: 'agent', taskPrompt: 'Review code', status: 'running', startTime: Date.now(), tokens: 0 }] as BackgroundAgentInfo[];
    const lines = frame(<>
      <Text>prompt input</Text>
      <AgentFleetView agents={agents} focused={false} selectedIndex={0} activeAgentId="main" />
      <Box paddingLeft={1}><Text>Auto · shift+tab</Text></Box>
    </>, columns, rows);
    const fleetIndex = lines.findIndex(line => line.includes('1 agent running · ↓ manage'));
    expect(fleetIndex).toBeGreaterThan(lines.findIndex(line => line.includes('prompt input')));
    expect(lines[fleetIndex]?.indexOf('1 agent')).toBe(1);
    expect(lines[fleetIndex]).not.toContain('1 agents');
    expect(lines.find(line => line.includes('Auto'))?.indexOf('Auto')).toBe(1);
    expect(visibleLength(lines[fleetIndex]!)).toBeLessThanOrEqual(columns);
  });

  it('keeps focused fleet names and complete metadata together on single rows', () => {
    const agents = [{ id: 'agent-one', agentType: 'agent',
      taskPrompt: 'Investigate authentication session serialization and recovery across multiple services',
      status: 'done', startTime: Date.now() - 12000, endTime: Date.now(), tokens: 8400,
    }] as BackgroundAgentInfo[];
    const lines = frame(<AgentFleetView agents={agents} focused selectedIndex={1} activeAgentId="agent-one" maxVisible={1}/>, columns, rows);
    const toolRow = lines.find(line => line.includes('12s'));
    expect(toolRow).toBeDefined();
    expect(toolRow).toContain('current');
    // The task tells it from the others, so it has the room.
    expect(toolRow).not.toContain('tokens');
    expect(toolRow).toContain('…');
    expect(visibleLength(toolRow!)).toBeLessThanOrEqual(columns);
    expect(lines.filter(line => line.includes('12s'))).toHaveLength(1);
    expect(lines.join('\n')).toContain('enter view');
    expect(lines.join('\n')).toContain('esc back');
    expect(lines.join('\n')).not.toContain('to kill');
    expect(lines.length).toBeLessThanOrEqual(rows);
  });

  it('shows the model and current activity of the selected agent within the width', () => {
    const running = { id: 'agent-one', agentType: 'agent', taskPrompt: 'Investigate session recovery', status: 'running',
      startTime: Date.now(), tokens: 8400, model: 'claude-opus-5', activity: 'Bash npm test\n-- --run' } as BackgroundAgentInfo;
    const view = (agent: BackgroundAgentInfo, focused = true) =>
      frame(<AgentFleetView agents={[agent]} focused={focused} selectedIndex={1} activeAgentId="main"/>, columns, rows);
    const lines = view(running);
    expect(lines.join('\n').split('claude-opus-5')).toHaveLength(2);
    expect(lines.join('\n')).toContain('Bash npm test');
    expect(lines.join('\n').includes('x stop')).toBe(columns === 80);
    expect(lines.every(line => visibleLength(line) <= columns)).toBe(true);
    const failed = view({ ...running, status: 'error', activity: undefined, error: 'Boom' }).join('\n');
    expect(failed).toContain('Boom');
    expect(failed).not.toContain('x stop');
    const summary = view(running, false).join('\n');
    expect(summary).toContain('↓ manage');
    expect(summary.includes('claude-opus-5')).toBe(columns === 80);
    const row = frame(<CallView width={columns} call={{ id: 'call', toolName: 'agent', status: 'success',
      arguments: { description: 'Investigate session recovery across services' }, agentModel: 'claude-opus-5',
      startTime: 1, endTime: 2 }} config={{ model: 'claude-opus-5' }}/>, columns, rows);
    expect(row).toHaveLength(1);
    expect(row[0]).toContain('· claude-opus-5');
  });
});

describe('terminal presentation', () => {
  it('promises Esc and Enter only while they go to the composer', () => {
    for (const scope of ['request', 'surface', 'search', 'fleet', 'completion'] as const) {
      const lines = frame(<><Owner scope="composer"/><StatusIndicator isProcessing/></>, 80, 24, scope);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('Thinking');
      expect(lines[0]).not.toContain('esc interrupt');
      expect(lines[0]).not.toContain('enter steer');
    }
    // Scrolled back, Esc returns to the latest output but Enter still sends.
    const browsing = frame(<><Owner scope="composer"/><StatusIndicator isProcessing/></>, 80, 24, 'browsing');
    expect(browsing[0]).not.toContain('esc interrupt');
    expect(browsing[0]).toContain('enter steer');
  });

  it('leaves the status to a request in front', () => {
    expect(frame(<StatusIndicator isProcessing hidden/>, 80, 24, 'request').join('').trim()).toBe('');
  });

  it('offers the list of agents only while Down opens it', () => {
    const agents = [{ id: 'agent-one', agentType: 'agent', taskPrompt: 'Review code', status: 'running', startTime: Date.now(), tokens: 0 }] as BackgroundAgentInfo[];
    const summary = (props: { manageable?: boolean }, keys: Scope) =>
      frame(<AgentFleetView agents={agents} focused={false} selectedIndex={0} activeAgentId="main" {...props}/>, 80, 24, keys)[0];
    expect(summary({}, 'composer')).toContain('↓ manage');
    expect(summary({ manageable: false }, 'composer')).not.toContain('manage');
    expect(summary({}, 'search')).not.toContain('manage');
  });

  it('leaves the way to the list of agents out where it does not fit', () => {
    const agents = (['running', 'error', 'cancelled'] as const).map((status, index) =>
      ({ id: `agent-${index}`, agentType: 'agent', taskPrompt: 'Review code', status, startTime: 0, tokens: 0 })) as BackgroundAgentInfo[];
    const summary = (columns: number) =>
      frame(<AgentFleetView agents={agents} focused={false} selectedIndex={0} activeAgentId="main"/>, columns, 24, 'composer')[0]!.trim();
    expect(summary(80)).toBe('1 agent running · ↓ manage');
    expect(summary(24)).toBe('1 agent running');
  });

  it('is silent about agents that have ended, until the list is opened', () => {
    const agents = [{ id: 'agent-one', agentType: 'agent', taskPrompt: 'Review code', status: 'done', startTime: 0, endTime: 1000, tokens: 0 }] as BackgroundAgentInfo[];
    const view = (focused: boolean) => frame(<AgentFleetView agents={agents} focused={focused} selectedIndex={1} activeAgentId="main"/>, 80, 24, focused ? 'fleet' : 'composer').join('\n');
    expect(view(false).trim()).toBe('');
    expect(view(true)).toContain('> ✓ Review code  1s\n');
  });

  it('shortens the target of a call and never its outcome', () => {
    const lines = frame(<CallView width={44} call={{ id: 'write', toolName: 'write', status: 'awaiting_user', startTime: 0,
      arguments: { description: 'Save the results of the survey for later' } }}/>, 44, 16);
    expect(lines[0]).toMatch(/^◌ Awaiting approval · Write · .*…$/);
  });

  it('wraps code without losing the tail or misaligning wide characters', () => {
    const fence = String.fromCharCode(96).repeat(3);
    const content = [fence + 'sh', 'echo 界界 abcdefghijklmnopqrstuvwxyz', fence].join('\n');
    const lines = frame(<MarkdownText content={content} width={22}/>, 24, 12).filter(line => line.trim());
    expect(lines[0]).toContain('┌─ sh');
    expect(lines.some(line => line.startsWith('┊'))).toBe(true);
    expect(lines.join('\n')).toContain('xyz');
    expect(lines.every(line => visibleLength(line) === 22)).toBe(true);
  });
});

describe('status row steering hint', () => {
  const frameAt = (columns: number, element: React.ReactNode) => frame(element, columns, 24);

  it('holds the interrupt column still while the label alternates between work states', () => {
    const call = { id: 'read', toolName: 'read', status: 'executing', startTime: 0, arguments: {} } as const;
    const idle = frameAt(80, <StatusIndicator isProcessing />)[0]!;
    const working = frameAt(80, <StatusIndicator isProcessing activeToolCalls={[call]} />)[0]!;
    expect(idle).toContain('Thinking');
    expect(working).toContain('Running tools');
    expect(idle.indexOf('esc interrupt')).toBe(working.indexOf('esc interrupt'));
  });

  it('shows as many hints as fit without adding a row', () => {
    const wide = frameAt(100, <StatusIndicator isProcessing />);
    expect(wide).toHaveLength(1);
    expect(wide[0]).toContain('enter steer · alt+enter queue');
    expect(wide[0]).toContain('esc interrupt');

    const middle = frameAt(60, <StatusIndicator isProcessing />);
    expect(middle[0]).toContain('enter steer');
    expect(middle[0]).not.toContain('alt+enter');

    const narrow = frameAt(40, <StatusIndicator isProcessing />);
    expect(narrow).toHaveLength(1);
    expect(visibleLength(narrow[0]!)).toBeLessThanOrEqual(40);
    expect(narrow[0]).toContain('esc interrupt');
    expect(narrow[0]).not.toContain('enter steer');
  });

  it('says that a command of the user runs, with or without a turn', () => {
    const call = { id: 'mine', toolName: 'bash', status: 'executing', startTime: 0, arguments: { command: 'sleep 5' }, userCommand: true } as const;
    const alone = frameAt(100, <StatusIndicator isProcessing={false} isRunningCommand activeToolCalls={[call]} />);
    expect(alone).toHaveLength(1);
    expect(alone[0]).toContain('Running command');
    expect(alone[0]).toContain('esc interrupt');
    // There is no turn to steer.
    expect(alone[0]).toContain('enter queue');
    expect(alone[0]).not.toContain('steer');
    expect(frameAt(100, <StatusIndicator isProcessing isRunningCommand activeToolCalls={[call]} />)[0]).toContain('Thinking');
  });

  it('drops the hint while the turn is being cancelled', () => {
    const lines = frameAt(100, <StatusIndicator isProcessing isCancelling />);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('enter steer');
  });
});
