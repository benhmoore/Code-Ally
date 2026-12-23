import { expect, it, vi } from 'vitest';
import type { Agent } from '@agent/Agent.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { interruptTurn } from '../interruptTurn.js';

function setup() {
  const cancel = vi.fn();
  const stream = new ActivityStream();
  const events: string[] = [];
  stream.subscribe('*', ({ type }) => { events.push(type); });
  return { agent: { getSession: () => ({ cancel }) } as unknown as Agent, cancel, stream, events };
}

it('stops the turn and, by the main stream, what works for it', () => {
  const { agent, cancel, stream, events } = setup();
  interruptTurn(agent, stream);
  expect(cancel).toHaveBeenCalledOnce();
  expect(events).toEqual(['user_interrupt_initiated', 'interrupt_all']);
});

it('stops one agent and leaves the others alone', () => {
  const { agent, cancel, events } = setup();
  interruptTurn(agent, undefined);
  expect(cancel).toHaveBeenCalledOnce();
  expect(events).toEqual([]);
});
