import React from 'react';
import { Text } from 'ink';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount } from '../../components/__tests__/helpers/keys.js';
import { ActivityProvider } from '../../contexts/ActivityContext.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { ActivityEventType } from '@shared/index.js';
import { useBackgroundProcesses } from '../useBackgroundProcesses.js';

afterEach(() => { vi.restoreAllMocks(); });

function Count() {
  return <Text>running {useBackgroundProcesses()}</Text>;
}

describe('the number of running commands', () => {
  it('includes the commands of agents, which report on streams of their own', async () => {
    const processes: Array<{ status: string }> = [];
    vi.spyOn(ServiceRegistry.getInstance(), 'get').mockImplementation(name =>
      (name === 'bash_process_manager' ? { listProcesses: () => processes } : null) as never);
    const stream = new ActivityStream();
    const agent = stream.createScoped('call');
    const view = mount(<ActivityProvider activityStream={stream}><Count/></ActivityProvider>);
    expect(view.frame()).toContain('running 0');
    processes.push({ status: 'running' });
    agent.emit({ id: 'command', type: ActivityEventType.TOOL_CALL_END, timestamp: Date.now(), data: { toolName: 'bash' } } as never);
    await vi.waitFor(() => expect(view.frame()).toContain('running 1'));
    processes[0]!.status = 'exited';
    agent.emit({ id: 'exit', type: ActivityEventType.BACKGROUND_PROCESS_EXIT, timestamp: Date.now(), data: {} } as never);
    await vi.waitFor(() => expect(view.frame()).toContain('running 0'));
  });
});
