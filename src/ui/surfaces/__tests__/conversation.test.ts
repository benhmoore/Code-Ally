/** The surfaces that go back to something: sessions, earlier messages and file changes. */
import { describe, expect, it, vi } from 'vitest';
import { walk } from '../../pages/__tests__/helpers/walk.js';
import { rewindPage } from '../rewind.js';
import { sessionsPage } from '../sessions.js';
import { undoPage } from '../undo.js';
import { contextOf } from './context.js';

describe('sessions', () => {
  const session = (id: string, extra = {}) => ({
    session_id: id, display_name: `Session ${id}`, message_count: 1, last_modified_timestamp: Date.now(), working_dir: '/p', lastUserMessage: 'Fix it', ...extra,
  });
  const manager = (list: () => Promise<unknown[]>) => ({ getSessionsInfoByDirectory: list, getCurrentSession: () => 'b' });

  it('lists what there is to know about each and marks the open one', async () => {
    const at = walk(sessionsPage(contextOf({ session_manager: manager(async () => [session('a'), session('b', { display_name: '', message_count: 3, lastUserMessage: '' })]) })));
    expect(await at.rows()).toMatchObject([
      { id: 'a', label: 'Session a', meta: 'just now · 1 message', detail: 'Fix it', current: false },
      { id: 'b', label: 'Untitled session', meta: 'just now · 3 messages', detail: 'No message preview', current: true },
    ]);
  });

  it('names a session that cannot be read, which cannot be chosen', async () => {
    const at = walk(sessionsPage(contextOf({ session_manager: manager(async () => [session('a'), session('b', { unreadable: 'b.json cannot be read' })]) })));
    expect((await at.rows())[1]).toMatchObject({ label: 'Session b', unavailable: 'cannot be read', meta: undefined });
  });

  it('closes once the session is there and says why when it is not', async () => {
    const context = contextOf({ session_manager: manager(async () => [session('a')]) });
    context.resume.mockRejectedValueOnce(new Error('The session file is damaged'));
    const at = walk(sessionsPage(context));
    await at.choose('a');
    expect(await at.problem()).toBe('The session file is damaged');
    expect(at.close).not.toHaveBeenCalled();
    await at.choose('a');
    expect(context.resume).toHaveBeenLastCalledWith('a');
    expect(at.close).toHaveBeenCalledOnce();
  });

  it('tells a failure to read from having none', async () => {
    const list = vi.fn().mockRejectedValueOnce(new Error('disk unavailable')).mockResolvedValue([]);
    const at = walk(sessionsPage(contextOf({ session_manager: manager(list) })));
    expect(await at.problem()).toContain('disk unavailable');
    const empty = walk(sessionsPage(contextOf({ session_manager: manager(list) })));
    expect(await empty.page()).toMatchObject({ rows: [], empty: expect.stringContaining('No saved sessions') });
    expect(await walk(sessionsPage(contextOf({}))).problem()).toBeTruthy();
  });
});

const patch = (patch_number: number, file_path: string, timestamp = 1) => ({
  patch_number, file_path, timestamp: new Date(timestamp).toISOString(), operation_type: 'apply-patch', patch_file: 'patch',
});
const preview = (patch_number: number, file_path: string, current_content: string, predicted_content: string) => ({
  ...patch(patch_number, file_path), current_content, predicted_content, exists: current_content !== '', remains: predicted_content !== '',
});

describe('undo', () => {
  const setup = (contents: [before: string, after: string] = ['old\n', 'new\n']) => {
    const patches = {
      getRecentFileList: vi.fn(async () => [{ ...patch(7, 'src/a.ts', Date.now()), stats: { additions: 2, deletions: 1 } }]),
      previewSinglePatch: vi.fn(async () => preview(7, 'src/a.ts', contents[1], contents[0])),
      undoSinglePatch: vi.fn(async () => ({ success: true, reverted_files: ['src/a.ts'], failed_operations: [] as string[] })),
    };
    return { patches, at: walk(undoPage(contextOf({ patch_manager: patches }, { agent: { noteUndoneFiles: vi.fn() } }))) };
  };

  it('shows the change, undoes only on request, and returns to the list', async () => {
    const { patches, at } = setup();
    expect(await at.row('7')).toMatchObject({ label: 'src/a.ts', meta: 'Apply Patch +2 −1 · just now' });
    await at.choose('7');
    expect(await at.page()).toMatchObject({
      kind: 'report', title: 'Undo the change to src/a.ts?',
      body: { diffs: [{ path: 'src/a.ts', before: 'new\n', after: 'old\n' }] },
    });
    await at.choose('cancel');
    expect(patches.undoSinglePatch).not.toHaveBeenCalled();
    await at.choose('7', 'confirm');
    expect(patches.undoSinglePatch).toHaveBeenCalledWith(7);
    expect(at.notices).toEqual(['Restored 1 file: src/a.ts']);
    expect(await at.title()).toBe('Undo a file change');
  });

  it.each([
    [['', 'new\n'], 'The file will be deleted.'],
    [['old\n', ''], 'The file will be created again.'],
  ] as const)('says when a whole file comes or goes', async (contents, effect) => {
    const { at } = setup([...contents]);
    await at.choose('7');
    expect(await at.page()).toMatchObject({ text: effect });
  });

  it('stays on the change and says why when it cannot be undone', async () => {
    const { patches, at } = setup();
    patches.undoSinglePatch.mockResolvedValueOnce({ success: false, reverted_files: [], failed_operations: ['The file changed since'] });
    await at.choose('7', 'confirm');
    expect(await at.problem()).toContain('The file changed since');
    expect(await at.title()).toBe('Undo the change to src/a.ts?');
    expect(at.notices).toEqual([]);
  });
});

describe('rewind', () => {
  const messages = [
    { id: 'm1', role: 'user', content: 'First', timestamp: 10 },
    { id: 'm2', role: 'assistant', content: 'Done', timestamp: 15 },
    { id: 'm3', role: 'user', content: 'Second', timestamp: 20 },
  ];
  function setup(isThinking = false) {
    const work = { isThinking };
    const patches = {
      getPatchesSinceTimestamp: vi.fn(async (since: number) => [patch(1, 'a.ts', 12), patch(2, 'b.ts', 25), patch(3, 'b.ts', 26)]
        .filter(({ timestamp }) => Date.parse(timestamp) > since)),
      previewUndoSinceTimestamp: vi.fn(async () => [preview(3, 'b.ts', 'three\n', 'two\n'), preview(2, 'b.ts', 'two\n', 'one\n'), preview(1, 'a.ts', 'new\n', '')]),
      undoOperationsSinceTimestamp: vi.fn(async () => ({ success: true, reverted_files: ['b.ts', 'a.ts'], failed_operations: [] as string[] })),
    };
    const agent = {
      getMessages: () => messages,
      getSession: () => ({
        getSnapshot: () => ({ ...work, activeToolCalls: [] }),
        withIdleMutation: (operation: () => Promise<string>) => operation(),
      }),
      rewindToMessage: vi.fn(async () => 'First'),
      noteUndoneFiles: vi.fn(),
    };
    const todos = { setTodos: vi.fn() };
    const context = contextOf({ patch_manager: patches, todo_manager: todos }, { agent });
    return { patches, agent, context, work, at: walk(rewindPage(context)) };
  }

  it('starts on the latest message and says what changed after each, later turns included', async () => {
    const { at } = setup();
    const shown = await at.page();
    expect(shown.kind === 'list' && shown.selected).toBe('m3#0');
    expect((await at.rows()).map(({ id, detail }) => [id, detail])).toEqual([
      ['m1#0', '2 files changed since'],
      ['m3#0', 'Changed since: b.ts'],
    ]);
  });

  it('waits until Ally is idle', async () => {
    expect(await setup(true).at.problem()).toContain('still working');
    // It can also start again while someone reads.
    const { at, work, agent, patches } = setup();
    await at.choose('m1#0');
    work.isThinking = true;
    await at.choose('files');
    expect(await at.problem()).toContain('still working');
    expect(patches.undoOperationsSinceTimestamp).not.toHaveBeenCalled();
    expect(agent.rewindToMessage).not.toHaveBeenCalled();
  });

  it('shows the net change of each file and leaves the files alone unless asked', async () => {
    const { at, patches, context } = setup();
    await at.choose('m1#0');
    expect(await at.page()).toMatchObject({
      title: 'Rewind to "First"?',
      heading: 'What undoing the files changes',
      body: { diffs: [{ path: 'b.ts', before: 'three\n', after: 'one\n' }, { path: 'a.ts', before: 'new\n', after: '' }] },
    });
    expect((await at.rows()).map(({ id, label, detail }) => [id, label, detail])).toEqual([
      ['conversation', 'Rewind and keep the files', 'The files stay as they are.'],
      ['files', 'Rewind and undo 2 files (1 deleted)', 'Deletes a.ts.'],
      ['cancel', 'Cancel', undefined],
    ]);
    await at.choose('conversation');
    expect(patches.undoOperationsSinceTimestamp).not.toHaveBeenCalled();
    expect(context.insert).toHaveBeenCalledWith('First');
    expect(at.close).toHaveBeenCalledOnce();
  });

  it('undoes the files when asked and has the conversation tell of them', async () => {
    const { at, patches, agent } = setup();
    await at.choose('m1#0', 'files');
    expect(patches.undoOperationsSinceTimestamp).toHaveBeenCalledOnce();
    expect(agent.rewindToMessage).toHaveBeenCalledWith(0, { undoneFiles: [{ path: 'b.ts', outcome: 'restored' }, { path: 'a.ts', outcome: 'deleted' }], failedRestorations: [] });
  });

  it('names the files that can no longer be undone, beside those that can', async () => {
    const { at, patches } = setup();
    patches.previewUndoSinceTimestamp.mockResolvedValue([preview(1, 'a.ts', 'new\n', '')]);
    await at.choose('m1#0');
    expect(await at.page()).toMatchObject({ text: expect.stringMatching(/^Can no longer be undone, so left as is: b\.ts\. /), body: { diffs: [{ path: 'a.ts' }] } });
    await at.choose('cancel');
    patches.previewUndoSinceTimestamp.mockResolvedValue(null as never);
    await at.choose('m3#0');
    expect(await at.page()).toMatchObject({ body: { text: 'Can no longer be undone, so left as is: b.ts.' } });
    expect(await at.ids()).toEqual(['conversation', 'cancel']);
  });

  it('does not take unreadable file changes for none', async () => {
    const { at, patches } = setup();
    await at.page();
    patches.getPatchesSinceTimestamp.mockRejectedValue(new Error('unreadable archive'));
    patches.previewUndoSinceTimestamp.mockRejectedValue(new Error('unreadable archive'));
    await at.choose('m1#0');
    expect(await at.page()).toMatchObject({ body: { text: expect.stringContaining('could not be read') } });
    expect(await at.ids()).toEqual(['conversation', 'cancel']);
    await at.choose('cancel');
    expect((await at.row('m1#0')).detail).toBe('File changes unavailable');
  });
});
