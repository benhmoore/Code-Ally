import React from 'react';
import { expect, it, vi } from 'vitest';
import { mount } from './mountMenu.js';
import { CommandMenu } from '../CommandMenu.js';
import { InstructionsCommand } from '@agent/commands/InstructionsCommand.js';
import { ConfigCommand } from '@agent/commands/ConfigCommand.js';
import { DEFAULT_CONFIG } from '@config/defaults.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';

const down = '\x1b[B';
const enter = '\r';

it.each([enter, '\x1b'])('defaults to cancel and closes on %s', async key => {
  const accept = vi.fn();
  const onClose = vi.fn();
  const press = mount(<CommandMenu registry={{} as ServiceRegistry} onClose={onClose}
    request={{ menu: 'confirm', description: 'Clear this conversation?', accept }}/>);
  await vi.waitFor(() => expect(press.frame()).toContain('Cancel'));
  await press(key);
  expect(onClose).toHaveBeenCalledOnce();
  expect(accept).not.toHaveBeenCalled();
});

it('uses masked input and sends a credential only after explicit review', async () => {
  const registry = { get: (name: string) => name === 'config_manager'
    ? { getConfig: () => ({ ...DEFAULT_CONFIG, api_key: 'old-credential' }) } : undefined } as ServiceRegistry;
  const save = vi.spyOn(ConfigCommand.prototype, 'execute').mockResolvedValue({ handled: true, confirmation: 'Saved' });
  try {
    const press = mount(<CommandMenu registry={registry} onClose={vi.fn()} request={{ menu: 'config' }}/>);
    await vi.waitFor(() => expect(press.frame()).toContain('Settings'));
    for (const key of [enter, down, down, enter, enter, 'private-token', enter]) {
      await press(key);
      expect(press.frame()).not.toMatch(/private-token|old-credential/);
    }
    expect(press.frame()).toContain('New credential');
    expect(save).not.toHaveBeenCalled();
    await press(down);
    await press(enter);
    expect(save).toHaveBeenCalledWith(['set', 'api_key="private-token"'], [], registry);
    expect(press.frame()).toContain('Saved');
  } finally {
    save.mockRestore();
  }
});

it('keeps a report readable even when its first line looks like an error', async () => {
  const view = vi.spyOn(InstructionsCommand.prototype, 'execute').mockResolvedValue({
    handled: true, response: 'Error: example from a manual\n' + 'detail\n'.repeat(40) + 'Last line',
  });
  try {
    const press = mount(<CommandMenu registry={{} as ServiceRegistry} onClose={vi.fn()}
      request={{ menu: 'instructions' }}/>, { columns: 60, rows: 15 });
    await vi.waitFor(() => expect(press.frame()).toContain('View instructions'));
    await press(enter);
    expect(press.frame()).toContain('Error: example from a manual');
    for (let i = 0; i < 7; i++) await press('\x1b[6~');
    expect(press.frame()).toContain('Last line');
    await press('\x1b');
    expect(press.frame()).toContain('View instructions');
  } finally {
    view.mockRestore();
  }
});
