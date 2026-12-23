/** Ink's renderers with the key router every component of the app is rendered in. */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import React from 'react';
import {
  Box,
  render as inkRender,
  renderToString as inkRenderToString,
  type Instance,
  type RenderOptions,
  type RenderToStringOptions,
} from 'ink';
import { afterEach } from 'vitest';
import { LAYOUT } from '@config/constants.js';
import { stripAnsi } from '@utils/terminalText.js';
import { KeyRouter, KeyScope, useKeys } from '../../../keys/KeyRouter.js';
import type { Scope } from '../../../keys/keymap.js';

const withKeys = (node: React.ReactNode) => <KeyRouter>{node}</KeyRouter>;

/** The router listens for keys, which needs a terminal even in a test that presses none. */
const terminalInput = () => Object.assign(new PassThrough(), {
  isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {},
}) as unknown as NodeJS.ReadStream & PassThrough;

export function render(node: React.ReactNode, options: RenderOptions = {}): Instance {
  const instance = inkRender(withKeys(node), { stdin: terminalInput(), ...options });
  return { ...instance, rerender: next => instance.rerender(withKeys(next)) };
}

export const renderToString = (node: React.ReactNode, options?: RenderToStringOptions): string =>
  inkRenderToString(withKeys(node), options);

/** Stand in for the component that has the keys of a scope. */
export function Owner({ scope }: { scope: Scope }): null {
  useKeys(scope, () => false);
  return null;
}

class Stdout extends EventEmitter {
  frames: string[] = [];
  constructor(readonly columns: number, readonly rows: number) { super(); }
  write = (frame: string) => {
    if (stripAnsi(frame).trim()) this.frames.push(frame);
    return true;
  };
}

const mounts: Instance[] = [];
afterEach(() => mounts.splice(0).forEach(instance => instance.unmount()));
export const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));

/** Render on a fake terminal. Call the result to press keys, one write each. */
export function mount(element: React.ReactNode, { columns, rows } = { columns: 100, rows: 36 }) {
  const stdout = new Stdout(columns, rows);
  const stdin = terminalInput();
  const instance = render(element, {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin, debug: true, exitOnCtrlC: false, patchConsole: false,
  });
  mounts.push(instance);
  const press = async (...keys: string[]) => {
    await settle();
    for (const key of keys) {
      stdin.write(key);
      await settle();
    }
  };
  return Object.assign(press, {
    frame: () => stripAnsi(stdout.frames.at(-1) ?? ''),
    /** Everything drawn so far, one frame after another. */
    frames: () => stdout.frames.map(frame => stripAnsi(frame)),
    rerender: instance.rerender,
  });
}

/** The way the app shows a surface: inside the root padding, its text fields with the surface's keys. */
export const mountSurface = (element: React.ReactNode, geometry?: { columns: number; rows: number }) =>
  mount(<Box paddingX={LAYOUT.ROOT_PADDING_X} flexDirection="column"><KeyScope scope="surface">{element}</KeyScope></Box>, geometry);

export const KEY = {
  up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D', pageUp: '\x1b[5~', pageDown: '\x1b[6~',
  enter: '\r', escape: '\x1b', tab: '\t', shiftTab: '\x1b[Z', ctrlC: '\x03',
  paste: (text: string) => `\x1b[200~${text}\x1b[201~`,
};
