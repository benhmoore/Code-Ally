import React, { useEffect, useReducer, useSyncExternalStore } from 'react';
import { Box, Text } from 'ink';
import type { PeerService } from '@services/PeerService.js';
import { peerPanel } from '@agent/commands/PeerCommands.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { usePeerUnread } from '../hooks/usePeerUnread.js';
import { joined } from '@utils/format.js';
import { useTheme } from '../theme/ThemeProvider.js';

export function PeerList({ service }: { service?: PeerService | null }) {
  return service ? <Panel peer={service}/> : null;
}

function Panel({ peer }: { peer: PeerService }) {
  const panel = peerPanel(peer);
  const unread = usePeerUnread();
  const theme = useTheme();
  const state = useSyncExternalStore(panel.subscribe, panel.snapshot);
  const [, redraw] = useReducer(n => n + 1, 0);
  const limit = Math.max(1, Math.min(6, Math.floor(useTerminalRows() / 5)));
  useEffect(() => {
    const unsubscribe = peer.subscribe(redraw);
    return unsubscribe;
  }, [peer]);
  const active = state.visible && peer.enabled;
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try { await peer.refresh(); } catch { /* Retry on next poll. */ }
      if (!stopped) timer = setTimeout(poll, 3000);
    }
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [active, peer]);
  if (!state.visible) return null;
  return <Box flexDirection="column">
    <Text wrap="truncate">{joined('Peers', active ? peer.alias : 'off', `${unread} unread`,
      `project default ${state.project ? 'on' : 'off'}`, `wake ${peer.autoWake ? 'on (paid turns)' : 'off'}`)}</Text>
    {state.error && <Text>Could not enable session messaging</Text>}
    {active && peer.peers.slice(0, limit).map(p => <Text key={p.id} wrap="truncate">{joined(p.alias, p.project, p.crossProject && 'other project', p.activity ?? 'live', p.id)}</Text>)}
    {active && !peer.peers.length && <Text {...theme.muted}>No live peers</Text>}
    {active && peer.peers.length > limit && <Text {...theme.muted}>+{peer.peers.length - limit} more</Text>}
    <Text {...theme.muted} wrap="truncate">{joined(active ? '/peers off' : '/peers on', active && '/msg NAME TEXT', '/peers alias NAME', '/peers close')}</Text>
  </Box>;
}
