/**
 * CommandHistory unit tests
 *
 * Tests command history storage, navigation and persistence
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CommandHistory } from '../CommandHistory.js';
import * as atomicFile from '../../utils/atomicFile.js';

/** Every command, oldest first, as the prompt recalls them. */
function commandsIn(history: CommandHistory): string[] {
  const commands: string[] = [];
  for (let at = history.getPrevious(-1); at; at = history.getPrevious(at.index)) commands.unshift(at.command);
  return commands;
}

describe('CommandHistory', () => {
  let tempDir: string;
  let historyPath: string;

  beforeEach(async () => {
    // Create a temporary directory for test history
    tempDir = join(tmpdir(), `code-ally-test-${Date.now()}-${Math.random().toString(36).substring(7)}`);
    await fs.mkdir(tempDir, { recursive: true });
    historyPath = join(tempDir, 'history.json');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    // Cleanup
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch (error) {
      // Ignore cleanup errors
    }
  });

  it('omits credential assignments from append and loaded recall while preserving normal commands', async () => {
    const sensitive = ['api_key', 'search_api_key', 'reviewer_api_key'].map(key => ({ command: `/config set ${key} = "UX-FAKE-CANARY=tail"`, timestamp: 1 }));
    const normal = { command: '/config set context_size=131072', timestamp: 2 };
    const history = new CommandHistory({ storagePath: historyPath });
    for (const entry of sensitive) history.addCommand(entry.command);
    history.addCommand(normal.command);
    await history.save();
    expect(commandsIn(history)).toEqual([normal.command]);
    expect(await fs.readFile(historyPath, 'utf8')).not.toContain('UX-FAKE-CANARY');
    await fs.writeFile(historyPath, JSON.stringify([...sensitive, normal]));
    const reloaded = new CommandHistory({ storagePath: historyPath });
    await reloaded.load();
    expect(commandsIn(reloaded)).toEqual([normal.command]);
    expect(await fs.readFile(historyPath, 'utf8')).not.toContain('UX-FAKE-CANARY');
  });

  describe('initialization and loading', () => {
    it('should initialize with empty history', () => {
      const history = new CommandHistory({ storagePath: historyPath });
      expect(commandsIn(history)).toEqual([]);
    });

    it('should load from non-existent file without error', async () => {
      const history = new CommandHistory({ storagePath: historyPath });
      await history.load();
      expect(commandsIn(history)).toEqual([]);
    });

    it('should load existing history from file', async () => {
      // Create a history file
      const testHistory = [
        { command: 'echo hello', timestamp: Date.now() - 2000 },
        { command: 'ls -la', timestamp: Date.now() - 1000 },
        { command: '/help', timestamp: Date.now() },
      ];
      await fs.writeFile(historyPath, JSON.stringify(testHistory), 'utf-8');

      const history = new CommandHistory({ storagePath: historyPath });
      await history.load();
      expect(commandsIn(history)).toEqual(['echo hello', 'ls -la', '/help']);
    });

    it('should handle malformed JSON gracefully', async () => {
      await fs.writeFile(historyPath, 'invalid json{{{', 'utf-8');

      const history = new CommandHistory({ storagePath: historyPath });
      await history.load();

      expect(commandsIn(history)).toEqual([]);
    });

    it('should filter out invalid entries', async () => {
      const testHistory = [
        { command: 'echo hello', timestamp: Date.now() },
        { invalid: 'entry' }, // Missing required fields
        { command: 'ls -la', timestamp: 'invalid' }, // Invalid timestamp type
        { command: 'pwd', timestamp: Date.now() },
      ];
      await fs.writeFile(historyPath, JSON.stringify(testHistory), 'utf-8');

      const history = new CommandHistory({ storagePath: historyPath });
      await history.load();
      expect(commandsIn(history)).toEqual(['echo hello', 'pwd']);
    });
  });

  describe('adding commands', () => {
    it('should add a command', () => {
      const history = new CommandHistory({ storagePath: historyPath });
      history.addCommand('echo test');
      expect(commandsIn(history)).toEqual(['echo test']);
    });

    it('should trim whitespace', () => {
      const history = new CommandHistory({ storagePath: historyPath });
      history.addCommand('  echo test  ');

      expect(commandsIn(history)).toEqual(['echo test']);
    });

    it('should skip empty commands', () => {
      const history = new CommandHistory({ storagePath: historyPath });
      history.addCommand('');
      history.addCommand('   ');
      history.addCommand('\n\t');

      expect(commandsIn(history)).toEqual([]);
    });

    it('should skip consecutive duplicates', () => {
      const history = new CommandHistory({ storagePath: historyPath });
      history.addCommand('echo hello');
      history.addCommand('echo hello');
      history.addCommand('ls');
      history.addCommand('ls');
      history.addCommand('ls');
      expect(commandsIn(history)).toEqual(['echo hello', 'ls']);
    });

    it('should allow non-consecutive duplicates', () => {
      const history = new CommandHistory({ storagePath: historyPath });
      history.addCommand('echo hello');
      history.addCommand('ls');
      history.addCommand('echo hello'); // Allowed - not consecutive
      expect(commandsIn(history)).toEqual(['echo hello', 'ls', 'echo hello']);
    });

    it('should respect max size', () => {
      const history = new CommandHistory({ storagePath: historyPath, maxSize: 5 });

      for (let i = 0; i < 10; i++) {
        history.addCommand(`command ${i}`);
      }
      // Should keep the last 5
      expect(commandsIn(history)).toEqual([
        'command 5',
        'command 6',
        'command 7',
        'command 8',
        'command 9',
      ]);
    });
  });

  describe('navigation', () => {
    let history: CommandHistory;

    beforeEach(() => {
      history = new CommandHistory({ storagePath: historyPath });
      history.addCommand('first');
      history.addCommand('second');
      history.addCommand('third');
    });

    it('should get previous command from initial state', () => {
      const result = history.getPrevious(-1);
      expect(result).toEqual({ command: 'third', index: 2 });
    });

    it('should navigate backward through history', () => {
      let result = history.getPrevious(-1);
      expect(result?.command).toBe('third');

      result = history.getPrevious(result!.index);
      expect(result?.command).toBe('second');

      result = history.getPrevious(result!.index);
      expect(result?.command).toBe('first');

      result = history.getPrevious(result!.index);
      expect(result).toBeNull(); // Beginning of history
    });

    it('should navigate forward through history', () => {
      // Go to beginning
      let result = history.getPrevious(-1); // third
      result = history.getPrevious(result!.index); // second
      result = history.getPrevious(result!.index); // first

      // Now go forward
      result = history.getNext(result!.index);
      expect(result?.command).toBe('second');

      result = history.getNext(result!.index);
      expect(result?.command).toBe('third');

      result = history.getNext(result!.index);
      expect(result).toBeNull(); // End of history
    });

  });

  describe('persistence', () => {
    it('rejects all coalesced callers and allows a later save to recover', async () => {
      const history = new CommandHistory({ storagePath: historyPath });
      const failure = new Error('write failed');
      const originalWrite = atomicFile.atomicWriteFile;
      let fail = true;
      vi.spyOn(atomicFile, 'atomicWriteFile').mockImplementation(async (...args) => {
        if (args[0] === historyPath && fail) {
          fail = false;
          throw failure;
        }
        return originalWrite(...args);
      });
      const results = await Promise.allSettled([history.save(), history.save()]);
      expect(results).toEqual([
        { status: 'rejected', reason: failure },
        { status: 'rejected', reason: failure },
      ]);
      await history.save();
      expect(JSON.parse(await fs.readFile(historyPath, 'utf8'))).toEqual([]);
    });

    it('orders a save after one in flight so stale history cannot return', async () => {
      const history = new CommandHistory({ storagePath: historyPath });
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let started!: () => void;
      const writing = new Promise<void>(resolve => { started = resolve; });
      const originalWrite = atomicFile.atomicWriteFile;
      const write = vi.spyOn(atomicFile, 'atomicWriteFile').mockImplementation(async (...args) => {
        if (args[0] === historyPath) {
          started();
          await gate;
        }
        await originalWrite(...args);
      });
      history.addCommand('old command');
      const saved = history.save();
      await writing;
      history.addCommand('new command');
      const savedAgain = history.save();
      try {
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(write.mock.calls.filter(args => args[0] === historyPath)).toHaveLength(1);
      } finally {
        release();
        await Promise.all([saved, savedAgain]);
      }
      expect(JSON.parse(await fs.readFile(historyPath, 'utf8'))).toMatchObject([{ command: 'old command' }, { command: 'new command' }]);
    });

    it('settles every caller when saves are coalesced', async () => {
      const history = new CommandHistory({ storagePath: historyPath });
      history.addCommand('first');
      const first = history.save();
      history.addCommand('second');
      const second = history.save();
      await Promise.all([first, second]);
      const stored = JSON.parse(await fs.readFile(historyPath, 'utf8'));
      expect(stored.map((entry: { command: string }) => entry.command)).toEqual(['first', 'second']);
    });

    it('should save history to file', async () => {
      const history = new CommandHistory({ storagePath: historyPath });
      history.addCommand('test command');

      await history.save();

      // Wait for debounce
      await new Promise(resolve => setTimeout(resolve, 150));

      // Verify file exists and content is correct
      const content = await fs.readFile(historyPath, 'utf-8');
      const parsed = JSON.parse(content);

      expect(parsed.length).toBe(1);
      expect(parsed[0].command).toBe('test command');
    });

    it('should create parent directory if needed', async () => {
      const nestedPath = join(tempDir, 'nested', 'dir', 'history.json');
      const history = new CommandHistory({ storagePath: nestedPath });

      await history.load();
      history.addCommand('test');
      await history.save();

      await new Promise(resolve => setTimeout(resolve, 150));

      const exists = await fs
        .access(nestedPath)
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(true);
    });

    it('should persist and reload history', async () => {
      // Create and save history
      const history1 = new CommandHistory({ storagePath: historyPath });
      history1.addCommand('command 1');
      history1.addCommand('command 2');
      await history1.save();

      await new Promise(resolve => setTimeout(resolve, 150));

      // Load in new instance
      const history2 = new CommandHistory({ storagePath: historyPath });
      await history2.load();
      expect(commandsIn(history2)).toEqual(['command 1', 'command 2']);
    });
  });

});
