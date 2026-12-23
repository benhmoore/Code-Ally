import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Agent } from '@agent/Agent.js';
import { commandSession } from '@agent/commands/__tests__/helpers/commandSession.js';
import { DEFAULT_CONFIG } from '@config/defaults.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { ActivityEventType as E } from '@shared/index.js';
import { mount } from '../../components/__tests__/helpers/keys.js';
import { ActivityProvider } from '../../contexts/ActivityContext.js';
import type { AppActions, AppState } from '../../contexts/AppContext.js';
import { useActivitySubscriptions } from '../useActivitySubscriptions.js';

const registry = ServiceRegistry.getInstance();
const register = (services: Record<string, unknown>) =>
  Object.entries(services).forEach(([name, service]) => registry.registerInstance(name as 'agent', service as never));
let stream: ActivityStream;
const actions = {
  addMessage: vi.fn(), updateConfig: vi.fn(), clearRewindNotices: vi.fn(), repaintConversationSurface: vi.fn(), setContextUsage: vi.fn(),
};

beforeEach(async () => {
  stream = new ActivityStream();
  register({ activity_stream: stream });
  function Harness() {
    useActivitySubscriptions({ activeSubAgents: [] } as unknown as AppState, actions as unknown as AppActions, {} as Agent);
    return null;
  }
  await mount(<ActivityProvider activityStream={stream}><Harness/></ActivityProvider>)();
});
afterEach(() => {
  registry['_services'].clear();
  vi.clearAllMocks();
});

it('adopts a new endpoint with its own key, which the event leaves out', () => {
  register({ config_manager: { getConfig: () => ({ ...DEFAULT_CONFIG, endpoint: 'http://new', api_key: 'new-key' }) } });
  stream.emit({ id: 'changed', type: E.CONFIG_UPDATED, timestamp: 1, data: { endpoint: 'http://new' } });
  expect(actions.updateConfig).toHaveBeenCalledWith({ endpoint: 'http://new', api_key: 'new-key' });
});

it('applies a setting once while the frontend adopts its notification', async () => {
  let config = { ...DEFAULT_CONFIG };
  const applied = vi.fn();
  register({
    config_manager: {
      getConfig: () => ({ ...config }),
      parseKeyValue: () => ({ key: 'temperature', valueString: '0.5' }),
      setFromString: async () => {
        const oldValue = config.temperature;
        config = { ...config, temperature: 0.5 };
        return { key: 'temperature', oldValue, newValue: 0.5 };
      },
    },
    agent: { applyConfigUpdates: applied },
  });
  await commandSession({}, {}, registry).run('/config set temperature=0.5');
  expect(applied).toHaveBeenCalledExactlyOnceWith({ temperature: 0.5 });
  expect(actions.updateConfig).toHaveBeenCalledExactlyOnceWith({ temperature: 0.5 });
});

it('starts over when the conversation is cleared', () => {
  const setTodos = vi.fn();
  register({ todo_manager: { setTodos } });
  stream.emit({ id: 'clear', type: E.CONVERSATION_CLEAR, timestamp: 1, data: {} });
  expect(setTodos).toHaveBeenCalledWith([]);
  expect(actions.repaintConversationSurface).toHaveBeenCalledOnce();
  expect(actions.setContextUsage).toHaveBeenCalledWith(0);
});
