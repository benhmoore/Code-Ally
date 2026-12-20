import React from 'react';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { render } from 'ink';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionCostMetric } from '../ConversationMetrics.js';
import { SessionUsageLedger } from '@services/SessionUsage.js';

class Output extends EventEmitter {
  columns = 80; rows = 24; frames: string[] = [];
  write = (frame: string) => { this.frames.push(frame); return true; };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const mounts: Array<{ unmount: () => void }> = [];
afterEach(() => mounts.splice(0).forEach(mount => mount.unmount()));

function mount(ledger: SessionUsageLedger) {
  const stdout = new Output();
  const mounted = render(<SessionCostMetric usage={ledger} />, {
    stdout: stdout as any, stdin: new PassThrough() as any, debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  mounts.push(mounted);
  return () => stdout.frames.at(-1) ?? '';
}

describe('SessionCostMetric', () => {
  it('renders nothing at zero or without cost, then shows cost and savings', async () => {
    const ledger = new SessionUsageLedger();
    const frame = mount(ledger);
    await tick();
    expect(frame().trim()).toBe('');
    ledger.record({ inputTokens: 5, outputTokens: 5 });
    await tick();
    expect(frame().trim()).toBe('');
    ledger.record({ costUsd: 3.17, cacheSavingsUsd: 8.4 });
    await tick();
    expect(frame()).toContain('· $3.17 (cache saved $8.40)');
  });
});
