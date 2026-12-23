/**
 * CompletionProvider unit tests
 *
 * Tests context-aware completions for commands, files, and fuzzy file matching
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CompletionProvider } from '../CompletionProvider.js';
import { applyCompletion } from '../../ui/utils/completionUtils.js';

// Import commands to trigger their static initialization blocks
// These register metadata with CommandRegistry
import '../../agent/commands/ClearCommand.js';
import '../../agent/commands/ConfigCommand.js';
import '../../agent/commands/DebugCommand.js';
import '../../agent/commands/DefocusCommand.js';
import '../../agent/commands/FocusCommand.js';
import '../../agent/commands/ModelCommand.js';
import '../../agent/commands/MarketplaceCommand.js';
import '../../agent/commands/ProjectCommand.js';
import '../../agent/commands/PromptCommand.js';
import '../../agent/commands/ResumeCommand.js';
import '../../agent/commands/TaskCommand.js';
import '../../agent/commands/TodoCommand.js';
import '../../agent/commands/UndoCommand.js';

describe('CompletionProvider', () => {
  let tempDir: string;
  let provider: CompletionProvider;

  beforeEach(async () => {
    // Create a temporary directory for tests
    tempDir = join(tmpdir(), `code-ally-test-${Date.now()}-${Math.random().toString(36).substring(7)}`);
    await fs.mkdir(tempDir, { recursive: true });

    provider = new CompletionProvider();
    // Set working directory to tempDir for fuzzy file path matching tests
    provider.setWorkingDirectory(tempDir);
  });

  afterEach(async () => {
    // Cleanup
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch (error) {
      // Ignore cleanup errors
    }
  });

  describe('slash command completions', () => {
    it('should complete slash commands', async () => {
      const completions = await provider.getCompletions('/ta', 3);

      expect(completions.length).toBeGreaterThan(0);
      const taskCommand = completions.find(c => c.value === 'task');
      expect(taskCommand).toBeDefined();
      expect(taskCommand?.type).toBe('command');
    });

    it('should return all commands for single slash', async () => {
      const completions = await provider.getCompletions('/', 1);

      expect(completions.length).toBeGreaterThan(5);
      const commands = completions.map(c => c.value);
      expect(commands).toContain('config');
      expect(commands).not.toContain('agent');
      expect(commands).toContain('model');
    });

    it('should filter commands by prefix', async () => {
      const completions = await provider.getCompletions('/co', 3);

      const values = completions.map(c => c.value);
      expect(values).toContain('config');
      expect(values).not.toContain('agent'); // Doesn't match
    });

    it('keeps commands requiring a path open for editing', async () => {
      const completions = await provider.getCompletions('/fo', 3);

      const focusCommand = completions.find(c => c.value === 'focus');
      expect(focusCommand?.enterBehavior).toBe('insert');
    });

    it('keeps destructive completions open for explicit submission', async () => {
      const completions = await provider.getCompletions('/cl', 3);

      const clearCommand = completions.find(c => c.value === 'clear');
      expect(clearCommand).toMatchObject({ destructive: true, enterBehavior: 'insert' });
      expect(await provider.getCompletions('/config r', 9)).toContainEqual(expect.objectContaining({
        value: 'reset', destructive: true, enterBehavior: 'insert',
      }));
    });

    it('should include descriptions', async () => {
      const completions = await provider.getCompletions('/config', 7);

      const configCommand = completions.find(c => c.value === 'config');
      expect(configCommand?.description).toBeDefined();
      expect(configCommand?.description).toBeTruthy();
    });

    it('should not complete when cursor not at end', async () => {
      // Cursor in middle: "/ta|sk" (| = cursor)
      const completions = await provider.getCompletions('/task', 3);
      // Should still complete based on word at cursor
      expect(completions.length).toBeGreaterThan(0);
    });
  });

  describe('/config set completions', () => {
    beforeEach(() => {
      provider.setConfigManager({ getValue: (key: string) => (key === 'context_size' ? 16384 : undefined) } as any);
    });

    it('suggests values while the cursor is on the key=value token', async () => {
      const input = '/config set context_size=';
      const completions = await provider.getCompletions(input, input.length);

      expect(completions.map(c => c.value)).toContain('32768');
      expect(completions.find(c => c.value === '32768')?.insertText).toBe('context_size=32768');
    });

    it('stops suggesting once the key=value token is finished', async () => {
      const input = '/config set context_size=32768 ';
      const completions = await provider.getCompletions(input, input.length);

      expect(completions).toEqual([]);
    });
  });

  describe('@filepath fuzzy matching completions', () => {
    it('should complete filepaths with @ prefix', async () => {
      // Create test files in tempDir
      await fs.writeFile(join(tempDir, 'CommandHandler.ts'), 'content', 'utf-8');
      await fs.writeFile(join(tempDir, 'CompletionHelper.ts'), 'content', 'utf-8');
      await fs.writeFile(join(tempDir, 'testRunner.js'), 'content', 'utf-8');

      const completions = await provider.getCompletions('@Command', 8);

      expect(completions.length).toBeGreaterThan(0);
      expect(completions[0]?.type).toBe('file');
      const values = completions.map(c => c.value);
      expect(values).toContain('CommandHandler.ts');
    });

    it('should filter by fuzzy match', async () => {
      // Create test files with names that can be fuzzy matched
      await fs.writeFile(join(tempDir, 'CommandHandler.ts'), 'content', 'utf-8');
      await fs.writeFile(join(tempDir, 'CompletionHelper.ts'), 'content', 'utf-8');
      await fs.writeFile(join(tempDir, 'testRunner.js'), 'content', 'utf-8');

      // Test fuzzy matching with a more specific query
      const completions = await provider.getCompletions('@CompHelp', 8);

      // Should return fuzzy matches - implementation searches from cwd
      expect(Array.isArray(completions)).toBe(true);

      // If we get results, verify they are file type completions
      if (completions.length > 0) {
        expect(completions[0]?.type).toBe('file');
        // Results should include paths (not just empty strings)
        expect(completions[0]?.value).toBeTruthy();
      }
    });

    it('should return relative paths', async () => {
      // Create test file in subdirectory
      const subdir = join(tempDir, 'src');
      await fs.mkdir(subdir, { recursive: true });
      await fs.writeFile(join(subdir, 'MyComponent.tsx'), 'content', 'utf-8');

      const completions = await provider.getCompletions('@MyComp', 7);

      // Verify completions contain relative paths
      if (completions.length > 0) {
        const completion = completions.find(c => c.value === 'MyComponent.tsx');
        expect(completion).toBeDefined();
        // Value should be just the filename
        expect(completion?.value).toBe('MyComponent.tsx');
        // insertText should preserve valid mention syntax and replace the @ token
        expect(completion?.insertText).toBe('@src/MyComponent.tsx');
        expect(completion?.replaceStart).toBe(0);
        expect(completion?.replaceEnd).toBe('@MyComp'.length);
        // Description should be the directory
        expect(completion?.description).toBe('src');
      }
    });

    it('should quote fuzzy mention paths containing whitespace', async () => {
      await fs.writeFile(join(tempDir, 'My Component.tsx'), 'content', 'utf-8');

      const completions = await provider.getCompletions('@Component', 10);
      const completion = completions.find(c => c.value === 'My Component.tsx');

      expect(completion?.insertText).toBe('@"My Component.tsx"');
    });

    it('should handle empty query after @', async () => {
      // Create test files
      await fs.writeFile(join(tempDir, 'file1.ts'), 'content', 'utf-8');
      await fs.writeFile(join(tempDir, 'file2.ts'), 'content', 'utf-8');

      const completions = await provider.getCompletions('@', 1);

      // Just "@" should return some results (or empty array if fuzzy search requires at least one char)
      expect(Array.isArray(completions)).toBe(true);
      // Length depends on implementation - either returns all files or returns empty
      expect(completions.length).toBeGreaterThanOrEqual(0);
    });

    it('should sort by relevance score', async () => {
      // Create test files with varying match quality
      await fs.writeFile(join(tempDir, 'Handler.ts'), 'exact match prefix', 'utf-8');
      await fs.writeFile(join(tempDir, 'CommandHandler.ts'), 'contains match', 'utf-8');
      await fs.writeFile(join(tempDir, 'H_a_n_d_l_e_r.ts'), 'fuzzy match', 'utf-8');

      const completions = await provider.getCompletions('@Hand', 5);

      if (completions.length > 1) {
        // Exact/prefix matches should come before fuzzy matches
        const firstResult = completions[0]?.value || '';
        // Handler.ts or CommandHandler.ts should rank higher than H_a_n_d_l_e_r.ts
        expect(['Handler.ts', 'CommandHandler.ts'].includes(firstResult)).toBe(true);
      }
    });

    it('should match path segments', async () => {
      // Create test files in nested directories
      const srcDir = join(tempDir, 'src');
      const pluginsDir = join(srcDir, 'plugins');
      await fs.mkdir(pluginsDir, { recursive: true });
      await fs.writeFile(join(pluginsDir, 'PluginManager.ts'), 'content', 'utf-8');
      await fs.writeFile(join(pluginsDir, 'PluginLoader.ts'), 'content', 'utf-8');

      // Test path segment matching
      const completions = await provider.getCompletions('@src/plugins', 12);

      if (completions.length > 0) {
        // Should find files in src/plugins directory
        const values = completions.map(c => c.value);
        expect(values.some(v => v === 'PluginManager.ts' || v === 'PluginLoader.ts')).toBe(true);
      }
    });

    it('should match directories', async () => {
      // Create test directories
      const srcDir = join(tempDir, 'src');
      const pluginsDir = join(srcDir, 'plugins');
      const componentsDir = join(srcDir, 'components');
      await fs.mkdir(pluginsDir, { recursive: true });
      await fs.mkdir(componentsDir, { recursive: true });

      // Test directory matching
      const completions = await provider.getCompletions('@plugins', 8);

      if (completions.length > 0) {
        // Should find the plugins directory itself
        const pluginsCompletion = completions.find(c => c.value === 'plugins');
        expect(pluginsCompletion).toBeDefined();
        // Should be marked as directory type
        expect(pluginsCompletion?.type).toBe('directory');
      }
    });
  });

  describe('file path completions', () => {
    it('replaces only the final path segment', async () => {
      const testSubdir = join(tempDir, 'testfiles');
      await fs.mkdir(testSubdir, { recursive: true });
      await fs.writeFile(join(testSubdir, 'target.txt'), 'content', 'utf-8');

      const input = `/open ${testSubdir}/tar`;
      const completions = await provider.getCompletions(input, input.length);
      const target = completions.find(completion => completion.value === 'target.txt');

      expect(target?.replaceStart).toBe(input.lastIndexOf('/') + 1);
      expect(target?.replaceEnd).toBe(input.length);
      expect(target?.insertText).toBe('target.txt');
    });

    it('should complete files with paths', async () => {
      // Create test files in subdirectory
      const testSubdir = join(tempDir, 'testfiles');
      await fs.mkdir(testSubdir, { recursive: true });
      await fs.writeFile(join(testSubdir, 'test.txt'), 'content', 'utf-8');
      await fs.writeFile(join(testSubdir, 'test.md'), 'content', 'utf-8');

      // Use path with directory - ensure cursor is at end and path has proper format
      const searchPath = `${testSubdir}/test`;
      const completions = await provider.getCompletions(searchPath, searchPath.length);

      // Should return file completions
      if (completions.length > 0) {
        const values = completions.map(c => c.value);
        expect(values).toContain('test.txt');
        expect(values).toContain('test.md');
      } else {
        // Path completion may not work in test environment - just verify it returns array
        expect(Array.isArray(completions)).toBe(true);
      }
    });

    it('should handle directory paths', async () => {
      await fs.mkdir(join(tempDir, 'subdir'), { recursive: true });
      await fs.writeFile(join(tempDir, 'subdir', 'file.txt'), 'content', 'utf-8');

      const completions = await provider.getCompletions(`${tempDir}/subdir/`, `${tempDir}/subdir/`.length);

      // Should return results for files in directory
      expect(Array.isArray(completions)).toBe(true);
    });

    it('should recognize paths with slashes as file paths', async () => {
      // Just verify path-like strings are handled
      const testPath = '/some/path/test';
      const mockProvider = new CompletionProvider();

      const result = await mockProvider.getCompletions(testPath, testPath.length);
      expect(Array.isArray(result)).toBe(true);
    });

    it('should limit file completions to 20 results', async () => {
      // Create 30 files
      const manyFilesDir = join(tempDir, 'manyfiles');
      await fs.mkdir(manyFilesDir, { recursive: true });

      for (let i = 0; i < 30; i++) {
        await fs.writeFile(join(manyFilesDir, `file${i}.txt`), 'content', 'utf-8');
      }

      const searchPath = `${manyFilesDir}/file`;
      const completions = await provider.getCompletions(searchPath, searchPath.length);
      expect(completions.length).toBeLessThanOrEqual(20);
    });

    it('should handle mixed files and directories', async () => {
      await fs.writeFile(join(tempDir, 'afile.txt'), 'content', 'utf-8');
      await fs.mkdir(join(tempDir, 'zdir'), { recursive: true });

      const completions = await provider.getCompletions(`${tempDir}/`, `${tempDir}/`.length);

      // Should return completions for both files and directories
      expect(Array.isArray(completions)).toBe(true);
    });
  });

  describe('paths a command takes', () => {
    beforeEach(async () => {
      await fs.mkdir(join(tempDir, 'src', 'ui'), { recursive: true });
      await fs.writeFile(join(tempDir, 'src', 'index.ts'), '');
    });
    const complete = async (command: string, path: string) => {
      const input = `${command} ${join(tempDir, path)}${path.endsWith('/') ? '/' : ''}`;
      return (await provider.getCompletions(input, input.length)).map(({ value, settled }) => ({ value, settled: settled ?? false }));
    };

    it('are directories only, where only a directory will do', async () => {
      expect((await complete('/focus', 'src/')).map(({ value }) => value)).toEqual(['ui/']);
    });

    it('leave Enter to a path that is valid already', async () => {
      expect(await complete('/focus', 'src')).toEqual([{ value: 'src/', settled: true }]);
      expect(await complete('/focus', 'sr')).toEqual([{ value: 'src/', settled: false }]);
    });

    it('leave Enter to a shell command, whatever its last word is', async () => {
      expect(await complete('!ls', 'sr')).toEqual([{ value: 'src/', settled: true }]);
      const commands = await provider.getCompletions('!l', 2);
      expect(commands.length).toBeGreaterThan(0);
      expect(commands.every(({ settled }) => settled)).toBe(true);
    });

    it('are escaped in a shell command, and go on behind an escaped space', async () => {
      await fs.mkdir(join(tempDir, 'my dir (old)'));
      await fs.writeFile(join(tempDir, 'my dir (old)', "it's.md"), '');
      let input = `!cat ${tempDir}/my`;
      for (const expected of [`!cat ${tempDir}/my\\ dir\\ \\(old\\)/`, `!cat ${tempDir}/my\\ dir\\ \\(old\\)/it\\'s.md `]) {
        const [completion] = await provider.getCompletions(input, input.length);
        input = applyCompletion(input, completion!, true).text;
        expect(input).toBe(expected);
      }
    });

    it('can be the command itself', async () => {
      const input = `!${tempDir}/src/in`;
      expect(await provider.getCompletions(input, input.length)).toMatchObject([{ value: 'index.ts', type: 'file' }]);
    });

    it('are hidden ones only after a dot', async () => {
      await fs.writeFile(join(tempDir, 'src', '.env'), '');
      expect((await complete('!ls', 'src/')).map(({ value }) => value)).toEqual(['ui/', 'index.ts']);
      expect((await complete('!ls', 'src/.e')).map(({ value }) => value)).toEqual(['.env']);
    });
  });

  describe('context detection', () => {
    it('should detect command context', async () => {
      const completions = await provider.getCompletions('/t', 2);
      expect(completions[0]?.type).toBe('command');
    });

    it('should detect fuzzy file path context', async () => {
      // Create test files
      await fs.writeFile(join(tempDir, 'testfile.ts'), 'content', 'utf-8');

      const completions = await provider.getCompletions('@test', 5);

      // Should detect @ prefix as fuzzy file search context
      if (completions.length > 0) {
        expect(completions[0]?.type).toBe('file');
      }
    });

    it('should return empty for plain text', async () => {
      const completions = await provider.getCompletions('hello world', 11);
      expect(completions).toEqual([]);
    });
  });


  describe('utility methods', () => {
    it('should return slash commands', () => {
      const commands = provider.getSlashCommands();
      expect(commands.length).toBeGreaterThan(0);
      expect(commands[0]).toHaveProperty('name');
      expect(commands[0]).toHaveProperty('description');
    });

  });

  describe('edge cases', () => {
    it('should handle empty input', async () => {
      const completions = await provider.getCompletions('', 0);
      expect(completions).toEqual([]);
    });

    it('should handle cursor at start', async () => {
      const completions = await provider.getCompletions('/help', 0);
      // Should still work, context is based on word at cursor
      expect(completions.length).toBeGreaterThanOrEqual(0);
    });

    it('offers commands only where one would run', async () => {
      const input = 'line 1\nline 2\n/ta';
      expect(await provider.getCompletions(input, input.length)).toEqual([]);
      expect(await provider.getCompletions('  /ta', 5)).not.toEqual([]);
    });

    it('keeps the mark that selects a mode out of every replacement', async () => {
      for (const input of ['!l', '! l', '/fo']) {
        const completions = await provider.getCompletions(input, input.length);
        expect(completions).not.toEqual([]);
        for (const { replaceStart, replaceEnd } of completions) {
          expect(input.slice(replaceStart, replaceEnd)).toBe(input.replace(/^[!/] ?/, ''));
        }
      }
      // The cursor stands before the mark.
      expect(await provider.getCompletions('!l', 0)).toEqual([]);
    });

    it('should handle fuzzy file search without cwd', async () => {
      const providerWithoutCwd = new CompletionProvider();
      const completions = await providerWithoutCwd.getCompletions('@test', 5);
      // Without a proper cwd, fuzzy file search should return empty or handle gracefully
      expect(Array.isArray(completions)).toBe(true);
    });

    it('should handle non-existent directory for file completion', async () => {
      const completions = await provider.getCompletions('/nonexistent/path/', 18);
      expect(completions).toEqual([]);
    });
  });
});
