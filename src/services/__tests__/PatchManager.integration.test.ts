/**
 * Integration tests for PatchManager - Full end-to-end undo flow
 *
 * These tests verify the complete workflow from capturing patches
 * through the undo operation, including all edge cases.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { PatchManager, UndoResult } from '../PatchManager.js';
import { promises as fs } from 'fs';
import * as path from 'path';
import * as os from 'os';

describe('PatchManager Integration Tests', () => {
  let patchManager: PatchManager;
  let testSessionId: string;
  let testFilesDir: string;
  let testSessionsDir: string;

  // Helper to get the actual patches directory
  const getPatchesDir = () => path.join(testSessionsDir, testSessionId, 'patches');

  beforeEach(async () => {
    // Create temporary directories for testing
    const timestamp = Date.now();
    const random = Math.random().toString(36).substring(7);
    testSessionId = `test-session-${timestamp}-${random}`;
    testFilesDir = path.join(os.tmpdir(), `code-ally-test-files-${timestamp}-${random}`);
    testSessionsDir = path.join(os.tmpdir(), `code-ally-sessions-${timestamp}-${random}`);

    await fs.mkdir(testFilesDir, { recursive: true });

    // Create PatchManager with test config (isolated sessions dir)
    patchManager = new PatchManager({
      getSessionId: () => testSessionId,
      maxPatchesPerSession: 100,
      maxPatchesSizeBytes: 10 * 1024 * 1024,
      sessionsDir: testSessionsDir
    });
    await patchManager.initialize();
  });

  afterEach(async () => {
    // Cleanup
    await patchManager.cleanup();
    try {
      await fs.rm(path.join(testSessionsDir, testSessionId), { recursive: true, force: true });
      await fs.rm(testFilesDir, { recursive: true, force: true });
    } catch (error) {
      // Ignore cleanup errors
    }
  });

  describe('Full Undo Workflow', () => {
    it('should complete full write → capture → preview → undo workflow', async () => {
      const testFile = path.join(testFilesDir, 'test.txt');
      const originalContent = 'Hello\nWorld\n';
      const modifiedContent = 'Hello\nCodeAlly\n';

      // 1. Create file with original content
      await fs.writeFile(testFile, originalContent, 'utf-8');

      // 2. Capture the operation
      const patchNumber = await patchManager.captureOperation(
        'write',
        testFile,
        originalContent,
        modifiedContent
      );

      expect(patchNumber).toBe(1);

      // 3. Modify the file (simulating actual write)
      await fs.writeFile(testFile, modifiedContent, 'utf-8');

      // 4. Preview undo
      const preview = await patchManager.previewUndoSinceTimestamp(0);
      expect(preview).not.toBeNull();
      expect(preview?.length).toBe(1);
      expect(preview![0].operation_type).toBe('write');
      expect(preview![0].file_path).toBe(testFile);
      expect(preview![0].current_content).toBe(modifiedContent);
      expect(preview![0].predicted_content).toBe(originalContent);

      // 5. Execute undo
      const result = await patchManager.undoOperationsSinceTimestamp(0);

      // 6. Verify result structure
      expect(result).toBeDefined();
      expect(result.success).toBe(true);
      expect(result.reverted_files).toContain(testFile);
      expect(result.failed_operations).toHaveLength(0);

      // 7. Verify file was actually reverted
      const finalContent = await fs.readFile(testFile, 'utf-8');
      expect(finalContent).toBe(originalContent);
    });

    it('should handle multiple sequential operations', async () => {
      const file1 = path.join(testFilesDir, 'file1.txt');
      const file2 = path.join(testFilesDir, 'file2.txt');

      // Operation 1: Create file1
      await fs.writeFile(file1, '', 'utf-8');
      await patchManager.captureOperation('write', file1, '', 'Content 1\n');
      await fs.writeFile(file1, 'Content 1\n', 'utf-8');

      // Operation 2: Create file2
      await fs.writeFile(file2, '', 'utf-8');
      await patchManager.captureOperation('write', file2, '', 'Content 2\n');
      await fs.writeFile(file2, 'Content 2\n', 'utf-8');

      // Operation 3: Edit file1
      await patchManager.captureOperation('edit', file1, 'Content 1\n', 'Modified 1\n');
      await fs.writeFile(file1, 'Modified 1\n', 'utf-8');

      // Preview available operations
      const preview = await patchManager.previewUndoSinceTimestamp(0);
      expect(preview).not.toBeNull();
      expect(preview?.length).toBeGreaterThan(0);

      // Undo all available patches
      const result = await patchManager.undoOperationsSinceTimestamp(0);
      expect(result.success).toBe(true);
      expect(result.reverted_files.length).toBeGreaterThan(0);
    });

    it('should fail gracefully when file has been externally modified', async () => {
      const testFile = path.join(testFilesDir, 'test.txt');

      // Create and capture
      await fs.writeFile(testFile, 'Original\n', 'utf-8');
      await patchManager.captureOperation('edit', testFile, 'Original\n', 'Modified\n');
      await fs.writeFile(testFile, 'Modified\n', 'utf-8');

      // Externally modify file to different content
      await fs.writeFile(testFile, 'Different\n', 'utf-8');

      // Attempt undo - should fail
      const result = await patchManager.undoOperationsSinceTimestamp(0);
      expect(result.success).toBe(false);
      expect(result.failed_operations.length).toBeGreaterThan(0);
    });

    it('should validate result structure', async () => {
      const testFile = path.join(testFilesDir, 'test.txt');

      await fs.writeFile(testFile, 'Test\n', 'utf-8');
      await patchManager.captureOperation('write', testFile, '', 'Test\n');

      const result = await patchManager.undoOperationsSinceTimestamp(0);

      // Verify result has correct structure
      expect(result).toHaveProperty('success');
      expect(result).toHaveProperty('reverted_files');
      expect(result).toHaveProperty('failed_operations');
      expect(typeof result.success).toBe('boolean');
      expect(Array.isArray(result.reverted_files)).toBe(true);
      expect(Array.isArray(result.failed_operations)).toBe(true);
    });
  });

  describe('Error Handling', () => {
    it('should return proper error when undoing with no patches', async () => {
      const result = await patchManager.undoOperationsSinceTimestamp(0);

      expect(result.success).toBe(false);
      expect(result.reverted_files).toHaveLength(0);
      expect(result.failed_operations.length).toBeGreaterThan(0);
      expect(result.failed_operations[0]).toContain('No operations found');
    });

    it('should handle missing patch file gracefully', async () => {
      const testFile = path.join(testFilesDir, 'test.txt');
      await fs.writeFile(testFile, 'Test\n', 'utf-8');
      await patchManager.captureOperation('write', testFile, '', 'Test\n');

      // Delete the patch file manually
      const patchFile = path.join(getPatchesDir(), 'patch_001.diff');
      await fs.unlink(patchFile);

      const result = await patchManager.undoOperationsSinceTimestamp(0);

      expect(result.success).toBe(false);
      expect(result.failed_operations.length).toBeGreaterThan(0);
    });
  });

  describe('Partial Success Scenarios', () => {
    it('should handle partial failures correctly', async () => {
      const file1 = path.join(testFilesDir, 'file1.txt');
      const file2 = path.join(testFilesDir, 'file2.txt');

      // Create two patches
      await fs.writeFile(file1, '', 'utf-8');
      await patchManager.captureOperation('write', file1, '', 'Content 1\n');
      await fs.writeFile(file1, 'Content 1\n', 'utf-8');

      await fs.writeFile(file2, '', 'utf-8');
      await patchManager.captureOperation('write', file2, '', 'Content 2\n');
      await fs.writeFile(file2, 'Content 2\n', 'utf-8');

      // Delete file1 to cause failure, but file2 should succeed
      await fs.unlink(file1);

      const result = await patchManager.undoOperationsSinceTimestamp(0);

      // Should fail overall due to partial failure
      expect(result.success).toBe(false);
      expect(result.reverted_files).toEqual([file2]);
      expect(result.failed_operations).toHaveLength(1);

      // What was undone is not offered again, also after a restart; the rest is.
      const left = async (manager: PatchManager) => (await manager.getPatchesSinceTimestamp(0)).map(({ file_path }) => file_path);
      expect(await left(patchManager)).toEqual([file1]);
      const reopened = new PatchManager({ getSessionId: () => testSessionId, sessionsDir: testSessionsDir });
      await reopened.initialize();
      expect(await left(reopened)).toEqual([file1]);
      await reopened.cleanup();
    });
  });

  describe('Data Integrity', () => {
    it('should maintain patch index integrity after operations', async () => {
      const testFile = path.join(testFilesDir, 'test.txt');

      // Create 3 patches
      for (let i = 1; i <= 3; i++) {
        await fs.writeFile(testFile, `Content ${i - 1}\n`, 'utf-8');
        await patchManager.captureOperation(
          'edit',
          testFile,
          `Content ${i - 1}\n`,
          `Content ${i}\n`
        );
        await fs.writeFile(testFile, `Content ${i}\n`, 'utf-8');
      }

      // Undo the last 2 operations
      await patchManager.undoSinglePatch(3);
      await patchManager.undoSinglePatch(2);

      // Verify only 1 patch remains
      const preview = await patchManager.previewUndoSinceTimestamp(0);
      expect(preview?.length).toBe(1);
    });

    it('should delete patch files after successful undo', async () => {
      const testFile = path.join(testFilesDir, 'test.txt');

      await fs.writeFile(testFile, '', 'utf-8');
      await patchManager.captureOperation('write', testFile, '', 'Content\n');
      await fs.writeFile(testFile, 'Content\n', 'utf-8');

      const patchFile = path.join(getPatchesDir(), 'patch_001.diff');

      // Verify patch file exists
      const existsBefore = await fs.access(patchFile).then(() => true).catch(() => false);
      expect(existsBefore).toBe(true);

      // Undo
      await patchManager.undoOperationsSinceTimestamp(0);

      // Verify patch file is deleted
      const existsAfter = await fs.access(patchFile).then(() => true).catch(() => false);
      expect(existsAfter).toBe(false);
    });
  });

  describe('Type Safety', () => {
    it('should return correctly typed UndoResult', async () => {
      const result = await patchManager.undoOperationsSinceTimestamp(0);

      // TypeScript should ensure these properties exist
      const _success: boolean = result.success;
      const _reverted: string[] = result.reverted_files;
      const _failed: string[] = result.failed_operations;

      // Runtime validation should also pass
      expect(typeof result.success).toBe('boolean');
      expect(Array.isArray(result.reverted_files)).toBe(true);
      expect(Array.isArray(result.failed_operations)).toBe(true);
    });
  });
});
