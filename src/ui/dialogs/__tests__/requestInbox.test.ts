import { expect, it } from 'vitest';
import { inboxReducer, isWaiting, type AgentRequest, type InboxAction } from '../requestInbox.js';

const permission = (id: string) => ({ kind: 'permission', id, request: { requestId: id, toolName: 'bash' } }) as AgentRequest;
const plan = (id: string) => ({ kind: 'plan', id, request: { requestId: id, planFilePath: '/p.md', planContent: '# P' } }) as AgentRequest;
const form = (id: string) => ({ kind: 'form', id, request: { requestId: id, toolName: 'ask', schema: { fields: [] } } }) as unknown as AgentRequest;
const run = (...actions: InboxAction[]) => actions.reduce<readonly AgentRequest[]>(inboxReducer, []);
const add = (request: AgentRequest): InboxAction => ({ type: 'added', request });
const ids = (state: readonly AgentRequest[]) => state.map(item => item.id);

it('keeps requests of every kind in the order they arrived', () => {
  const state = run(add(permission('a')), add(form('b')), add(plan('c')), add(permission('d')));
  expect(ids(state)).toEqual(['a', 'b', 'c', 'd']);
});

it('ignores a request it already has', () => {
  const state = run(add(permission('a')), add(plan('b')));
  expect(inboxReducer(state, add(permission('a')))).toBe(state);
});

it('withdraws one from the middle without moving the first', () => {
  const state = run(add(permission('a')), add(form('b')), add(plan('c')));
  const next = inboxReducer(state, { type: 'withdrawn', id: 'b' });
  expect(ids(next)).toEqual(['a', 'c']);
  expect(next[0]).toBe(state[0]);
  expect(inboxReducer(next, { type: 'withdrawn', id: 'b' })).toBe(next);
});

it('goes round the requests without losing one', () => {
  const state = run(add(permission('a')), add(form('b')), add(plan('c')));
  const seen = [state];
  for (let i = 0; i < 3; i++) seen.push(inboxReducer(seen.at(-1)!, { type: 'next' }));
  expect(seen.map(ids)).toEqual([['a', 'b', 'c'], ['b', 'c', 'a'], ['c', 'a', 'b'], ['a', 'b', 'c']]);
});

it('knows whether the agent has stopped for the answer', () => {
  const working = run(add(permission('a')), add(plan('b')), { type: 'phase', id: 'a', phase: 'working' });
  expect(working.map(isWaiting)).toEqual([false, true]);
  expect(isWaiting(inboxReducer(working, { type: 'phase', id: 'a', phase: 'waiting' })[0]!)).toBe(true);
});
