import React, { useEffect } from 'react';
import { EventEmitter } from 'node:events';
import { render } from 'ink';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '@agent/Agent.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { AgentRouting, useAgentRouting } from '../useAgentRouting.js';

class FakeStdout extends EventEmitter {
  columns = 100;
  rows = 30;
  isTTY = true;
  write = (): boolean => true;
}

const mounted: Array<{ unmount: () => void }> = [];

afterEach(() => {
  for (const instance of mounted.splice(0)) instance.unmount();
  const registry = ServiceRegistry.getInstance() as any;
  registry._services.clear();
  registry._descriptors.clear();
});

function fakeAgent(id: string): Agent {
  return {
    getInstanceId: () => id,
    getAgentName: () => id,
    getModelClient: () => ({ modelName: `${id}-model` }),
  } as Agent;
}

// State set from outside React's event system commits on a later scheduler
// task, so each step waits for the routing it expects rather than a fixed tick.
describe('useAgentRouting', () => {
  it('changes only the foreground route when entering and exiting a child', async () => {
    const main = fakeAgent('main-instance');
    const child = fakeAgent('child-instance');
    const registry = ServiceRegistry.getInstance();
    let current: AgentRouting | undefined;
    registry.registerInstance('agent', main);

    const Harness = () => {
      const routing = useAgentRouting(main);
      useEffect(() => { current = routing; }, [routing]);
      return null;
    };

    const instance = render(<Harness />, {
      stdout: new FakeStdout() as unknown as NodeJS.WriteStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    mounted.push(instance);
    await vi.waitFor(() => expect(current).toBeDefined());

    current!.selectForegroundConversation(child, 'task-id');
    await vi.waitFor(() => expect(current).toMatchObject({ primaryAgent: main, foregroundAgent: child, foregroundAgentId: 'task-id' }));

    current!.returnToPrimaryConversation();
    await vi.waitFor(() => expect(current).toMatchObject({ primaryAgent: main, foregroundAgent: main, foregroundAgentId: 'main' }));
  });

});
