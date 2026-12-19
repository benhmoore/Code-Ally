import type React from 'react';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { afterEach } from 'vitest';
import { stripAnsi } from '@utils/terminalText.js';
class Stdout extends EventEmitter {
  columns = 100;
  rows = 36;
  frames: string[] = [];
  write = (frame: string) => {
    this.frames.push(frame);
    return true;
  };
}
class Stdin extends PassThrough {
  isTTY = true;
  setRawMode = () => this;
  ref = () => this;
  unref = () => this;
}
const mounts: Array<{ unmount: () => void }> = [];
afterEach(() => mounts.splice(0).forEach(instance => instance.unmount()));
const settle = () => new Promise(resolve => setTimeout(resolve, 30));
export function mount(element: React.ReactElement, geometry = { columns: 100, rows: 36 }) {
  const stdout = Object.assign(new Stdout(), geometry);
  const stdin = new Stdin();
  const instance = render(element, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  mounts.push(instance);
  const press = async (key: string) => {
    await settle();
    stdin.write(key);
    await settle();
  };
  return Object.assign(press, { frame: () => stripAnsi(stdout.frames.at(-1) ?? '') });
}
