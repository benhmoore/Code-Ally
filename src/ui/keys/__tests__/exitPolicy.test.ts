import { expect, it } from 'vitest';
import { nextInterruptStep, type InterruptState, type InterruptStep } from '../exitPolicy.js';

const idle: InterruptState = { request: false, surface: false, draft: false, running: false, settling: false, armed: false };

it.each<[InterruptStep, Partial<InterruptState>]>([
  ['arm', {}],
  ['exit', { armed: true }],
  ['interrupt', { running: true }],
  ['clear', { draft: true }],
  ['clear', { draft: true, running: true }],
  ['back', { surface: true }],
  ['back', { surface: true, draft: true, running: true }],
  ['interrupt', { request: true, running: true }],
  // The request covers the surface and the draft, so neither is touched.
  ['interrupt', { request: true, surface: true, draft: true, running: true }],
  // A turn that does not stop must not keep the user in.
  ['arm', { running: true, settling: true }],
  ['exit', { running: true, settling: true, armed: true }],
  ['arm', { request: true, surface: true, draft: true, running: true, settling: true }],
  ['exit', { request: true, surface: true, draft: true, running: true, settling: true, armed: true }],
])('%s when %o', (step, state) => {
  expect(nextInterruptStep({ ...idle, ...state })).toBe(step);
});

it('never exits before a press that armed it', () => {
  const flags = Object.keys(idle) as Array<keyof InterruptState>;
  for (let bits = 0; bits < 2 ** flags.length; bits++) {
    const state = Object.fromEntries(flags.map((flag, index) => [flag, Boolean(bits & (1 << index))])) as unknown as InterruptState;
    if (nextInterruptStep(state) === 'exit') expect(state.armed).toBe(true);
  }
});
