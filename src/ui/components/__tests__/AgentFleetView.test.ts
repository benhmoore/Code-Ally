import { describe, expect, it } from 'vitest';
import { agentFleetLabels, agentFleetSuffix } from '../AgentFleetView.js';
import { describeAgentActivity } from '../../hooks/useBackgroundAgents.js';
import type { BackgroundAgentInfo } from '../../hooks/useBackgroundAgents.js';

function agent(overrides: Partial<BackgroundAgentInfo> = {}): BackgroundAgentInfo {
  return {
    id: 'agent-100-one',
    agentType: 'agent',
    taskPrompt: 'Review the persistence layer for correctness',
    status: 'running',
    startTime: 1,
    endTime: null,
    tokens: 0,
    subAgent: {} as BackgroundAgentInfo['subAgent'],
    completedView: undefined,
    completedModel: undefined,
    inputQueue: undefined,
    ...overrides,
  };
}

describe('AgentFleetView', () => {
  const label = (task: BackgroundAgentInfo) => agentFleetLabels([task])[0]!;

  it('drops tokens before the model, and never the time', () => {
    const task = agent({ model: 'claude-opus', startTime: 0, endTime: 5000, status: 'error', tokens: 1200 });
    expect(agentFleetSuffix(task, 40, 0)).toBe('  5s · claude-opus · 1.2k tokens');
    expect(agentFleetSuffix(task, 20, 0)).toBe('  5s · claude-opus');
    expect(agentFleetSuffix(task, 10, 0)).toBe('  5s');
    expect(agentFleetSuffix(agent({ startTime: 0, stopping: true }), 40, 5000)).toBe('  5s · stopping');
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
    expect(label(agent({ agentType: 'message', taskPrompt: 'Private report' }))).toBe('Agent message');
  });

  it('prefers an explicit model-supplied description', () => {
    expect(label(agent({ description: 'CLI implementation' })))
      .toBe('CLI implementation');
  });

  it('falls back to a compact single-line task preview', () => {
    expect(label(agent({ taskPrompt: '  Review the\n  persistence   layer  ' })))
      .toBe('Review the persistence layer');
    expect(label(agent({ taskPrompt: 'x'.repeat(80) }))).toHaveLength(50);
  });

  it('adds stable id suffixes only when semantic labels collide', () => {
    const labels = agentFleetLabels([
      agent({ id: 'agent-100-alpha' }),
      agent({ id: 'agent-101-bravo' }),
      agent({ id: 'agent-102-charlie', taskPrompt: 'Implement the CLI' }),
    ]);
    expect(labels[0]).toMatch(/ · agent-100-alpha$/);
    expect(labels[1]).toMatch(/ · agent-101-bravo$/);
    expect(labels[2]).toBe('Implement the CLI');
  });

  it('distinguishes opaque IDs sharing the same final component', () => {
    const labels = agentFleetLabels([
      agent({ id: 'agent-100-same' }),
      agent({ id: 'agent-101-same' }),
    ]);
    expect(new Set(labels).size).toBe(2);
  });
});
