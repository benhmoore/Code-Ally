import React, { useState } from 'react';
import { Text } from 'ink';
import { beforeEach, expect, it, vi } from 'vitest';
import { UI_DELAYS } from '@config/constants.js';
import { KEY, mount, settle } from '../../components/__tests__/helpers/keys.js';
import { useKeys } from '../../keys/KeyRouter.js';
import { useInterruptKey } from '../useInterruptKey.js';

const exit = vi.hoisted(() => vi.fn());
vi.mock('ink', async original => ({ ...await original<typeof import('ink')>(), useApp: () => ({ exit }) }));
beforeEach(() => exit.mockClear());

/** A shell whose turn takes `settles` ms to stop once interrupted. */
function Shell({ log, settles = 0, ...initial }: {
  log: string[]; settles?: number; draft?: boolean; running?: boolean; surface?: boolean; request?: boolean;
}) {
  const [draft, setDraft] = useState(initial.draft ?? false);
  const [running, setRunning] = useState(initial.running ?? false);
  const [settling, setSettling] = useState(false);
  const [surface, setSurface] = useState(initial.surface ?? false);
  const [request, setRequest] = useState(initial.request ?? false);
  useKeys('surface', action => {
    if (action !== 'back') return false;
    log.push('back');
    setSurface(false);
    return true;
  }, surface);
  const armed = useInterruptKey({
    request, surface, draft, settling,
    isRunning: () => running,
    clearDraft: () => { log.push('clear'); setDraft(false); },
    interrupt: () => {
      log.push('interrupt');
      setSettling(true);
      setRequest(false);
      setTimeout(() => { setRunning(false); setSettling(false); }, settles);
    },
  });
  return <Text>{armed ? 'armed' : 'idle'}</Text>;
}

it('clears the draft, stops the turn, arms and only then exits', async () => {
  const log: string[] = [];
  const press = mount(<Shell log={log} draft running/>);
  await press(KEY.ctrlC);
  expect(log).toEqual(['clear']);
  await press(KEY.ctrlC);
  expect(log).toEqual(['clear', 'interrupt']);
  expect(press.frame()).toBe('idle');
  await press(KEY.ctrlC);
  expect(press.frame()).toBe('armed');
  expect(exit).not.toHaveBeenCalled();
  await press(KEY.ctrlC);
  expect(exit).toHaveBeenCalledOnce();
  expect(log).toEqual(['clear', 'interrupt']);
});

it('takes the same steps when the presses arrive together', async () => {
  const log: string[] = [];
  const press = mount(<Shell log={log} draft running/>);
  await press(KEY.ctrlC.repeat(3));
  expect(log).toEqual(['clear', 'interrupt']);
  expect(exit).not.toHaveBeenCalled();
  await press(KEY.ctrlC);
  expect(exit).toHaveBeenCalledOnce();
});

it('lets the user out of a turn that does not stop', async () => {
  const log: string[] = [];
  const press = mount(<Shell log={log} running settles={60_000}/>);
  await press(KEY.ctrlC, KEY.ctrlC, KEY.ctrlC);
  expect(log).toEqual(['interrupt']);
  expect(exit).toHaveBeenCalledOnce();
});

it('interrupts on a request and leaves the draft and surface under it', async () => {
  const log: string[] = [];
  const press = mount(<Shell log={log} request surface draft running/>);
  await press(KEY.ctrlC);
  expect(log).toEqual(['interrupt']);
  await press(KEY.ctrlC);
  expect(log).toEqual(['interrupt', 'back']);
});

it.each([['Escape', KEY.escape], ['typing', 'a']])('is disarmed by %s', async (_name, key) => {
  const press = mount(<Shell log={[]}/>);
  await press(KEY.ctrlC);
  expect(press.frame()).toBe('armed');
  await press(key);
  expect(press.frame()).toBe('idle');
  await press(KEY.ctrlC);
  expect(exit).not.toHaveBeenCalled();
});

it('is disarmed by time', async () => {
  const press = mount(<Shell log={[]}/>);
  await press(KEY.ctrlC);
  await settle(UI_DELAYS.CTRL_C_RESET);
  expect(press.frame()).toBe('idle');
  await press(KEY.ctrlC);
  expect(exit).not.toHaveBeenCalled();
});
