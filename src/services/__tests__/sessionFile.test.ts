import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emptySemanticCheckpoint } from '../../agent/compaction/types.js';
import type { Message } from '../../types/index.js';
import { UnreadableFileError } from '../../utils/jsonFile.js';
import { SessionManager } from '../SessionManager.js';

const said: Message[] = [{ id: 'one', role: 'user', content: 'hello', timestamp: 1 }];
const session = {
  id: 'kept', name: 'kept', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
  working_dir: '/tmp/project', messages: said, transcript_segments: [], transcript_tail: said,
};
const checkpoint = { id: 'c', source: { messageIds: ['one'], digest: 'd' }, semanticState: emptySemanticCheckpoint() };

let dir: string;
let sessions: SessionManager;
const path = () => join(dir, 'kept.json');
const write = async (contents: unknown): Promise<string> => {
  const text = JSON.stringify(contents);
  await fs.writeFile(path(), text);
  return text;
};
beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'ally-session-'));
  sessions = new SessionManager({ sessionsDir: dir });
  await sessions.initialize();
});
afterEach(async () => {
  await sessions.cleanup();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('a session file', () => {
  it('is handed on with what is not known in it, and saved again with it', async () => {
    await write({ ...session, later_field: { nested: true } });
    expect((await sessions.loadSession('kept'))!.transcript).toEqual(said);
    await sessions.updateMetadata('kept', { title: 'Greeting' });
    expect(JSON.parse(await fs.readFile(path(), 'utf8'))).toMatchObject({
      later_field: { nested: true }, metadata: { title: 'Greeting' }, transcript_tail: said,
    });
  });

  it('keeps earlier provider calls with JSON-encoded object arguments readable', async () => {
    const call = { id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } };
    const messages = [...said, { role: 'assistant', content: '', tool_calls: [call] }];
    await write({ ...session, messages, transcript_tail: messages });
    expect((await sessions.loadSession('kept'))!.transcript).toEqual(messages);
  });

  it('is known by the name of its file, also when that is a copy', async () => {
    await write(session);
    await fs.copyFile(path(), join(dir, 'copy.json'));
    expect((await sessions.getSessionsInfo()).map(info => info.session_id).sort()).toEqual(['copy', 'kept']);
  });

  it('holds the state that the next start goes on from', async () => {
    await sessions.createSession('new');
    await sessions.saveSession('new', said);
    expect((await new SessionManager({ sessionsDir: dir }).getSessionData('new'))).toMatchObject({ messages: said, transcript: said });
  });

  const { transcript_tail: _tail, ...withoutTail } = session;
  const { userDirections: _directions, ...withoutDirections } = checkpoint.semanticState;
  it.each([
    ['no object', [session], /does not hold an object/],
    ['no working directory', { ...session, working_dir: undefined }, /"working_dir" is not a text/],
    ['no transcript', withoutTail, /"transcript_tail" is not the list it should be/],
    ['the whole transcript in one field', { ...withoutTail, transcript: said }, /"transcript" does not belong/],
    ['a message that is none', { ...session, messages: ['hello'] }, /"messages"/],
    ['a broken tool call', { ...session, messages: [{ role: 'assistant', content: '', tool_calls: [null] }] }, /"messages"/],
    ['a call with non-object JSON arguments', { ...session, messages: [{ role: 'assistant', content: '',
      tool_calls: [{ id: 'c1', function: { name: 'read', arguments: '[]' } }] }] }, /"messages"/],
    ['a malformed thought', { ...session, transcript_tail: [{ ...said[0], thinking: {} }] }, /"transcript_tail"/],
    ['an invalid submitted prompt', { ...session, messages: [{ ...said[0], metadata: { submittedContent: [] } }] }, /"messages"/],
    ['a damaged direction', { ...session, conversation_checkpoint: {
      ...checkpoint, semanticState: { ...checkpoint.semanticState, userDirections: [{ text: 'hello', sourceMessageIds: null }] },
    } }, /"conversation_checkpoint"/],
    ['a damaged artifact', { ...session, conversation_checkpoint: {
      ...checkpoint, semanticState: { ...checkpoint.semanticState, artifacts: [null] },
    } }, /"conversation_checkpoint"/],
    ['a broken replay', { ...session, provider_state: { kind: 'openai-responses', items: null } }, /"provider_state"/],
    ['a summary without the directions of the user',
      { ...session, conversation_checkpoint: { ...checkpoint, semanticState: withoutDirections } }, /"conversation_checkpoint" is incomplete/],
    ['a transcript beside the one it refers to', { ...session, transcript: said }, /"transcript" does not belong/],
    ['a message without text', { ...session, transcript_tail: [{ role: 'user', content: 7 }] }, /"transcript_tail"/],
    ['a time that is none', { ...session, updated_at: 'yesterday' }, /"updated_at" is not a time/],
    ['a title that is no text', { ...session, metadata: { title: { en: 'x' } } }, /"metadata" is incomplete/],
    ['todos that are none', { ...session, todos: [null] }, /"todos" is incomplete/],
    ['directories that are none', { ...session, additional_directories: [{}] }, /"additional_directories" is incomplete/],
  ])('with %s is neither read nor written over, and is named in the list', async (_what, contents, reason) => {
    const saved = await write(contents);
    await expect(sessions.loadSession('kept')).rejects.toThrow(UnreadableFileError);
    await expect(sessions.loadSession('kept')).rejects.toThrow(reason);
    expect(await sessions.saveSession('kept', said)).toBe(false);
    expect(await sessions.updateMetadata('kept', { title: 'x' })).toBe(false);
    expect(await sessions.getSessionsInfo()).toMatchObject([{ session_id: 'kept', unreadable: expect.stringMatching(reason) }]);
    expect(await fs.readFile(path(), 'utf8')).toBe(saved);
  });
});
