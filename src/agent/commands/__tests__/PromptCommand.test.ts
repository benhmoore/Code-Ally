import { describe, expect, it, vi } from 'vitest';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { PromptCommand } from '../PromptCommand.js';
import type { CommandExecutionContext } from '../types.js';

const saved = { id: 'notes', title: 'Release notes', content: 'Write the notes', createdAt: 1 };
function setup(messages: Message[] = []) {
  const library = { getPrompt: async (id: string) => id === saved.id ? saved : undefined, deletePrompt: vi.fn(async () => true) };
  const services: Record<string, unknown> = { agent: { getMessages: () => messages }, prompt_library_manager: library };
  const registry = { get: (name: string) => services[name] } as unknown as ServiceRegistry;
  const run = (args: string[], context?: Partial<CommandExecutionContext>) =>
    new PromptCommand().execute(args, [], registry, context as CommandExecutionContext);
  return { library, run };
}

it('puts a saved prompt in the input and says which one it could not find', async () => {
  const { run } = setup();
  expect(await run(['notes'])).toEqual({ kind: 'insert', text: 'Write the notes' });
  expect(await run(['nosuch'])).toEqual({ kind: 'error', message: 'No saved prompt "nosuch". Use /prompt to choose one.' });
});

it('deletes at a terminal only what someone agreed to', async () => {
  const { run, library } = setup();
  const asked = await run(['delete', 'notes'], { interactive: true });
  expect(asked).toMatchObject({ kind: 'confirm', confirmation: { question: 'Delete prompt "Release notes"?', verb: 'Delete' } });
  expect(library.deletePrompt).not.toHaveBeenCalled();
  if (asked.kind === 'confirm') await asked.confirmation.run(new AbortController().signal);
  expect(library.deletePrompt).toHaveBeenCalledExactlyOnceWith('notes');
  // Nothing is asked about a prompt that is not there.
  expect(await run(['delete', 'nosuch'], { interactive: true })).toMatchObject({ kind: 'error' });
});

describe('/prompt add', () => {
  it('starts from a sent message when there is one', async () => {
    const { run } = setup([{ role: 'user', content: 'Hook context', metadata: { submittedContent: '<system-reminder> test' } }]);
    expect(await run(['add'])).toEqual({ kind: 'open', surface: { kind: 'newPrompt' } });
  });

  it('opens a blank prompt when nothing was submitted', async () => {
    const { run } = setup([{ role: 'user', content: 'Update', metadata: { backgroundTaskResult: true } }]);
    expect(await run(['add'])).toEqual({ kind: 'open', surface: { kind: 'promptEditor' } });
  });
});
