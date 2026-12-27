import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getProjectDataDir } from '@config/paths.js';
import type { PeerService } from '@services/PeerService.js';
import { action, service, type CommandSpec } from './spec.js';
import { done, failure, notice } from './CommandResult.js';

// Only the interactive shell initializes participation. Never trust a repository setting.
const panels = new WeakMap<PeerService, ReturnType<typeof createPanel>>();
function createPanel(peer: PeerService) {
  const dir = getProjectDataDir(peer.workspace);
  const marker = join(dir, 'peer-opt-out');
  const listeners = new Set<() => void>();
  let initialized = false;
  let state = { visible: false, project: !existsSync(marker), error: false };
  function update(change: Partial<typeof state>) {
    state = { ...state, ...change };
    listeners.forEach(listener => listener());
  }
  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async initialize() {
      if (initialized) return;
      initialized = true;
      if (state.project) await peer.setEnabled(true).catch(() => update({ error: true, visible: true }));
    },
    async configure(option = '') {
      if (option === 'close' || (!option && state.visible)) {
        update({ visible: false });
        return done;
      }
      if (option === 'on' || option === 'off') {
        await peer.setEnabled(option === 'on');
      } else if (/^alias \S+$/.test(option)) {
        await peer.setAlias(option.slice(6));
      } else if (option === 'wake on' || option === 'wake off') {
        if (!peer.enabled && option === 'wake on') return failure('Enable messaging with /peers on first');
        peer.autoWake = option === 'wake on';
      } else if (option === 'project on' || option === 'project off') {
        const project = option === 'project on';
        if (!project) {
          await mkdir(dir, { recursive: true, mode: 0o700 });
          await writeFile(marker, '', { mode: 0o600, flag: 'a' });
        } else await rm(marker, { force: true });
        update({ project });
      } else if (option) return failure('Use /peers [on|off|alias NAME|wake on/off|project on/off|close]');
      update({ visible: true, error: false });
      return option === 'wake on' ? notice('Auto-wake can start paid model turns from peer messages') : done;
    },
  };
}

export function peerPanel(peer: PeerService) {
  const panel = panels.get(peer) ?? createPanel(peer);
  panels.set(peer, panel);
  return panel;
}

export const peersCommand: CommandSpec = {
  name: 'peers', description: 'List local sessions or set on/off, alias, wake or project default',
  category: 'Core', scope: 'primary-conversation',
  actions: [action({
    args: [{ name: 'option', optional: true, rest: true }],
    run({ option }, context) {
      return peerPanel(service(context, 'peer_service', 'Session messaging')).configure(option);
    },
  })],
};

export const msgCommand: CommandSpec = {
  name: 'msg', description: 'Send text directly to a live session by alias or ID',
  category: 'Core', scope: 'primary-conversation',
  actions: [action({
    args: [{ name: 'peer' }, { name: 'text', rest: true }],
    async run({ peer, text }, context) {
      const messaging = service(context, 'peer_service', 'Session messaging');
      if (!messaging.enabled) return failure('Enable messaging with /peers on first');
      await messaging.refresh();
      messaging.send(peer, text);
      return done;
    },
  })],
};
