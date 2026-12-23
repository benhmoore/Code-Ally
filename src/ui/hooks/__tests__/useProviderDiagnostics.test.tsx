import React from 'react';
import { EventEmitter } from 'node:events';
import { render } from 'ink';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useProviderDiagnostics, type ConnectionState } from '../useProviderDiagnostics.js';
import { ActivityStream } from '../../../services/ActivityStream.js';
import { DEFAULT_CONFIG } from '../../../config/defaults.js';
import type { Config } from '../../../types/index.js';

class Stdout extends EventEmitter {
  columns = 80;
  rows = 24;
  write = () => true;
}
const mounted: Array<{ unmount: () => void }> = [];
afterEach(() => { mounted.splice(0).forEach(item => item.unmount()); vi.unstubAllGlobals(); });
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
const config = { ...DEFAULT_CONFIG, endpoint: 'http://fixture.invalid', model: 'fixture' };
function setup(enabled = true) {
  const states: (ConnectionState | undefined)[] = [];
  const stream = new ActivityStream();
  const emit = vi.spyOn(stream, 'emit');
  function Harness({ value }: { value: Config }) {
    const state = useProviderDiagnostics(enabled, value, stream);
    if (state !== states.at(-1)) states.push(state);
    return null;
  }
  const instance = render(<Harness value={config}/>, { stdout: new Stdout() as unknown as NodeJS.WriteStream,
    debug: true, exitOnCtrlC: false, patchConsole: false });
  mounted.push(instance);
  return { emit, instance, Harness, states };
}

describe('advisory provider diagnostics', () => {
  it('does not block rendering or take focus when discovery eventually reports a missing model', async () => {
    let resolve!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(done => { resolve = done; })));
    const { emit } = setup();
    await settle();
    expect(fetch).toHaveBeenCalledOnce();
    expect(emit).not.toHaveBeenCalled();
    resolve(Response.json({ models: [] }));
    await settle();
    expect(emit).toHaveBeenCalledOnce();
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'status_message', data: {
      severity: 'error',
      message: 'http://fixture.invalid does not list the model fixture. Choose one with /model.',
    } }));
  });

  it('tells a server that refuses from one that is not there', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })));
    const { emit, states } = setup();
    await settle();
    expect(states.at(-1)).toBe('refused');
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ data: {
      severity: 'error',
      message: 'http://fixture.invalid refused the API key (HTTP 401). Check it with /connections.',
    } }));
  });

  it('aborts and ignores stale discovery on configuration changes and unmount', async () => {
    const requests: Array<{ signal: AbortSignal; resolve: (response: Response) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((_url, options) => new Promise<Response>(resolve => {
      requests.push({ signal: options.signal, resolve });
    })));
    const { emit, instance, Harness, states } = setup();
    await settle();
    instance.rerender(<Harness value={{ ...config, model: 'new-model' }}/>);
    await settle();
    expect(requests[0]!.signal.aborted).toBe(true);
    requests[0]!.resolve(Response.json({ models: [] }));
    await settle();
    expect(emit).not.toHaveBeenCalled();
    expect(states).toEqual(['checking']);
    instance.unmount();
    await settle();
    expect(requests[1]!.signal.aborted).toBe(true);
    requests[1]!.resolve(Response.json({ models: [] }));
    await settle();
    expect(emit).not.toHaveBeenCalled();
  });

  it('reports unavailable endpoints without a selector and skips disabled diagnostics', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const disabled = setup(false);
    await settle();
    expect(fetch).not.toHaveBeenCalled();
    expect(disabled.states).toEqual([]);
    const { emit, states } = setup();
    await settle();
    expect(states.at(-1)).toBe('unreachable');
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'status_message', data: {
      severity: 'error',
      message: 'Could not reach http://fixture.invalid: offline. Start the server, or choose another with /config setup.',
    } }));
  });
});
