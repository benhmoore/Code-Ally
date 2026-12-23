import { describe, expect, it, vi } from 'vitest';
import type { Message } from '@shared/index.js';
import { commandSession } from './helpers/commandSession.js';

const saved = { id: 'notes', title: 'Release notes', content: 'Write the notes', createdAt: 1 };
function setup(messages: Message[] = []) {
  const library = { getPrompt: async (id: string) => id === saved.id ? saved : undefined, deletePrompt: vi.fn(async () => true) };
  return { library, ...commandSession({ prompt_library_manager: library }, { getMessages: () => messages }) };
}

it('puts a saved prompt in the input and says which one it could not find', async () => {
  const { run } = setup();
  expect(await run('/prompt notes')).toEqual({ kind: 'insert', text: 'Write the notes' });
  expect(await run('/prompt nosuch')).toEqual({ kind: 'error', message: 'No saved prompt "nosuch". Use /prompt to choose one.' });
});

it('removes only what someone agreed to', async () => {
  const { run, confirm, library } = setup();
  await run('/prompt remove notes');
  expect(library.deletePrompt).not.toHaveBeenCalled();
  expect(await confirm('/prompt remove notes')).toEqual({ kind: 'notice', text: 'Removed prompt "Release notes"' });
  expect(library.deletePrompt).toHaveBeenCalledExactlyOnceWith('notes');
});

describe('/prompt add', () => {
  it('starts from a sent message when there is one', async () => {
    const { run } = setup([{ role: 'user', content: 'Hook context', metadata: { submittedContent: '<system-reminder> test' } }]);
    expect(await run('/prompt add')).toEqual({ kind: 'open', surface: { kind: 'newPrompt' } });
  });

  it('opens a blank prompt when nothing was submitted', async () => {
    const { run } = setup([{ role: 'user', content: 'Update', metadata: { backgroundTaskResult: true } }]);
    expect(await run('/prompt add')).toEqual({ kind: 'open', surface: { kind: 'promptEditor' } });
  });
});
