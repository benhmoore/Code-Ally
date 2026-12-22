import { describe, expect, it } from 'vitest';
import { agentFleetDot, agentFleetLabel, agentFleetLabels, agentFleetSuffix } from '../AgentFleetView.js';
import { describeAgentActivity } from '../../hooks/useBackgroundAgents.js';
import type { BackgroundAgentInfo } from '../../hooks/useBackgroundAgents.js';

function agent(overrides: Partial<BackgroundAgentInfo> = {}): BackgroundAgentInfo {
  return {
    id: 'agent-100-one',
    agentType: 'task',
    taskPrompt: 'Review the persistence layer for correctness',
    status: 'running',
    startTime: 1,
    endTime: null,
    tokens: 0,
    ...overrides,
  };
}

describe('AgentFleetView', () => {
  it('drops tokens before the model, and the model before the outcome', () => {
    const task = agent({ model: 'claude-opus', startTime: 0, endTime: 5000, status: 'error', tokens: 1200 });
    expect(agentFleetSuffix(task, 78, 0)).toBe('  5s · claude-opus · 1.2k tokens (error)');
    expect(agentFleetSuffix(task, 55, 0)).toBe('  5s · claude-opus (error)');
    expect(agentFleetSuffix(task, 30, 0)).toBe('  5s (error)');
    expect(agentFleetSuffix(agent({ startTime: 0, stopping: true }), 78, 5000)).toBe('  5s · 0 tokens (stopping)');
  });

  it('describes live work and puts a pending approval first', () => {
    const call = { id: 'a', toolName: 'read', arguments: { file_path: 'src/a.ts' }, startTime: 1 };
    expect(describeAgentActivity([])).toBe('Thinking');
    expect(describeAgentActivity([{ ...call, status: 'success' }])).toBe('Thinking');
    expect(describeAgentActivity([{ ...call, status: 'executing' }])).toBe('Read src/a.ts');
    expect(describeAgentActivity([{ ...call, status: 'awaiting_user' }, { ...call, id: 'b', status: 'executing' }]))
      .toBe('Awaiting approval');
  });

  it('keeps inter-agent messages out of the fleet label', () => {
    expect(agentFleetLabel(agent({ agentType: 'message', taskPrompt: 'Private report' }))).toBe('Agent message');
  });

  it('uses a filled dot only for the current agent', () => {
    expect(agentFleetDot(true)).toBe('●');
    expect(agentFleetDot(false)).toBe('○');
  });

  it('prefers an explicit model-supplied description', () => {
    expect(agentFleetLabel(agent({ description: 'CLI implementation' })))
      .toBe('task · CLI implementation');
  });

  it('falls back to a compact single-line task preview', () => {
    expect(agentFleetLabel(agent({ taskPrompt: '  Review the\n  persistence   layer  ' })))
      .toBe('task · Review the persistence layer');
    expect(agentFleetLabel(agent({ taskPrompt: 'x'.repeat(80) }))).toHaveLength(57);
  });

  it('adds stable id suffixes only when semantic labels collide', () => {
    const labels = agentFleetLabels([
      agent({ id: 'agent-100-alpha' }),
      agent({ id: 'agent-101-bravo' }),
      agent({ id: 'agent-102-charlie', taskPrompt: 'Implement the CLI' }),
    ]);
    expect(labels[0]).toMatch(/ · agent-100-alpha$/);
    expect(labels[1]).toMatch(/ · agent-101-bravo$/);
    expect(labels[2]).toBe('task · Implement the CLI');
  });

  it('distinguishes opaque IDs sharing the same final component', () => {
    const labels = agentFleetLabels([
      agent({ id: 'agent-100-same' }),
      agent({ id: 'agent-101-same' }),
    ]);
    expect(new Set(labels).size).toBe(2);
  });
});
