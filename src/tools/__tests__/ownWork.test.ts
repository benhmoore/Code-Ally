import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ActivityStream } from '../../services/ActivityStream.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import { AgentTool } from '../AgentTool.js';
import { BashTool } from '../BashTool.js';
import { CancelAgentTool } from '../CancelAgentTool.js';
import { KillShellTool } from '../KillShellTool.js';

beforeEach(async () => { await ServiceRegistry.getInstance().shutdown(); });
afterEach(async () => { await ServiceRegistry.getInstance().shutdown(); });

it('recognises only shells and agents started by the calling agent', () => {
  const registry = ServiceRegistry.getInstance();
  registry.registerInstance('bash_process_manager', { getProcess: (id: string) => id === 'shell-1' ? { ownerId: 'main' } : undefined } as any);
  registry.registerInstance('background_agent_manager', { findTask: (id: string) => id === 'agent-1' ? { ownerId: 'main' } : undefined } as any);
  const shell = new KillShellTool(new ActivityStream());
  const agent = new CancelAgentTool(new ActivityStream());
  expect(shell.controlsOwnWork({ shell_id: 'shell-1' }, 'main')).toBe(true);
  expect(shell.controlsOwnWork({ shell_id: 'shell-1' }, 'other')).toBe(false);
  expect(shell.controlsOwnWork({ shell_id: 'unknown' }, 'main')).toBe(false);
  expect(agent.controlsOwnWork({ agent_id: 'agent-1' }, 'main')).toBe(true);
  expect(agent.controlsOwnWork({ agent_id: 'agent-1' }, 'other')).toBe(false);
  expect(agent.controlsOwnWork({ agent_id: 'unknown' }, 'main')).toBe(false);
});

it('offers the tools that act on a handle only when a handle was returned', () => {
  const bash = new BashTool(new ActivityStream());
  expect(bash.companionTools({ success: true, error: '', shell_id: 'shell-1' })).toEqual(['bash-output', 'kill-shell']);
  expect(bash.companionTools({ success: true, error: '' })).toEqual([]);
  const agent = new AgentTool(new ActivityStream());
  expect(agent.companionTools({ success: true, error: '' })).toEqual(['wait', 'cancel-agent']);
  expect(agent.companionTools({ success: false, error: 'no' })).toEqual([]);
});

it('does not wake the caller for an exit it asked for', async () => {
  const clearWatched = vi.fn();
  const registry = ServiceRegistry.getInstance();
  registry.registerInstance('bash_process_manager', {
    getProcess: () => ({ status: 'running', startTime: Date.now(), command: 'npm run dev', pid: 1 }), killProcess: () => true,
  } as any);
  registry.registerInstance('background_task_registry', { clearWatched } as any);
  const result = await new KillShellTool(new ActivityStream()).execute({ shell_id: 'shell-1' });
  expect(result.success).toBe(true);
  expect(clearWatched).toHaveBeenCalledWith('shell-1');
});
