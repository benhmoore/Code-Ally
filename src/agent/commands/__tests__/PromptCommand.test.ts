import { describe, expect, it, vi } from 'vitest';
import { ActivityEventType, type Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { PromptCommand } from '../PromptCommand.js';

async function addPrompt(messages: Message[]) {
  const emit = vi.fn();
  const services: Record<string, unknown> = {
    agent: { getMessages: () => messages },
    activity_stream: { emit },
    prompt_library_manager: {},
  };
  await new PromptCommand().execute(['add'], [], { get: (name: string) => services[name] } as unknown as ServiceRegistry);
  return emit.mock.calls[0]?.[0];
}

describe('/prompt add', () => {
  it('offers only submitted text, including genuine prompts quoting internal-looking messages', async () => {
    const user: Message = { role: 'user', content: 'Hook context', metadata: { submittedContent: '<system-reminder> test' } };
    const event = await addPrompt([
      { role: 'user', content: 'Agent report', metadata: { source: 'agent' } },
      user,
      { role: 'user', content: 'Observation', metadata: { visionObservation: true } },
    ]);
    expect(event.type).toBe(ActivityEventType.PROMPT_MESSAGE_SELECT_REQUEST);
    expect(event.data.messages.map((message: Message) => message.content)).toEqual(['<system-reminder> test']);
    expect(event.data.selectedIndex).toBe(0);
    expect(user.content).toBe('Hook context');
  });

  it('opens a blank prompt when there are no submissions', async () => {
    const event = await addPrompt([{ role: 'user', content: 'Update', metadata: { backgroundTaskResult: true } }]);
    expect(event.type).toBe(ActivityEventType.PROMPT_ADD_REQUEST);
    expect(event.data.content).toBe('');
  });
});
