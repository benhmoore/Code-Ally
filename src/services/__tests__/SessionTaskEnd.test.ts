/** Work that a call left running can end when its conversation is no longer the open one. */
import { mkdtemp, readFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message, TaskEnd } from '../../types/index.js';
import { marksOf } from '../../utils/conversationMarks.js';
import { SessionManager } from '../SessionManager.js';

const work = { id: 'shell-1', callId: 'call', startTime: Date.now() - 1000 };
const end: TaskEnd = { status: 'error', endTime: 500, error: 'Command exited with code 3' };
const started: Message[] = [
  { id: 'ask', role: 'user', content: 'Run it', timestamp: 1 },
  { id: 'run', role: 'assistant', content: '', timestamp: 2, tool_calls: [{ id: 'call', type: 'function', function: { name: 'bash', arguments: { command: 'exit 3' } } }] },
  { id: 'ran', role: 'tool', content: 'started', timestamp: 3, tool_call_id: 'call', metadata: { tool_result: { call: { content: 'started', task: 'shell-1' } } } },
];
const talk = (count: number, from = 0): Message[] => Array.from({ length: count }, (_, index) => ({
  id: `talk-${from + index}`, role: index % 2 ? 'assistant' : 'user', content: `message ${from + index}`, timestamp: 10 + index,
}));

describe('the end of work in a session that is not open', () => {
  let dir: string;
  const managers: SessionManager[] = [];
  const open = async (): Promise<SessionManager> => {
    const manager = new SessionManager({ sessionsDir: dir });
    await manager.initialize();
    managers.push(manager);
    return manager;
  };
  const transcript = async (manager: SessionManager, name: string) => (await manager.loadSession(name))!.transcript!;
  const ends = async (manager: SessionManager, name: string) => (await transcript(manager, name)).flatMap(marksOf);

  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'ally-task-end-')); });
  afterEach(async () => {
    await Promise.all(managers.splice(0).map(manager => manager.cleanup()));
    await rm(dir, { recursive: true, force: true });
  });

  it('is saved there, once, and leaves the open one alone', async () => {
    const manager = await open();
    await manager.createSession('first');
    await manager.autoSave(started);
    await manager.createSession('second');
    await manager.autoSave(talk(2));
    manager.recordTaskEnd(work, end);
    manager.recordTaskEnd(work, end);
    await manager.forceSave();
    expect(await ends(manager, 'first')).toEqual([{ kind: 'task', callId: 'call', ...end }]);
    expect((await transcript(manager, 'first')).slice(0, 3)).toEqual(started);
    expect(await ends(manager, 'second')).toEqual([]);
  });

  it('is saved with a call that was itself still waiting to be saved', async () => {
    const manager = await open();
    await manager.createSession('first');
    await utimes(join(dir, 'first.json'), 1, 1);
    await manager.autoSave(started);
    await manager.createSession('second');
    manager.recordTaskEnd(work, end);
    await manager.forceSave();
    expect(await ends(manager, 'first')).toHaveLength(1);
  });

  it('that cannot be saved does not keep the open session from being saved', async () => {
    const manager = await open();
    await manager.createSession('open');
    await manager.autoSave(talk(2));
    vi.spyOn(manager, 'listSessions').mockRejectedValueOnce(new Error('EMFILE'));
    manager.recordTaskEnd(work, end);
    await expect(manager.forceSave()).resolves.toBe(true);
    expect(await transcript(manager, 'open')).toHaveLength(2);
  });

  it('is found behind a long conversation, and does not make the session look used', async () => {
    const manager = await open();
    await manager.createSession('first');
    await manager.saveSession('first', started, [...started, ...talk(200)]);
    const { updated_at } = (await manager.loadSession('first'))!;
    await manager.createSession('second');
    manager.recordTaskEnd(work, end);
    await manager.forceSave();
    expect(await ends(manager, 'first')).toHaveLength(1);
    expect(await transcript(manager, 'first')).toHaveLength(204);
    expect((await manager.loadSession('first'))!.updated_at).toBe(updated_at);
  });

  it('is saved in what a rewind kept, and not twice where the conversation noted it itself', async () => {
    const manager = await open();
    await manager.createSession('first');
    await manager.saveSession('first', [...started, ...talk(2)]);
    await manager.replaceConversation(started, started, { kind: 'chat' }, 'talk-0');
    const kept = (await manager.listSessions()).find(name => name !== 'first')!;
    manager.recordTaskEnd(work, end, 'first');
    await manager.forceSave();
    expect(await ends(manager, kept)).toHaveLength(1);
    expect(await ends(manager, 'first')).toEqual([]);
  });

  it('does not bring back a deleted session, nor touch another call of the same name or an older session', async () => {
    const manager = await open();
    await manager.createSession('gone');
    await manager.saveSession('gone', started);
    await manager.createSession('namesake');
    await manager.saveSession('namesake', started.map(message => message.id === 'ran'
      ? { ...message, metadata: { tool_result: { call: { content: 'started', task: 'shell-2' } } } } : message));
    await manager.createSession('older');
    await manager.saveSession('older', started);
    await utimes(join(dir, 'older.json'), 1, 1);
    await manager.createSession('open');
    manager.recordTaskEnd(work, end);
    await manager.deleteSession('gone');
    await manager.forceSave();
    expect(await manager.listSessions()).toEqual(['namesake', 'older', 'open']);
    expect(await ends(manager, 'namesake')).toEqual([]);
    expect(await ends(manager, 'older')).toEqual([]);
  });

  it('gets along with another Ally that writes the same session', async () => {
    const [here, there] = [await open(), await open()];
    await here.createSession('shared');
    await here.saveSession('shared', started);
    await here.createSession('elsewhere');
    there.setCurrentSession('shared');
    let known = [...started];
    for (let turn = 0; turn < 10; turn += 1) {
      const said = talk(2, turn * 2);
      known = [...known, ...said];
      await there.autoSave(known, undefined, undefined, undefined, said);
      const saving = there.forceSave();
      here.recordTaskEnd({ ...work, id: turn === 4 ? work.id : 'unknown' }, end);
      await Promise.all([saving, here.forceSave()]);
    }
    const saved = await transcript(await open(), 'shared');
    expect(saved.filter(({ content }) => content).map(({ id }) => id)).toEqual(known.filter(({ content }) => content).map(({ id }) => id));
    expect(saved.flatMap(marksOf)).toHaveLength(1);
  });

  it('is saved before Ally closes, but not when closing is what ended it', async () => {
    const manager = await open();
    await manager.createSession('first');
    await manager.saveSession('first', started);
    await manager.createSession('second');
    manager.recordTaskEnd(work, end);
    await manager.cleanup();
    expect(await readFile(join(dir, 'first.json'), 'utf8')).toContain('"kind": "task"');
    await manager.saveSession('first', started);
    manager.recordTaskEnd(work, { status: 'cancelled', endTime: 900 });
    await manager.forceSave();
    expect(await ends(manager, 'first')).toEqual([]);
  });
});
