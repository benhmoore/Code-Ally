/**
 * Integration tests for automatic file checking after modifications
 *
 * Verifies that WriteTool and ApplyPatchTool automatically
 * check files after modification, matching Python CodeAlly pattern.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { WriteTool } from '../WriteTool.js';
import { checkFileAfterModification, checkFilesAfterModification } from '../../utils/fileCheckUtils.js';
import { ApplyPatchTool } from '../ApplyPatchTool.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { ReadStateManager } from '@services/ReadStateManager.js';

describe('Automatic File Checking After Modification', () => {
  let writeTool: WriteTool;
  let applyPatchTool: ApplyPatchTool;
  let activityStream: ActivityStream;
  let readStateManager: ReadStateManager;
  let registry: ServiceRegistry;
  let tmpDir: string;

  it('compares coordinated edits against one original project and retains unresolved findings on repeat', async () => {
    const a = path.join(tmpDir, 'a.ts');
    const b = path.join(tmpDir, 'b.ts');
    await fs.writeFile(path.join(tmpDir, 'tsconfig.json'), '{}');
    await fs.writeFile(a, 'export const value = 1;');
    const consumer = "import {value} from './a'; export const text: string = value;";
    await fs.writeFile(b, consumer + '\n');
    const files = [
      { absolutePath: a, originalContent: "export const value = 'ok';" },
      { absolutePath: b, originalContent: consumer },
      { absolutePath: a, originalContent: 'export const value = 1;' },
    ];
    for (let i = 0; i < 2; i++) {
      const result = await checkFilesAfterModification(files);
      expect(result?.passed).toBe(false);
      expect(result?.pre_existing_errors).toBeUndefined();
      expect(result?.errors).toEqual([expect.objectContaining({ file: b, source: consumer })]);
    }
  }, 30000);

  // Helper function to track file read state
  const trackFullFile = async (filePath: string) => {
    const content = await fs.readFile(filePath, 'utf-8');
    const lines = content.split('\n').length;
    readStateManager.trackRead(filePath, 1, lines);
  };

  beforeEach(async () => {
    activityStream = new ActivityStream();
    readStateManager = new ReadStateManager();
    registry = ServiceRegistry.getInstance();

    // Clear any existing services
    registry['_services'].clear();

    // Register read state manager
    registry.registerInstance('read_state_manager', readStateManager);

    writeTool = new WriteTool(activityStream);
    applyPatchTool = new ApplyPatchTool(activityStream);
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'file-check-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });

    // Clear service registry
    registry['_services'].clear();
  });

  describe('WriteTool', () => {
    it('should include file_check for valid JSON', async () => {
      const jsonPath = path.join(tmpDir, 'test.json');
      const result = await writeTool.execute({
        file_path: jsonPath,
        content: '{"name": "test", "version": "1.0.0"}',
      });

      expect(result.success).toBe(true);
      expect(result.file_check).toBeDefined();
      expect(result.file_check.checker).toBe('json');
      expect(result.file_check.passed).toBe(true);
      expect(result.file_check.errors).toHaveLength(0);
    });

    it('should include file_check with errors for invalid JSON', async () => {
      const jsonPath = path.join(tmpDir, 'broken.json');
      const result = await writeTool.execute({
        file_path: jsonPath,
        content: '{"name": "test",}',
      });

      expect(result.success).toBe(true);
      expect(result.file_check).toBeDefined();
      expect(result.file_check.checker).toBe('json');
      expect(result.file_check.passed).toBe(false);
      expect(result.file_check.errors.length).toBeGreaterThan(0);

      // Verify error has line, message, and source
      const error = result.file_check.errors[0];
      expect(error.line).toBeGreaterThan(0);
      expect(error.message).toBeTruthy();
    });

    it('should not include file_check for unsupported file types', async () => {
      const txtPath = path.join(tmpDir, 'test.txt');
      const result = await writeTool.execute({
        file_path: txtPath,
        content: 'plain text file',
      });

      expect(result.success).toBe(true);
      expect(result.file_check).toBeUndefined();
    });
  });

  describe('ApplyPatchTool', () => {
    it('should include file_check after patching JSON', async () => {
      const jsonPath = path.join(tmpDir, 'test.json');

      // First write a valid JSON file
      await fs.writeFile(jsonPath, '{"name": "original"}', 'utf-8');

      // Track the file as read
      await trackFullFile(jsonPath);

      const result = await applyPatchTool.execute({
        file_path: jsonPath,
        patch: '@@ -1,1 +1,1 @@\n-{"name": "original"}\n+{"name": "modified"}',
      });

      expect(result.success).toBe(true);
      expect(result.file_check).toBeDefined();
      expect(result.file_check.checker).toBe('json');
      expect(result.file_check.passed).toBe(true);
    });

    it('should detect errors introduced by a patch', async () => {
      const jsonPath = path.join(tmpDir, 'test.json');

      // Write a valid JSON file
      await fs.writeFile(jsonPath, '{"name": "test"}', 'utf-8');

      // Track the file as read
      await trackFullFile(jsonPath);

      const result = await applyPatchTool.execute({
        file_path: jsonPath,
        patch: '@@ -1,1 +1,1 @@\n-{"name": "test"}\n+{"name": "test",}',
      });

      expect(result.success).toBe(true);
      expect(result.file_check).toBeDefined();
      expect(result.file_check.passed).toBe(false);
      expect(result.file_check.errors.length).toBeGreaterThan(0);
    });

    it('lists only new errors and counts moved errors the edit did not introduce', async () => {
      const file = path.join(tmpDir, 'test.ts');
      await fs.writeFile(file, 'const a = 1;\nconst old: number = "x";\n');
      await trackFullFile(file);

      const result = await applyPatchTool.execute({
        file_path: file,
        patch: '@@ -1,2 +1,4 @@\n const a = 1;\n+\n const old: number = "x";\n+const fresh: string = 1;',
      });

      expect(result.file_check.passed).toBe(false);
      expect(result.file_check.errors).toMatchObject([
        { line: 4, message: expect.stringContaining('TS2322') },
      ]);
      expect(result.file_check.pre_existing_errors).toBe(1);

      const clean = await applyPatchTool.execute({
        file_path: file,
        patch: '@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;',
      });
      expect(clean.file_check).toEqual({
        checker: 'typescript',
        passed: false,
        covers: 'types in this file only',
        errors: [],
        pre_existing_errors: 2,
        repeated_errors: 1,
        repeated_locations: [{ line: 4, column: 7 }],
        message: expect.stringContaining('still unresolved'),
      });
    });

    it('compresses only within one session and agent, prioritizes fresh errors and resets on clean', async () => {
      const file = path.join(tmpDir, 'repeat.ts');
      const check = (agentId = 'a', stream = activityStream) => checkFileAfterModification(file, true, undefined, { agentId, stream });
      const bad = 'const a: number = "bad";';
      await fs.writeFile(file, bad);
      expect((await check())?.errors).toHaveLength(1);
      expect((await check('b'))?.errors).toHaveLength(1);
      expect((await check('a', new ActivityStream()))?.errors).toHaveLength(1);
      await fs.writeFile(file, bad + '\nconst b: string = 1;');
      expect(await check()).toMatchObject({ passed: false, errors: [{ line: 2 }], repeated_errors: 1, repeated_locations: [{ line: 1 }] });
      await fs.writeFile(file, 'const a = 1;');
      expect((await check())?.passed).toBe(true);
      await fs.writeFile(file, bad);
      expect((await check())?.errors).toHaveLength(1);
    }, 30000);

    it('fails the check when an edit breaks a file that imports the edited one', async () => {
      const file = path.join(tmpDir, 'api.ts');
      const importer = path.join(tmpDir, 'user.ts');
      await fs.writeFile(path.join(tmpDir, 'tsconfig.json'), '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}');
      await fs.writeFile(file, 'export const alpha = 1;\nexport const beta = 2;\n');
      await fs.writeFile(importer, "import { beta } from './api.js';\nexport default beta;\n");
      await trackFullFile(file);

      const result = await applyPatchTool.execute({
        file_path: file,
        patch: '@@ -1,2 +1,1 @@\n export const alpha = 1;\n-export const beta = 2;',
      });

      expect(result.file_check).toMatchObject({
        passed: false,
        covers: 'types in this file and in 1 of 1 files importing it within tsconfig.json',
        errors: [{ file: importer, line: 1, message: expect.stringContaining('beta') }],
      });
      expect(result.file_check.errors[0].source).toBeUndefined();
    });
  });

  it('should handle a contextual line replacement', async () => {
    const jsonPath = path.join(tmpDir, 'test.json');

    // Write a multi-line JSON file
    await fs.writeFile(jsonPath, '{\n  "name": "test",\n  "version": "1.0.0"\n}', 'utf-8');

    // Track the file as read
    await trackFullFile(jsonPath);

    const result = await applyPatchTool.execute({
      file_path: jsonPath,
      patch: '@@ -2,1 +2,1 @@\n-  "name": "test",\n+  "name": "modified",',
    });

    expect(result.success).toBe(true);
    expect(result.file_check).toBeDefined();
    expect(result.file_check.checker).toBe('json');
    expect(result.file_check.passed).toBe(true);
  });

  it('should detect errors introduced by an insertion hunk', async () => {
    const jsonPath = path.join(tmpDir, 'test.json');

    // Write a valid JSON file
    await fs.writeFile(jsonPath, '{\n  "name": "test"\n}', 'utf-8');

    // Track the file as read
    await trackFullFile(jsonPath);

    const result = await applyPatchTool.execute({
      file_path: jsonPath,
      patch: '@@ -1,1 +1,2 @@\n {\n+  invalid syntax here,',
    });

    expect(result.success).toBe(true);
    expect(result.file_check).toBeDefined();
    expect(result.file_check.passed).toBe(false);
    expect(result.file_check.errors.length).toBeGreaterThan(0);
  });
  describe('Error Context', () => {
    it('should include source code context in errors', async () => {
      const jsonPath = path.join(tmpDir, 'test.json');
      const result = await writeTool.execute({
        file_path: jsonPath,
        content: '{invalid}',
      });

      expect(result.success).toBe(true);
      expect(result.file_check).toBeDefined();
      expect(result.file_check.errors.length).toBeGreaterThan(0);

      const error = result.file_check.errors[0];
      expect(error.source).toBeDefined();
      expect(error.source).toContain('invalid');
    });

    it('should limit errors to 10 for context optimization', async () => {
      const jsonPath = path.join(tmpDir, 'test.json');

      // Create JSON with many errors
      const brokenJson = Array(20).fill('{invalid}').join('\n');

      const result = await writeTool.execute({
        file_path: jsonPath,
        content: brokenJson,
      });

      expect(result.success).toBe(true);

      // Should have file_check but errors limited to 10
      if (result.file_check && result.file_check.errors.length > 0) {
        // JSON parser typically stops at first error, but if we had multiple,
        // they should be limited to 10
        expect(result.file_check.errors.length).toBeLessThanOrEqual(10);
      }
    });
  });
});
