import { vi } from 'vitest';
import type { Agent } from '@agent/Agent.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { AppActions } from '../../contexts/AppContext.js';
import type { SurfaceContext } from '../context.js';

/** Only the services a surface is allowed to use in a test. */
export function registryOf(services: Record<string, unknown>): ServiceRegistry {
  const get = (name: string) => services[name];
  return {
    get,
    getRequired: get,
    getSkillManager: () => get('skill_manager'),
    getPromptLibraryManager: () => get('prompt_library_manager'),
  } as unknown as ServiceRegistry;
}

export function contextOf(services: Record<string, unknown>, { agent = {} }: { agent?: object } = {}) {
  return {
    registry: registryOf(services),
    agent: agent as Agent,
    actions: {
      clearRewindNotices: vi.fn(), repaintConversationSurface: vi.fn(), setContextUsage: vi.fn(), addRewindNotice: vi.fn(),
    } as unknown as AppActions,
    child: false,
    insert: vi.fn<(text: string) => void>(),
    resume: vi.fn<(id: string) => Promise<void>>(async () => {}),
  } satisfies SurfaceContext;
}
