import { describe, expect, it, vi } from 'vitest';
import { commandSession } from './helpers/commandSession.js';
import { peerPanel } from '../PeerCommands.js';
import type { PeerService } from '@services/PeerService.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@config/paths.js', async importOriginal => ({
  ...await importOriginal<typeof import('@config/paths.js')>(), getProjectDataDir: (path: string) => path,
}));

function setup(workspace = '/nonexistent') {
  const peer = {
    enabled: false, workspace, autoWake: false, refresh: vi.fn(), send: vi.fn(), setAlias: vi.fn(),
    setEnabled: vi.fn(async (enabled: boolean) => { peer.enabled = enabled; }),
  };
  return { peer, panel: peerPanel(peer as unknown as PeerService), ...commandSession({ peer_service: peer }) };
}

describe('interactive session messaging', () => {
  it('respects session off and never guesses on send errors', async () => {
    const { run, peer, panel } = setup();
    await panel.initialize();
    expect(peer.enabled).toBe(true);
    await run('/peers off');
    expect(panel.snapshot().visible).toBe(true);
    expect(await run('/msg API hello')).toMatchObject({ kind: 'error' });
    expect(peer.send).not.toHaveBeenCalled();
    await run('/peers on');
    await run('/peers alias UI');
    expect(peer.setAlias).toHaveBeenCalledWith('UI');
    expect(await run('/msg API hello world')).toEqual({ kind: 'none' });
    expect(peer.send).toHaveBeenCalledWith('API', 'hello world');
    peer.send.mockImplementation(() => { throw new Error('ambiguous'); });
    expect(await run('/msg API retry')).toEqual({ kind: 'error', message: 'ambiguous' });
    expect(await run('/peers wake on')).toMatchObject({ kind: 'notice' });
    await run('/peers off');
    expect(peer.enabled).toBe(false);
    await run('/peers close');
    expect(panel.snapshot().visible).toBe(false);
  });
  it('only persists project participation, not auto-wake', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'peer-settings-'));
    try {
      const { run } = setup(dir);
      await run('/peers project on');
      const next = setup(dir);
      await next.panel.initialize();
      expect(next.peer.enabled).toBe(true);
      await next.run('/peers project off');
      const disabled = setup(dir);
      await disabled.panel.initialize();
      expect(disabled.peer.enabled).toBe(false);
      await disabled.run('/peers project on');
      expect(setup(dir).panel.snapshot().project).toBe(true);
    } finally { await rm(dir, { recursive: true }); }
  });
});
