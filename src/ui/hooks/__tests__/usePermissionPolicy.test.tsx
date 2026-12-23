import React from 'react';
import { EventEmitter } from 'node:events';
import { Box, Text } from 'ink';
import { render } from '../../components/__tests__/helpers/keys.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { PermissionSnapshot } from '@services/PermissionPolicyService.js';
import { applyRuntimeConfigUpdates } from '@services/RuntimeConfigSync.js';
import { DEFAULT_CONFIG } from '@config/defaults.js';
import { usePermissionMode } from '../usePermissionPolicy.js';
import { BottomAlignedLayout } from '../../components/BottomAlignedLayout.js';
import { StatusIndicator } from '../../components/StatusIndicator.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ActivityProvider } from '../../contexts/ActivityContext.js';
import { Footer } from '../../shell/Footer.js';
import { KEY, mount, Owner, settle } from '../../components/__tests__/helpers/keys.js';
import { EMPTY_CONVERSATION, frozenConversation } from '../useConversationSelector.js';
import type { PermissionMode } from '../../../security/PermissionMode.js';

vi.mock('@services/RuntimeConfigSync.js', () => ({ applyRuntimeConfigUpdates: vi.fn() }));
const source = frozenConversation(EMPTY_CONVERSATION);
const FOOTER = { source, model: 'model metadata', child: false, diagnostics: { isDebugMode: false, currentFocus: null, debugStats: { heapMB: 0, tokensUsed: 0, tokensTotal: 0 } } } as unknown as Omit<React.ComponentProps<typeof Footer>, 'requestedMode' | 'onModeCycle'>;
class Output extends EventEmitter {
  columns = 100;
  rows = 24;
  frames: string[] = [];
  write = (frame: string) => {
    this.frames.push(frame);
    return true;
  };
}
const mounted: Array<{ unmount(): void }> = [];
afterEach(() => {
  mounted.splice(0).forEach(instance => instance.unmount());
  for (const key of ['permission_policy', 'config_manager']) ServiceRegistry.getInstance()['_services'].delete(key);
  vi.clearAllMocks();
});
function policy(initial: PermissionSnapshot) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish: (update: Partial<PermissionSnapshot>) => {
      snapshot = { ...snapshot, ...update };
      listeners.forEach(listener => listener());
    },
    listeners,
  };
}

describe('permission mode ownership', () => {
  it('replaces Thinking on the same row when isolated reviews start and finish', async () => {
    const source = policy({ requestedMode: 'auto', effectiveMode: 'auto', reviewing: false });
    ServiceRegistry.getInstance().registerInstance('permission_policy', source as never);
    const stdout = new Output();
    mounted.push(
      render(
        <ActivityProvider activityStream={new ActivityStream()}><BottomAlignedLayout
          historyKey={0}
          footer={
            <Box flexDirection="column">
              <StatusIndicator isProcessing/>
              <Text>Prompt</Text>
              <Footer {...FOOTER} requestedMode="auto" onModeCycle={() => {}} />
            </Box>
          }
        >
          {null}
        </BottomAlignedLayout></ActivityProvider>,
        { stdout: stdout as unknown as NodeJS.WriteStream, debug: true, patchConsole: false, exitOnCtrlC: false }
      )
    );
    const row = (frame: string) => frame.split('\n').findIndex(line => /Thinking|Reviewing operation/.test(line));
    await vi.waitFor(() => expect(row(stdout.frames.at(-1) ?? '')).toBeGreaterThan(0));
    const initial = row(stdout.frames.at(-1)!);
    const start = stdout.frames.length;
    for (const reviewing of [true, false, true, false]) {
      source.publish({ reviewing });
      await vi.waitFor(() => expect(stdout.frames.at(-1)?.includes('Reviewing operation')).toBe(reviewing));
      expect(stdout.frames.at(-1)?.includes('Thinking')).toBe(!reviewing);
    }
    for (const frame of stdout.frames.slice(start).filter(frame => frame.includes('Prompt'))) {
      expect(row(frame)).toBe(initial);
    }
  });

  /** Settings as the manager keeps them: what applies now, and what is on disk. */
  function settings(initial: PermissionMode) {
    let mode = initial;
    const saved: PermissionMode[] = [];
    const manager = {
      getConfig: () => ({ permission_mode: mode }),
      applyRuntimeOverrides: vi.fn((change: { permission_mode: PermissionMode }) => { mode = change.permission_mode; }),
      setValue: vi.fn(async (_key: string, value: PermissionMode) => { saved.push(value); }),
    };
    ServiceRegistry.getInstance().registerInstance('config_manager', manager as never);
    return { manager, saved, mode: () => mode };
  }
  function mountMode(requestedMode: PermissionMode) {
    const updateConfig = vi.fn();
    const notify = vi.fn();
    const seen = { controls: undefined as unknown as ReturnType<typeof usePermissionMode>, renders: 0 };
    function Editor() {
      seen.renders++;
      seen.controls = usePermissionMode(DEFAULT_CONFIG, { updateConfig }, notify);
      return null;
    }
    const press = mount(<ActivityProvider activityStream={new ActivityStream()}>
      <Editor/>
      <StatusIndicator isProcessing/>
      <Owner scope="composer"/>
      <Footer {...FOOTER} requestedMode={requestedMode} onModeCycle={() => seen.controls.cycle()}/>
    </ActivityProvider>, { columns: 100, rows: 24 });
    return { press, updateConfig, notify, seen };
  }

  it('does not render the prompt again for a review, which has a row of its own', async () => {
    const source = policy({ requestedMode: 'manual', effectiveMode: 'manual', reviewing: false });
    ServiceRegistry.getInstance().registerInstance('permission_policy', source as never);
    settings('manual');
    const { press, seen } = mountMode('manual');
    await press();
    const before = seen.renders;
    source.publish({ reviewing: true });
    await vi.waitFor(() => expect(press.frame()).toContain(' Reviewing operation'));
    const line = press.frame().split('\n').find(line => line.includes('Manual · shift+tab'))!;
    expect(line.indexOf('Manual')).toBe(1);
    expect(line).toContain('model metadata');
    expect(line).not.toContain('Reviewing operation');
    source.publish({ reviewing: false });
    await vi.waitFor(() => expect(press.frame()).not.toContain('Reviewing operation'));
    expect(seen.renders).toBe(before);
  });

  it('applies each press at once and ends where three of them lead, without waiting for the disk', async () => {
    const { manager, saved, mode } = settings('manual');
    const { press, updateConfig, notify } = mountMode('manual');
    let write!: () => void;
    manager.setValue.mockImplementationOnce(async (_key, value) => {
      await new Promise<void>(resolve => { write = resolve; });
      saved.push(value);
    });
    await press(KEY.shiftTab);
    expect(mode()).toBe('auto');
    await press(`${KEY.shiftTab}${KEY.shiftTab}`);
    const applied = ['auto', 'allow-all', 'manual'].map(permission_mode => ({ permission_mode }));
    expect(updateConfig.mock.calls.map(([change]) => change)).toEqual(applied);
    expect(vi.mocked(applyRuntimeConfigUpdates).mock.calls.map(([, change]) => change)).toEqual(applied);
    write();
    await settle();
    // Only the last one still had to be written.
    expect(saved).toEqual(['auto', 'manual']);
    expect(notify).not.toHaveBeenCalled();
  });

  it('says what the mode is where that cannot be seen', async () => {
    settings('manual');
    const { press, seen, notify } = mountMode('manual');
    await press();
    seen.controls.cycle(true);
    expect(notify).toHaveBeenCalledExactlyOnceWith('Permission mode: Auto');
  });

  it('goes back to what is on disk when it cannot be saved, and keeps a fallback to Manual in view', async () => {
    const source = policy({ requestedMode: 'auto', effectiveMode: 'manual', reviewing: false, fallbackReason: 'Reviewer offline' });
    ServiceRegistry.getInstance().registerInstance('permission_policy', source as never);
    const { manager, mode } = settings('auto');
    let fail!: () => void;
    manager.setValue.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(new Error('Read-only config')); }));
    const { press, updateConfig, notify, seen } = mountMode('auto');
    await press();
    expect(press.frame()).toContain('Reviewer offline');
    expect(press.frame()).toContain('Auto → Manual');
    await press(KEY.shiftTab, KEY.shiftTab);
    expect(mode()).toBe('manual');
    fail();
    await settle();
    expect(notify).toHaveBeenCalledExactlyOnceWith('Permission mode not changed: Read-only config', { failed: true });
    expect(mode()).toBe('auto');
    expect(updateConfig).toHaveBeenLastCalledWith({ permission_mode: 'auto' });
    expect(seen.controls.effectiveMode).toBe('manual');
    // The next press starts over.
    await press(KEY.shiftTab);
    expect(mode()).toBe('allow-all');
  });
});
