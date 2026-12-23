import React from 'react';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { render } from './helpers/keys.js';
import { KeyScope } from '../../keys/KeyRouter.js';
import { expect, it } from 'vitest';
import { PlanApprovalPrompt } from '../PlanApprovalPrompt.js';
class Stdout extends EventEmitter {
  columns = 50;
  rows = 24;
  frames: string[] = [];
  write = (frame: string) => { this.frames.push(frame); return true; };
}
class Stdin extends PassThrough {
  isTTY = true;
  setRawMode = () => this;
  ref = () => this;
  unref = () => this;
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

it('allows the complete plan to be reviewed, including wrapped lines beyond the initial viewport', async () => {
  const stdout = new Stdout();
  const stdin = new Stdin();
  const request = { requestId: 'plan', planFilePath: '/tmp/plan.txt', planContent: Array.from({ length: 50 }, (_, i) => `Step ${i + 1}: ${'details '.repeat(9)}`).join('\n') };
  const instance = render(<KeyScope scope="request"><PlanApprovalPrompt request={request} onAnswer={() => {}} /></KeyScope>, {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true, exitOnCtrlC: false, patchConsole: false,
  });
  try {
    await settle();
    expect(stdout.frames.at(-1)).toContain('Step 1:');
    expect(stdout.frames.at(-1)).not.toContain('Step 50:');
    stdin.write('\x1b[6~');
    await settle();
    expect(stdout.frames.at(-1)).not.toContain('Step 1:');
    stdin.write('\x05');
    await settle();
    expect(stdout.frames.at(-1)).toContain('Step 50:');
    stdin.write('\x01');
    await settle();
    expect(stdout.frames.at(-1)).toContain('Step 1:');
  } finally { instance.unmount(); }
});

it('keeps a long plan path, title and all approval controls within a 40 by 12 terminal', async () => {
  const stdout = new Stdout();
  stdout.columns = 40;
  stdout.rows = 12;
  const stdin = new Stdin();
  const instance = render(<KeyScope scope="request"><PlanApprovalPrompt request={{ requestId: 'plan', planFilePath: `/tmp/${'long-directory/'.repeat(12)}${'long-plan-name-'.repeat(8)}.md`, planContent: '# Fixture plan\n\nStep one\nStep two' }} onAnswer={() => {}} /></KeyScope>, { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, debug: true, exitOnCtrlC: false, patchConsole: false });
  try {
    await settle();
    const frame = stdout.frames.at(-1)!.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    expect(frame).toContain('Plan ready for review');
    expect(frame).toMatch(/^ *Fixture plan/m);
    expect(frame).toContain('Approve and compact context');
    expect(frame).toContain('Reject');
    expect(frame).toContain('Tell Ally what to change…');
    expect(frame).toContain('esc reject');
    expect(frame.trimEnd().split('\n').length).toBeLessThanOrEqual(12);
    expect(frame).not.toContain('long-directory');
  } finally { instance.unmount(); }
});
