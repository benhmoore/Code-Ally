import React from 'react';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { KeyScope } from '../../keys/KeyRouter.js';
import { render } from './helpers/keys.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SetupWizardView } from '../SetupWizardView.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { DEFAULT_CONFIG } from '@config/defaults.js';
import type { Config } from '@shared/index.js';

class Stdout extends EventEmitter {
  columns = 100;
  rows = 35;
  frames: string[] = [];
  write = (frame: string) => {
    this.frames.push(frame);
    return true;
  };
}
class Stdin extends PassThrough {
  isTTY = true;
  setRawMode() {
    return this;
  }
  ref() {
    return this;
  }
  unref() {
    return this;
  }
}
const mounted: Array<{ unmount: () => void }> = [];
afterEach(() => {
  mounted.splice(0).forEach(item => item.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function setup(overrides: Partial<Config> = {}, geometry = { columns: 100, rows: 35 }) {
  const config = {
    ...DEFAULT_CONFIG,
    provider: 'rapid-mlx' as const,
    endpoint: 'http://fixture:8888',
    model: 'saved-model',
    setup_completed: true,
    permission_mode: 'manual' as const,
    ...overrides,
  };
  const setValues = vi.fn(async (patch: Partial<Config>) => {
    Object.assign(config, patch);
  });
  const manager = { getConfig: () => ({ ...config }), setValues };
  vi.spyOn(ServiceRegistry.getInstance(), 'getRequired').mockReturnValue(manager as any);
  vi.spyOn(ServiceRegistry.getInstance(), 'get').mockImplementation(name =>
    name === 'config_manager' ? (manager as any) : null
  );
  const stdout = new Stdout();
  Object.assign(stdout, geometry);
  const stdin = new Stdin();
  const onComplete = vi.fn();
  const onSkip = vi.fn();
  const instance = render(<KeyScope scope="surface"><SetupWizardView onComplete={onComplete} onSkip={onSkip} /></KeyScope>, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  mounted.push(instance);
  const frame = () => stdout.frames.at(-1) ?? '';
  const see = async (text: string) => vi.waitFor(() => expect(frame()).toContain(text));
  const press = (key: string) => {
    stdin.write(key);
  };
  return { config, setValues, manager, onComplete, onSkip, instance, see, frame, press };
}
const models = () => Response.json({ data: [{ id: 'saved-model', capabilities: ['tools'] }] });
async function selectConnection(ui: ReturnType<typeof setup>) {
  await ui.see('Model provider');
  ui.press('\r');
  await ui.see('Server endpoint');
  ui.press('\r');
  await ui.see('API key');
  ui.press('\r');
}

describe('essential setup keyboard flow', () => {
  it('reports a committed save separately from activation failure and retries activation without another write', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => models())
    );
    const ui = setup();
    const client = {
      setEndpoint: vi.fn().mockImplementationOnce(() => {
        throw new Error('client unavailable');
      }),
    };
    vi.mocked(ServiceRegistry.getInstance().get).mockImplementation(name =>
      name === 'config_manager' ? (ui.manager as any) : name === 'model_client' ? (client as any) : null
    );
    await selectConnection(ui);
    await ui.see('3 / 6 · Model');
    ui.press('\r');
    await ui.see('Context window');
    ui.press('\r');
    await ui.see('Permissions');
    ui.press('\r');
    await ui.see('Review settings');
    ui.press('\r');
    await ui.see('Settings saved, but activation failed');
    expect(ui.setValues).toHaveBeenCalledOnce();
    ui.press('\r');
    await ui.see('Ready to code');
    expect(ui.setValues).toHaveBeenCalledOnce();
    expect(client.setEndpoint).toHaveBeenCalledTimes(2);
  });

  it('keeps model navigation and save controls visible in a 40 by 12 terminal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          data: Array.from({ length: 30 }, (_, index) => ({
            id: `model-${index}-${'long-model-name'.repeat(5)}`,
            capabilities: ['tools'],
          })),
        })
      )
    );
    const ui = setup({ setup_completed: false }, { columns: 40, rows: 12 });
    await selectConnection(ui);
    await ui.see('3 / 6 · Model');
    expect(ui.frame()).toContain('enter continue');
    expect(ui.frame().split('\n').length).toBeLessThanOrEqual(12);
    expect(ui.frame()).not.toContain('long-model-name'.repeat(5));
    ui.press('\r');
    await ui.see('Context window');
    expect(ui.frame()).toContain('32K');
    expect(ui.frame()).toContain('enter continue');
    expect(ui.frame().split('\n').length).toBeLessThanOrEqual(12);
    ui.press('\r');
    await ui.see('Permissions');
    ui.press('\r');
    await ui.see('Review settings');
    expect(ui.frame()).toContain('enter save');
    expect(ui.frame().split('\n').length).toBeLessThanOrEqual(12);
  });

  it('finishes activation once on Escape after save and does not cancel an admitted save', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => models())
    );
    const ui = setup();
    await selectConnection(ui);
    await ui.see('3 / 6 · Model');
    ui.press('\r');
    await ui.see('Context window');
    ui.press('\r');
    await ui.see('Permissions');
    ui.press('\r');
    await ui.see('Review settings');
    let finish!: () => void;
    ui.setValues.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finish = resolve;
        })
    );
    ui.press('\r');
    await ui.see('Saving settings');
    ui.press('\u001b');
    expect(ui.onSkip).not.toHaveBeenCalled();
    expect(ui.onComplete).not.toHaveBeenCalled();
    finish();
    await ui.see('Ready to code');
    ui.press('\u001b');
    await vi.waitFor(() => expect(ui.onComplete).toHaveBeenCalledOnce());
    ui.press('\u0003');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(ui.onComplete).toHaveBeenCalledOnce();
    expect(ui.onSkip).not.toHaveBeenCalled();
  });

  it('reviews and saves essentials while retaining existing preferences and secrets on rerun', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => models())
    );
    const ui = setup({
      api_key: 'saved-secret',
      temperature: 0.8,
      context_size: 65536,
      service_model: 'titles-model',
      permission_mode: 'allow-all',
      enable_idle_messages: false,
    });
    await selectConnection(ui);
    await ui.see('3 / 6 · Model');
    ui.press('\r');
    await ui.see('Context window');
    ui.press('\r');
    await ui.see('Permissions');
    ui.press('\r');
    await ui.see('Review settings');
    expect(ui.frame()).toContain('65,536');
    expect(ui.frame()).not.toContain('saved-secret');
    expect(ui.setValues).not.toHaveBeenCalled();
    ui.press('\r');
    await ui.see('Ready to code');
    expect(ui.setValues).toHaveBeenCalledOnce();
    expect(ui.config).toMatchObject({
      endpoint: 'http://fixture:8888',
      api_key: 'saved-secret',
      model: 'saved-model',
      context_size: 65536,
      temperature: 0.8,
      service_model: 'titles-model',
      permission_mode: 'allow-all',
      enable_idle_messages: false,
      setup_completed: true,
    });
    expect(ui.onComplete).not.toHaveBeenCalled();
    ui.press('\r');
    await vi.waitFor(() => expect(ui.onComplete).toHaveBeenCalledOnce());
  });

  it('selects Auto without a second model setup or readiness request', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async url => (String(url).endsWith('/v1/models') ? models() : Response.json({ models: [] })))
    );
    const ui = setup({
      permission_mode: 'auto',
    });
    await selectConnection(ui);
    await ui.see('3 / 6 · Model');
    ui.press('\r');
    await ui.see('Context window');
    ui.press('\r');
    await ui.see('Permissions');
    expect(ui.frame()).toContain('primary model');
    ui.press('\r');

    await ui.see('Permissions: Auto');
    expect(fetch).toHaveBeenCalledTimes(1);
    ui.press('\r');
    await vi.waitFor(() => expect(ui.setValues).toHaveBeenCalledWith(expect.objectContaining({ permission_mode: 'auto' })));
  });

  it('aborts discovery on Back and ignores a late result', async () => {
    let finish!: (response: Response) => void;
    let signal!: AbortSignal;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url, options) => {
        signal = options.signal;
        return new Promise<Response>(resolve => {
          finish = resolve;
        });
      })
    );
    const ui = setup();
    await selectConnection(ui);
    await ui.see('Connecting');
    ui.press('\u001b');
    await ui.see('Server endpoint');
    expect(signal.aborted).toBe(true);
    finish(models());
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(ui.frame()).toContain('Server endpoint');
    expect(ui.setValues).not.toHaveBeenCalled();
  });

  it('offers retry after connection failure and after save failure without losing choices', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(models()));
    const ui = setup();
    await selectConnection(ui);
    await ui.see('Connection needs attention');
    ui.press('\r');
    await ui.see('3 / 6 · Model');
    ui.press('\r');
    await ui.see('Context window');
    ui.press('\r');
    await ui.see('Permissions');
    ui.press('\r');
    await ui.see('Review settings');
    ui.setValues.mockRejectedValueOnce(new Error('disk full'));
    ui.press('\r');
    await ui.see('Settings were not saved: disk full');
    expect(ui.frame()).toContain('Review settings');
    ui.press('\r');
    await ui.see('Ready to code');
    expect(ui.setValues).toHaveBeenCalledTimes(2);
  });

  it('cancels model metadata validation and leaves from the first step one Escape at a time', async () => {
    let signal!: AbortSignal;
    let finish!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn((url, options) => {
        if (String(url).endsWith('/api/tags'))
          return Promise.resolve(Response.json({ models: [{ name: 'saved-model' }] }));
        signal = options.signal;
        return new Promise<Response>(resolve => {
          finish = resolve;
        });
      })
    );
    const ui = setup({ provider: 'ollama' });
    await selectConnection(ui);
    await ui.see('3 / 6 · Model');
    ui.press('\r');
    await ui.see('Checking tool support');
    ui.press('\u001b');
    await ui.see('3 / 6 · Model');
    expect(signal.aborted).toBe(true);
    finish(Response.json({ capabilities: ['tools'] }));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(ui.frame()).toContain('3 / 6 · Model');
    ui.press('\u001b');
    await ui.see('Server endpoint');
    ui.press('\u001b');
    await ui.see('Model provider');
    expect(ui.onSkip).not.toHaveBeenCalled();
    ui.press('\u001b');
    await vi.waitFor(() => expect(ui.onSkip).toHaveBeenCalledOnce());
    expect(ui.setValues).not.toHaveBeenCalled();
  });
});
