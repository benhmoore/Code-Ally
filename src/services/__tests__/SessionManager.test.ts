/**
 * SessionManager unit tests
 *
 * Tests session persistence, CRUD operations, cleanup, and metadata management
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SessionManager } from '../SessionManager.js';
import { Message } from '@shared/index.js';
import { markRecord } from '@utils/conversationMarks.js';

describe('SessionManager', () => {
  let tempDir: string;
  let sessionManager: SessionManager;

  beforeEach(async () => {
    // Create a temporary directory for test sessions
    tempDir = join(tmpdir(), `code-ally-sessions-test-${Date.now()}-${Math.random().toString(36).substring(7)}`);
    await fs.mkdir(tempDir, { recursive: true });

    // Create a new SessionManager instance
    // Note: SessionManager uses process.cwd()/.ally-sessions by default
    const SessionManagerModule = await import('../SessionManager.js');
    sessionManager = new SessionManagerModule.SessionManager({ maxSessions: 3 });

    // Override sessionsDir for testing
    (sessionManager as any).sessionsDir = tempDir;

    await sessionManager.initialize();
  });

  afterEach(async () => {
    await sessionManager.cleanup();

    // Cleanup temp directory
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch (error) {
      // Ignore cleanup errors
    }
  });

  describe('initialization', () => {
    it('should create sessions directory', async () => {
      await expect(fs.access(tempDir)).resolves.toBeUndefined();
    });

    it('should implement IService interface', () => {
      expect(typeof sessionManager.initialize).toBe('function');
      expect(typeof sessionManager.cleanup).toBe('function');
    });
  });

  describe('generateSessionName', () => {
    it('should generate unique session names', () => {
      const name1 = sessionManager.generateSessionName();
      const name2 = sessionManager.generateSessionName();

      expect(name1).toMatch(/^session_\d{8}T\d{6}_[a-f0-9]{8}$/);
      expect(name2).toMatch(/^session_\d{8}T\d{6}_[a-f0-9]{8}$/);
      expect(name1).not.toBe(name2);
    });
  });

  it.each(['', '.', '..', '../outside', 'nested/name', 'nested\\name', 'bad\0name'])('rejects non-component session identity %j', async name => {
    expect(() => sessionManager.setCurrentSession(name)).toThrow('cannot be the name of a session');
    await expect(sessionManager.loadSession(name)).rejects.toThrow('cannot be the name of a session');
    await expect(sessionManager.createSession(name)).rejects.toThrow('cannot be the name of a session');
    await expect(sessionManager.deleteSession(name)).rejects.toThrow('cannot be the name of a session');
  });

  it.each(['history', 'History', 'HISTORY'])('reserves command history identity %s before file access', async name => {
    const file = join(tempDir, 'history.json');
    const bytes = JSON.stringify([{ command: '/help', timestamp: 1 }]);
    await fs.writeFile(file, bytes);
    expect(() => sessionManager.setCurrentSession(name)).toThrow('cannot be the name of a session');
    await expect(sessionManager.createSession(name)).rejects.toThrow('cannot be the name of a session');
    await expect(sessionManager.loadSession(name)).rejects.toThrow('cannot be the name of a session');
    await expect(sessionManager.deleteSession(name)).rejects.toThrow('cannot be the name of a session');
    expect(await fs.readFile(file, 'utf8')).toBe(bytes);
  });

  it('deletes only the exact data directory for a session name containing .json', async () => {
    const name = 'history.json-review';
    await sessionManager.createSession(name);
    const owned = join(tempDir, name);
    const unrelated = join(tempDir, 'history-review.json');
    await fs.mkdir(owned);
    await fs.mkdir(unrelated);
    await fs.writeFile(join(owned, 'owned.txt'), 'owned');
    await fs.writeFile(join(unrelated, 'keep.txt'), 'keep');
    expect(await sessionManager.deleteSession(name)).toBe(true);
    await expect(fs.access(owned)).rejects.toThrow();
    expect(await fs.readFile(join(unrelated, 'keep.txt'), 'utf8')).toBe('keep');
  });

  describe('createSession', () => {
    it('refuses duplicate creation without replacing history or changing the current session', async () => {
      await sessionManager.createSession('original');
      await sessionManager.saveSession('original', [{ role: 'user', content: 'retain history' }]);
      await sessionManager.createSession('current');
      const originalPath = join(tempDir, 'original.json');
      const before = await fs.readFile(originalPath, 'utf8');
      await expect(sessionManager.createSession('original')).rejects.toMatchObject({ code: 'EEXIST' });
      expect(await fs.readFile(originalPath, 'utf8')).toBe(before);
      expect(sessionManager.getCurrentSession()).toBe('current');
    });

    it('should create a new session with auto-generated name', async () => {
      const sessionName = await sessionManager.createSession();

      expect(sessionName).toMatch(/^session_\d{8}T\d{6}_[a-f0-9]{8}$/);
      expect(await sessionManager.sessionExists(sessionName)).toBe(true);
    });

    it('should create a new session with custom name', async () => {
      const sessionName = await sessionManager.createSession('my-custom-session');

      expect(sessionName).toBe('my-custom-session');
      expect(await sessionManager.sessionExists('my-custom-session')).toBe(true);
    });

    it('should create session with correct structure', async () => {
      const sessionName = await sessionManager.createSession('test-session');
      const session = await sessionManager.loadSession(sessionName);

      expect(session).not.toBeNull();
      expect(session?.id).toBe('test-session');
      expect(session?.name).toBe('test-session');
      expect(session?.messages).toEqual([]);
      expect(session?.metadata).toEqual({});
      expect(session?.created_at).toBeDefined();
      expect(session?.updated_at).toBeDefined();
    });
  });

  describe('ensureCurrentSession', () => {
    it('should create exactly one session for concurrent callers', async () => {
      const results = await Promise.all([
        sessionManager.ensureCurrentSession(),
        sessionManager.ensureCurrentSession(),
        sessionManager.ensureCurrentSession(),
      ]);

      const names = new Set(results.map(r => r.sessionName));
      expect(names.size).toBe(1);
      expect(results.filter(r => r.created)).toHaveLength(1);
      expect(await sessionManager.listSessions()).toHaveLength(1);
      expect(sessionManager.getCurrentSession()).toBe(results[0]!.sessionName);
    });

    it('should reuse the existing session without creating another', async () => {
      await sessionManager.createSession('existing');

      const result = await sessionManager.ensureCurrentSession();

      expect(result).toEqual({ sessionName: 'existing', created: false });
      expect(await sessionManager.listSessions()).toHaveLength(1);
    });
  });

  describe('loadSession', () => {
    it('should load existing session', async () => {
      await sessionManager.createSession('load-test');
      const session = await sessionManager.loadSession('load-test');

      expect(session).not.toBeNull();
      expect(session?.name).toBe('load-test');
    });

    it('should return null for non-existent session', async () => {
      const session = await sessionManager.loadSession('does-not-exist');
      expect(session).toBeNull();
    });

    it('rejects a missing restore target instead of returning an empty conversation', async () => {
      await sessionManager.createSession('current');
      await expect(sessionManager.getSessionData('does-not-exist')).rejects.toThrow('Session not found');
      expect(sessionManager.getCurrentSession()).toBe('current');
    });

    it.each(['invalid json{', ''])('refuses invalid manifest %j without moving or deleting the source', async content => {
      const sessionPath = join(tempDir, 'corrupted.json');
      await fs.writeFile(sessionPath, content, 'utf-8');

      await expect(sessionManager.loadSession('corrupted')).rejects.toThrow();
      expect(await fs.readFile(sessionPath, 'utf8')).toBe(content);
      expect(await sessionManager.saveSession('corrupted', [{ role: 'user', content: 'replacement' }])).toBe(false);
      expect(await fs.readFile(sessionPath, 'utf8')).toBe(content);
    });
  });

  describe('saveSession', () => {
    it('should save messages to existing session', async () => {
      await sessionManager.createSession('save-test');

      const messages: Message[] = [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi there!' },
      ];

      const result = await sessionManager.saveSession('save-test', messages);
      expect(result).toBe(true);

      const session = await sessionManager.loadSession('save-test');
      expect(session?.messages).toEqual(messages);
    });

    it('requires explicit creation instead of recreating a missing session during save', async () => {
      const messages: Message[] = [
        { role: 'user', content: 'Hello' },
      ];

      const result = await sessionManager.saveSession('new-save-test', messages);
      expect(result).toBe(false);

      const session = await sessionManager.loadSession('new-save-test');
      expect(session).toBeNull();
    });

    it('should update timestamps', async () => {
      await sessionManager.createSession('timestamp-test');

      const session1 = await sessionManager.loadSession('timestamp-test');
      const originalTimestamp = session1?.updated_at;

      // Wait a bit
      await new Promise(resolve => setTimeout(resolve, 10));

      await sessionManager.saveSession('timestamp-test', [
        { role: 'user', content: 'Test' },
      ]);

      const session2 = await sessionManager.loadSession('timestamp-test');
      expect(session2?.updated_at).not.toBe(originalTimestamp);
    });
  });

  describe('replaceConversation', () => {
    it('retains the full pre-rewind branch independently of later source pruning', async () => {
      await sessionManager.createSession('branch-source');
      const original: Message[] = Array.from({ length: 450 }, (_, index) => ({
        id: `message-${index}`, role: index % 2 ? 'assistant' : 'user', content: `content ${index}`,
      }));
      await sessionManager.saveSession('branch-source', original, original);
      expect(await sessionManager.replaceConversation(original.slice(0, 2), original.slice(0, 2), { kind: 'chat' }, 'message-2')).toBe(true);
      expect(sessionManager.getCurrentSession()).toBe('branch-source');
      const files = (await fs.readdir(tempDir)).filter(file => file.endsWith('.json') && file !== 'branch-source.json');
      expect(files).toHaveLength(1);
      const branch = await sessionManager.loadSession(files[0]!.slice(0, -5));
      expect(branch?.metadata?.branchParent).toBe('branch-source');
      expect(branch?.metadata?.branchPointMessageId).toBe('message-2');
      expect(branch?.metadata?.title).toBe('Before rewind: content 448');
      expect(branch?.transcript).toEqual(original);
      expect((await sessionManager.loadSession('branch-source'))?.transcript).toEqual(original.slice(0, 2));
      await sessionManager.deleteSession('branch-source');
      expect((await sessionManager.loadSession(branch!.name))?.transcript).toEqual(original);
    });

    it('says once that a branch is from before a rewind', async () => {
      await sessionManager.createSession('again');
      await sessionManager.updateMetadata('again', { title: 'Before rewind: Fix the login' });
      const messages: Message[] = [{ id: 'u1', role: 'user', content: 'More' }];
      await sessionManager.saveSession('again', messages, messages);
      await sessionManager.replaceConversation([], [], { kind: 'chat' }, 'u1');
      const branch = (await sessionManager.getSessionsInfo()).find(({ session_id }) => session_id !== 'again');
      expect(branch?.display_name).toBe('Before rewind: Fix the login');
    });

    it('keeps the original history when the branch cannot be committed', async () => {
      await sessionManager.createSession('branch-failure');
      const original: Message[] = [{ id: 'u1', role: 'user', content: 'preserve me' }];
      await sessionManager.saveSession('branch-failure', original, original);
      const retain = vi.spyOn(sessionManager as any, 'retainConversationBranch').mockRejectedValueOnce(new Error('disk full'));
      try {
        expect(await sessionManager.replaceConversation([], [], { kind: 'chat' }, 'u1')).toBe(false);
        expect((await sessionManager.loadSession('branch-failure'))?.transcript).toEqual(original);
      } finally { retain.mockRestore(); }
    });

    it('durably truncates both the model window and full transcript', async () => {
      await sessionManager.createSession('replace-test');
      const original: Message[] = [
        { id: 'u1', role: 'user', content: 'first' },
        { id: 'a1', role: 'assistant', content: 'done' },
        { id: 'u2', role: 'user', content: 'second' },
        { id: 'a2', role: 'assistant', content: 'done again' },
      ];
      await sessionManager.saveSession('replace-test', original, original);

      const replacement = original.slice(0, 2);
      expect(await sessionManager.replaceConversation(replacement, replacement)).toBe(true);

      const resumed = await sessionManager.loadSession('replace-test');
      expect(resumed?.messages).toEqual(replacement);
      expect(resumed?.transcript).toEqual(replacement);
      expect(resumed?.provider_state).toEqual({ kind: 'chat' });
    });

    it('persists an empty rewind instead of retaining stale history', async () => {
      await sessionManager.createSession('replace-empty-test');
      const original: Message[] = [{ id: 'u1', role: 'user', content: 'first' }];
      await sessionManager.saveSession('replace-empty-test', original, original);

      expect(await sessionManager.replaceConversation([], [])).toBe(true);

      const resumed = await sessionManager.loadSession('replace-empty-test');
      expect(resumed?.messages).toEqual([]);
      expect(resumed?.transcript).toEqual([]);
    });
  });

  describe('sessionExists', () => {
    it('should return true for existing session', async () => {
      await sessionManager.createSession('exists-test');
      expect(await sessionManager.sessionExists('exists-test')).toBe(true);
    });

    it('should return false for non-existent session', async () => {
      expect(await sessionManager.sessionExists('does-not-exist')).toBe(false);
    });
  });

  describe('listSessions', () => {
    it.each(['history.json', 'History.json'])('excludes %s without hiding legitimate session names containing history.json', async historyFilename => {
      const name = 'history.json-review';
      await sessionManager.createSession(name);
      await sessionManager.saveSession(name, [{ role: 'user', content: 'Saved conversation' }]);
      const history = JSON.stringify([{ command: '/resume', timestamp: Date.now() }]);
      await fs.writeFile(join(tempDir, historyFilename), history);
      expect(await sessionManager.listSessions()).toEqual([name]);
      expect(await sessionManager.getSessionsInfo()).toHaveLength(1);
      expect(await fs.readFile(join(tempDir, historyFilename), 'utf8')).toBe(history);
    });

    it('should list all sessions', async () => {
      await sessionManager.createSession('session-1');
      await sessionManager.createSession('session-2');
      await sessionManager.createSession('session-3');

      const sessions = await sessionManager.listSessions();
      expect(sessions).toContain('session-1');
      expect(sessions).toContain('session-2');
      expect(sessions).toContain('session-3');
      expect(sessions.length).toBe(3);
    });

    it('should return empty array when no sessions exist', async () => {
      const sessions = await sessionManager.listSessions();
      expect(sessions).toEqual([]);
    });

    it('should return sorted sessions', async () => {
      await sessionManager.createSession('zebra');
      await sessionManager.createSession('alpha');
      await sessionManager.createSession('beta');

      const sessions = await sessionManager.listSessions();
      expect(sessions).toEqual(['alpha', 'beta', 'zebra']);
    });
  });

  describe('deleteSession', () => {
    it('should delete existing session', async () => {
      await sessionManager.createSession('delete-test');
      expect(await sessionManager.sessionExists('delete-test')).toBe(true);

      const result = await sessionManager.deleteSession('delete-test');
      expect(result).toBe(true);
      expect(await sessionManager.sessionExists('delete-test')).toBe(false);
    });

    it('should return false for non-existent session', async () => {
      const result = await sessionManager.deleteSession('does-not-exist');
      expect(result).toBe(false);
    });

    it('should clear current session if deleted', async () => {
      await sessionManager.createSession('current-delete-test');
      sessionManager.setCurrentSession('current-delete-test');

      expect(sessionManager.getCurrentSession()).toBe('current-delete-test');

      await sessionManager.deleteSession('current-delete-test');
      expect(sessionManager.getCurrentSession()).toBeNull();
    });
  });

  describe('current session management', () => {
    it('should get and set current session', () => {
      expect(sessionManager.getCurrentSession()).toBeNull();

      sessionManager.setCurrentSession('test-session');
      expect(sessionManager.getCurrentSession()).toBe('test-session');

      sessionManager.setCurrentSession(null);
      expect(sessionManager.getCurrentSession()).toBeNull();
    });
  });

  describe('getSessionMessages', () => {
    it('should get messages from existing session', async () => {
      const messages: Message[] = [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi!' },
      ];

      await sessionManager.createSession('msg-test');
      await sessionManager.saveSession('msg-test', messages);

      const retrieved = await sessionManager.getSessionMessages('msg-test');
      expect(retrieved).toEqual(messages);
    });

    it('should return empty array for non-existent session', async () => {
      const messages = await sessionManager.getSessionMessages('does-not-exist');
      expect(messages).toEqual([]);
    });
  });

  describe('getSessionsInfo', () => {
    it('should get display info for all sessions', async () => {
      await sessionManager.createSession('info-test-1');
      await sessionManager.saveSession('info-test-1', [
        { role: 'user', content: 'First message' },
      ]);

      await sessionManager.createSession('info-test-2');
      await sessionManager.saveSession('info-test-2', [
        { role: 'user', content: 'Second message' },
      ]);

      const infos = await sessionManager.getSessionsInfo();

      expect(infos.length).toBe(2);
      expect(infos[0]!.session_id).toBeDefined();
      expect(infos[0]!.display_name).toBeDefined();
      expect(infos[0]!.last_modified_timestamp).toBeDefined();
      expect(infos[0]!.message_count).toBeGreaterThanOrEqual(0);
    });

    it('uses submitted requests for session names and previews without internal deliveries', async () => {
      await sessionManager.createSession('discussion');
      await sessionManager.saveSession('discussion', [
        { role: 'user', content: 'Agent report', metadata: { source: 'agent' } },
        { role: 'user', content: 'Hook context', metadata: { submittedContent: 'Review the code' } },
        { role: 'user', content: 'More context', metadata: { submittedContent: 'Apply the fix' } },
        { role: 'user', content: 'Image evidence', metadata: { visionObservation: true } },
      ]);
      expect((await sessionManager.getSessionsInfo()).find(info => info.session_id === 'discussion'))
        .toMatchObject({ display_name: 'Review the code', lastUserMessage: 'Apply the fix' });
    });

    it('counts what was said, wherever in a long conversation it is saved', async () => {
      const turn = (index: number): Message[] => [
        { id: `u${index}`, role: 'user', content: `Question ${index}`, timestamp: index },
        ...Array.from({ length: 40 }, (_, call): Message[] => [
          { id: `a${index}-${call}`, role: 'assistant', content: '', timestamp: index, tool_calls: [{ id: `c${index}-${call}`, type: 'function', function: { name: 'read', arguments: {} } }] },
          { id: `t${index}-${call}`, role: 'tool', content: 'text', timestamp: index, tool_call_id: `c${index}-${call}` },
        ]).flat(),
        markRecord({ kind: 'interrupted', text: 'Stopped' }),
        { id: `r${index}`, role: 'assistant', content: `Answer ${index}`, timestamp: index },
      ];
      await sessionManager.createSession('long');
      await sessionManager.saveSession('long', [...turn(1), ...turn(2), ...turn(3), ...turn(4).slice(0, -1)]);
      expect(await fs.readdir(join(tempDir, 'long', 'transcript-segments'))).not.toHaveLength(0);
      // The list does not open what is archived.
      await fs.rm(join(tempDir, 'long', 'transcript-segments'), { recursive: true });
      expect((await sessionManager.getSessionsInfo())[0])
        .toMatchObject({ display_name: 'Question 1', lastUserMessage: 'Question 4', message_count: 7 });
    });

    it.each<[string, string, (manifest: Record<string, any>) => void]>([
      ['a segment without a real hash', 'archived messages', manifest => { manifest.transcript_segments[0].hash = '../../../secrets'; }],
      ['a segment with an impossible count', 'archived messages', manifest => { manifest.transcript_segments[0].message_count = -1; }],
      ['a segment nobody summarized', 'archived messages', manifest => { delete manifest.transcript_segments[0].discussion; }],
      ['segments that are no list', 'archived messages', manifest => { manifest.transcript_segments = 'none'; }],
      ['a message that is none', 'messages are damaged', manifest => { manifest.transcript_tail[1] = null; }],
    ])('neither lists, opens nor writes over a session with %s', async (_, reason, damage) => {
      await sessionManager.createSession('damaged');
      await sessionManager.saveSession('damaged', Array.from({ length: 70 }, (_, index) => ({ role: 'user', content: `Message ${index}` })));
      const file = join(tempDir, 'damaged.json');
      const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
      damage(manifest);
      const contents = JSON.stringify(manifest);
      await fs.writeFile(file, contents);
      expect(await sessionManager.getSessionsInfo()).toMatchObject([{ session_id: 'damaged', unreadable: expect.stringContaining(reason) }]);
      await expect(sessionManager.getSessionData('damaged')).rejects.toThrow('cannot be read');
      expect(await sessionManager.saveSession('damaged', [])).toBe(false);
      expect(await fs.readFile(file, 'utf8')).toBe(contents);
    });

    it('takes a session for empty in which nothing was said', async () => {
      await sessionManager.createSession('records');
      await sessionManager.saveSession('records', [], [markRecord({ kind: 'rewind' })]);
      await sessionManager.createSession('open');
      expect((await sessionManager.getSessionsInfoByDirectory()).map(info => info.session_id)).toEqual(['open']);
    });

    it('names a session it cannot read and lists the others', async () => {
      await sessionManager.createSession('good');
      await sessionManager.saveSession('good', [{ role: 'user', content: 'Still here' }]);
      const damaged = join(tempDir, 'damaged.json');
      await fs.writeFile(damaged, '{"id":');

      const infos = await sessionManager.getSessionsInfoByDirectory();
      expect(infos.find(info => info.session_id === 'good')).toMatchObject({ display_name: 'Still here' });
      expect(infos.find(info => info.session_id === 'damaged')?.unreadable).toContain('damaged.json cannot be read');
      await expect(sessionManager.loadSession('damaged')).rejects.toThrow('damaged.json cannot be read');
      expect(await fs.readFile(damaged, 'utf8')).toBe('{"id":');
    });

    it('should use first message as display name when no title', async () => {
      await sessionManager.createSession('no-title-test');
      await sessionManager.saveSession('no-title-test', [
        { role: 'user', content: 'This is a test message' },
      ]);

      const infos = await sessionManager.getSessionsInfo();
      const info = infos.find(i => i.session_id === 'no-title-test');

      expect(info?.display_name).toBe('This is a test message');
    });

    it('should truncate long messages in display name', async () => {
      const longMessage = 'a'.repeat(100);

      await sessionManager.createSession('long-msg-test');
      await sessionManager.saveSession('long-msg-test', [
        { role: 'user', content: longMessage },
      ]);

      const infos = await sessionManager.getSessionsInfo();
      const info = infos.find(i => i.session_id === 'long-msg-test');

      expect(info?.display_name.length).toBe(40);
      expect(info?.display_name.endsWith('…')).toBe(true);
    });

    it('should prefer title over first message', async () => {
      await sessionManager.createSession('title-test');
      await sessionManager.saveSession('title-test', [
        { role: 'user', content: 'First message' },
      ]);

      // Update metadata with title
      await sessionManager.updateMetadata('title-test', {
        title: 'Custom Title',
      });

      const infos = await sessionManager.getSessionsInfo();
      const info = infos.find(i => i.session_id === 'title-test');

      expect(info?.display_name).toBe('Custom Title');
    });

    it('should sort by modification time (newest first)', async () => {
      await sessionManager.createSession('old');
      await new Promise(resolve => setTimeout(resolve, 10));

      await sessionManager.createSession('middle');
      await new Promise(resolve => setTimeout(resolve, 10));

      await sessionManager.createSession('new');

      const infos = await sessionManager.getSessionsInfo();

      expect(infos[0]!.session_id).toBe('new');
      expect(infos[2]!.session_id).toBe('old');
    });
  });

  describe('updateMetadata', () => {
    it('should update session metadata', async () => {
      await sessionManager.createSession('meta-test');

      const result = await sessionManager.updateMetadata('meta-test', {
        title: 'Test Title',
        tags: ['tag1', 'tag2'],
        model: 'qwen2.5-coder',
      });

      expect(result).toBe(true);

      const session = await sessionManager.loadSession('meta-test');
      expect(session?.metadata?.title).toBe('Test Title');
      expect(session?.metadata?.tags).toEqual(['tag1', 'tag2']);
      expect(session?.metadata?.model).toBe('qwen2.5-coder');
    });

    it('should merge metadata with existing values', async () => {
      await sessionManager.createSession('merge-test');
      await sessionManager.updateMetadata('merge-test', {
        title: 'Original Title',
        tags: ['tag1'],
      });

      await sessionManager.updateMetadata('merge-test', {
        model: 'new-model',
      });

      const session = await sessionManager.loadSession('merge-test');
      expect(session?.metadata?.title).toBe('Original Title');
      expect(session?.metadata?.tags).toEqual(['tag1']);
      expect(session?.metadata?.model).toBe('new-model');
    });

    it('should return false for non-existent session', async () => {
      const result = await sessionManager.updateMetadata('does-not-exist', {
        title: 'Test',
      });

      expect(result).toBe(false);
    });
  });

  describe('cleanup old sessions', () => {
    it('should keep only maxSessions most recent sessions', async () => {
      // Create 5 sessions (maxSessions is 3)
      await sessionManager.createSession('session-1');
      await new Promise(resolve => setTimeout(resolve, 10));

      await sessionManager.createSession('session-2');
      await new Promise(resolve => setTimeout(resolve, 10));

      await sessionManager.createSession('session-3');
      await new Promise(resolve => setTimeout(resolve, 10));

      await sessionManager.createSession('session-4');
      await new Promise(resolve => setTimeout(resolve, 10));

      await sessionManager.createSession('session-5');

      const sessions = await sessionManager.listSessions();
      expect(sessions.length).toBe(3);

      // Should keep the 3 most recent
      expect(sessions).toContain('session-3');
      expect(sessions).toContain('session-4');
      expect(sessions).toContain('session-5');
    });

    it('should not delete if under maxSessions limit', async () => {
      await sessionManager.createSession('keep-1');
      await sessionManager.createSession('keep-2');

      const sessions = await sessionManager.listSessions();
      expect(sessions.length).toBe(2);
      expect(sessions).toContain('keep-1');
      expect(sessions).toContain('keep-2');
    });
  });

  describe('working directory tracking', () => {
    it('should store working directory when creating session', async () => {
      const sessionName = await sessionManager.createSession('dir-test');
      const session = await sessionManager.loadSession(sessionName);

      expect(session).not.toBeNull();
      expect(session?.working_dir).toBeDefined();
      expect(session?.working_dir).toBe(process.cwd());
    });

    it('should include working_dir in session info', async () => {
      await sessionManager.createSession('dir-info-test');
      const infos = await sessionManager.getSessionsInfo();
      const info = infos.find(i => i.session_id === 'dir-info-test');

      expect(info).toBeDefined();
      expect(info?.working_dir).toBe(process.cwd());
    });

    it('should filter sessions by working directory', async () => {
      // Create sessions
      await sessionManager.createSession('session-1');
      await sessionManager.createSession('session-2');
      await sessionManager.createSession('session-3');
      await sessionManager.saveSession('session-1', [{ role: 'user', content: 'Hello' }]);

      // The one with messages and the open one. There is nothing to go back to in the other.
      sessionManager.setCurrentSession('session-3');
      const currentDirSessions = await sessionManager.getSessionsInfoByDirectory();
      expect(currentDirSessions.map(({ session_id }) => session_id).sort()).toEqual(['session-1', 'session-3']);
      currentDirSessions.forEach(session => {
        expect(session.working_dir).toBe(process.cwd());
      });
    });

    it('should return empty array when no sessions match directory', async () => {
      await sessionManager.createSession('test-session');

      // Query with a different directory
      const otherDirSessions = await sessionManager.getSessionsInfoByDirectory('/some/other/directory');

      expect(otherDirSessions.length).toBe(0);
    });
  });

  describe('orphaned patch directory cleanup', () => {
    it('should clean up orphaned patch directories on initialization', async () => {
      // Create a session with patches directory
      const sessionName = 'session_20240101T120000_test1234';
      const sessionJsonPath = join(tempDir, `${sessionName}.json`);
      const sessionDirPath = join(tempDir, sessionName);
      const patchesDirPath = join(sessionDirPath, 'patches');

      // Create the patches directory structure
      await fs.mkdir(patchesDirPath, { recursive: true });
      await fs.writeFile(join(patchesDirPath, 'test.patch'), 'test content');

      // Create the session JSON file
      const session = {
        id: sessionName,
        name: sessionName,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        working_dir: process.cwd(),
        messages: [],
        metadata: {},
        active_plugins: [],
      };
      await fs.writeFile(sessionJsonPath, JSON.stringify(session, null, 2));

      // Verify everything exists
      await expect(fs.access(sessionJsonPath)).resolves.toBeUndefined();
      await expect(fs.access(patchesDirPath)).resolves.toBeUndefined();

      // Delete the session JSON (simulating orphaned state)
      await fs.unlink(sessionJsonPath);

      // Create a new SessionManager to trigger cleanup
      const newSessionManager = new SessionManager({ maxSessions: 3 });
      (newSessionManager as any).sessionsDir = tempDir;
      await newSessionManager.initialize();

      // Verify the orphaned directory was cleaned up
      await expect(fs.access(sessionDirPath)).rejects.toThrow();
      await expect(fs.access(patchesDirPath)).rejects.toThrow();

      await newSessionManager.cleanup();
    });

    it('should not delete directories with valid session JSON files', async () => {
      // Create a session with patches directory
      const sessionName = 'session_20240101T120000_test5678';
      const sessionJsonPath = join(tempDir, `${sessionName}.json`);
      const sessionDirPath = join(tempDir, sessionName);
      const patchesDirPath = join(sessionDirPath, 'patches');

      // Create the patches directory structure
      await fs.mkdir(patchesDirPath, { recursive: true });
      await fs.writeFile(join(patchesDirPath, 'test.patch'), 'test content');

      // Create the session JSON file
      const session = {
        id: sessionName,
        name: sessionName,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        working_dir: process.cwd(),
        messages: [],
        metadata: {},
        active_plugins: [],
      };
      await fs.writeFile(sessionJsonPath, JSON.stringify(session, null, 2));

      // Verify everything exists
      await expect(fs.access(sessionJsonPath)).resolves.toBeUndefined();
      await expect(fs.access(patchesDirPath)).resolves.toBeUndefined();

      // Create a new SessionManager to trigger cleanup (session JSON still exists)
      const newSessionManager = new SessionManager({ maxSessions: 3 });
      (newSessionManager as any).sessionsDir = tempDir;
      await newSessionManager.initialize();

      // Verify the directory was NOT deleted
      await expect(fs.access(sessionDirPath)).resolves.toBeUndefined();
      await expect(fs.access(patchesDirPath)).resolves.toBeUndefined();
      await expect(fs.access(sessionJsonPath)).resolves.toBeUndefined();

      await newSessionManager.cleanup();
    });

    it('should skip directories without patches subdirectory', async () => {
      // Create a directory without patches subdirectory
      const dirName = 'some_other_directory';
      const dirPath = join(tempDir, dirName);

      await fs.mkdir(dirPath, { recursive: true });
      await fs.writeFile(join(dirPath, 'somefile.txt'), 'test content');

      // Create a new SessionManager to trigger cleanup
      const newSessionManager = new SessionManager({ maxSessions: 3 });
      (newSessionManager as any).sessionsDir = tempDir;
      await newSessionManager.initialize();

      // Verify the directory was NOT deleted (no patches subdirectory)
      await expect(fs.access(dirPath)).resolves.toBeUndefined();

      await newSessionManager.cleanup();
    });

    it('should skip .quarantine and other hidden directories', async () => {
      // Create hidden directories
      const quarantinePath = join(tempDir, '.quarantine');
      const hiddenPath = join(tempDir, '.hidden');

      await fs.mkdir(quarantinePath, { recursive: true });
      await fs.mkdir(hiddenPath, { recursive: true });

      // Create a new SessionManager to trigger cleanup
      const newSessionManager = new SessionManager({ maxSessions: 3 });
      (newSessionManager as any).sessionsDir = tempDir;
      await newSessionManager.initialize();

      // Verify hidden directories were NOT deleted
      await expect(fs.access(quarantinePath)).resolves.toBeUndefined();
      await expect(fs.access(hiddenPath)).resolves.toBeUndefined();

      await newSessionManager.cleanup();
    });

    it('should handle multiple orphaned directories', async () => {
      // Create multiple orphaned patch directories
      const orphanedSessions = [
        'session_20240101T120000_orphan1',
        'session_20240101T130000_orphan2',
        'session_20240101T140000_orphan3',
      ];

      for (const sessionName of orphanedSessions) {
        const sessionDirPath = join(tempDir, sessionName);
        const patchesDirPath = join(sessionDirPath, 'patches');
        await fs.mkdir(patchesDirPath, { recursive: true });
        await fs.writeFile(join(patchesDirPath, 'test.patch'), 'test content');
      }

      // Verify all directories exist
      for (const sessionName of orphanedSessions) {
        await expect(fs.access(join(tempDir, sessionName, 'patches'))).resolves.toBeUndefined();
      }

      // Create a new SessionManager to trigger cleanup
      const newSessionManager = new SessionManager({ maxSessions: 3 });
      (newSessionManager as any).sessionsDir = tempDir;
      await newSessionManager.initialize();

      // Verify all orphaned directories were cleaned up
      for (const sessionName of orphanedSessions) {
        await expect(fs.access(join(tempDir, sessionName))).rejects.toThrow();
      }

      await newSessionManager.cleanup();
    });
  });

  it('serializes autosave, metadata, field, and todo updates without losing data', async () => {
    const sessionName = await sessionManager.createSession('concurrent-session');
    sessionManager.setCurrentSession(sessionName);
    const messages = [{ role: 'user' as const, content: 'latest message' }];

    await sessionManager.autoSave(messages, undefined, undefined, ['/extra']);
    await Promise.all([
      sessionManager.updateMetadata(sessionName, { title: 'Concurrent title' }),
      sessionManager.updateSession(sessionName, { active_plugins: ['example'] }),
      sessionManager.setTodos([
        { id: 'todo-1', task: 'Preserved todo', status: 'pending' as const },
      ], sessionName),
    ]);
    await sessionManager.forceSave();

    const saved = await sessionManager.loadSession(sessionName);
    expect(saved?.messages).toEqual(messages);
    expect(saved?.metadata?.title).toBe('Concurrent title');
    expect(saved?.active_plugins).toEqual(['example']);
    expect(saved?.todos?.[0]?.task).toBe('Preserved todo');
    expect(saved?.additional_directories).toEqual(['/extra']);
  });

  it('owns admitted autosave messages and metadata independently of caller mutation', async () => {
    const name = await sessionManager.createSession('snapshot-ownership');
    sessionManager.setCurrentSession(name);
    const messages: Message[] = [{ role: 'user', content: 'admitted message', metadata: { submittedContent: 'original' } }];
    const todos = [{ id: 't1', task: 'admitted todo', status: 'pending' as const }];
    const directories = ['/admitted'];
    expect(await sessionManager.autoSave(messages, todos, undefined, directories)).toBe(true);
    messages[0]!.content = 'later mutation';
    messages[0]!.metadata!.submittedContent = 'later metadata';
    todos[0]!.task = 'later todo';
    directories.push('/later');
    await sessionManager.forceSave();
    const saved = await sessionManager.loadSession(name);
    expect(saved?.messages[0]?.content).toBe('admitted message');
    expect(saved?.messages[0]?.metadata?.submittedContent).toBe('original');
    expect(saved?.todos?.[0]?.task).toBe('admitted todo');
    expect(saved?.additional_directories).toEqual(['/admitted']);
  });

  it('appends a bounded live tail to immutable transcript segments without duplication', async () => {
    const sessionName = await sessionManager.createSession('paged-transcript');
    const initial: Message[] = Array.from({ length: 150 }, (_, i) => ({
      id: `m-${i}`, role: i % 2 ? 'assistant' : 'user', content: `message ${i}`, timestamp: i + 1,
    }));
    await sessionManager.saveSession(sessionName, initial.slice(-20), initial);
    sessionManager.setCurrentSession(sessionName);
    const additions: Message[] = Array.from({ length: 10 }, (_, i) => ({
      id: `m-${150 + i}`, role: 'assistant', content: `message ${150 + i}`, timestamp: 151 + i,
    }));
    await sessionManager.autoSave(additions, undefined, undefined, undefined,
      [...initial.slice(-100), ...additions]);
    await sessionManager.forceSave();

    const all: Message[] = [];
    let cursor: number | undefined;
    do {
      const page = await sessionManager.getTranscriptPage(sessionName, cursor, 37, 1024 * 1024);
      all.unshift(...page.messages);
      cursor = page.nextCursor ?? undefined;
      if (page.nextCursor === null) break;
    } while (true);
    expect(all.map((message) => message.id)).toEqual(Array.from({ length: 160 }, (_, i) => `m-${i}`));

    const manifest = JSON.parse(await fs.readFile(join(tempDir, `${sessionName}.json`), 'utf8'));
    expect(manifest.transcript).toBeUndefined();
    expect(manifest.transcript_segments.length).toBeGreaterThan(1);
    expect(manifest.transcript_tail.length).toBeLessThan(64);
  });

  it('uses byte-bounded backward cursors without skipping newer messages', async () => {
    const sessionName = await sessionManager.createSession('byte-pages');
    const transcript: Message[] = Array.from({ length: 10 }, (_, i) => ({
      id: `b-${i}`, role: 'assistant', content: `${i}:${'x'.repeat(120)}`, timestamp: i + 1,
    }));
    await sessionManager.saveSession(sessionName, transcript, transcript);
    const latest = await sessionManager.getTranscriptPage(sessionName, undefined, 10, 400);
    expect(latest.messages.at(-1)?.id).toBe('b-9');
    expect(latest.nextCursor).not.toBeNull();
    const older = await sessionManager.getTranscriptPage(sessionName, latest.nextCursor!, 10, 400);
    const latestFirst = Number(latest.messages[0]!.id!.slice(2));
    const olderLast = Number(older.messages.at(-1)!.id!.slice(2));
    expect(olderLast).toBe(latestFirst - 1);
  });
});
