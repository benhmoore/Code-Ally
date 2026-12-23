/**
 * PathSecurity Test Suite
 *
 * Tests for path traversal detection and command sensitivity classification
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { cwd } from 'process';
import path from 'path';
import {
  isPathWithinAllowedDirectories,
  setExtraAllowedRoots,
  DirectoryTraversalError,
  PermissionDeniedError,
} from '../PathSecurity.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import { mkdtemp, symlink, rm } from 'node:fs/promises';
import os from 'node:os';

describe('PathSecurity', () => {
  let workingDir: string;
  let registry: ServiceRegistry;

  beforeEach(() => {
    workingDir = path.resolve(cwd());
    registry = ServiceRegistry.getInstance();
  });

  afterEach(() => {
    // Clean up any registered services
    if (registry.hasService('additional_dirs_manager')) {
      registry['_services'].delete('additional_dirs_manager');
      registry['_descriptors'].delete('additional_dirs_manager');
    }
  });

  describe('isPathWithinAllowedDirectories', () => {
    it('rejects a symlink inside the workspace that resolves outside it', async () => {
      const inside = await mkdtemp(path.join(workingDir, '.path-security-'));
      await symlink('/etc/passwd', path.join(inside, 'escape'));

      try {
        expect(await isPathWithinAllowedDirectories(path.join(inside, 'escape'))).toBe(false);
      } finally {
        await rm(inside, { recursive: true, force: true });
      }
    });

    it('should allow paths within the current working directory', async () => {
      expect(await isPathWithinAllowedDirectories('./src')).toBe(true);
      expect(await isPathWithinAllowedDirectories('src/agent')).toBe(true);
      expect(await isPathWithinAllowedDirectories(path.join(workingDir, 'src'))).toBe(true);
    });

    it('should reject paths outside the current working directory', async () => {
      expect(await isPathWithinAllowedDirectories('/etc/passwd')).toBe(false);
      expect(await isPathWithinAllowedDirectories('/tmp')).toBe(false);
      expect(await isPathWithinAllowedDirectories('~/Desktop')).toBe(false);
    });

    it('should reject parent directory traversal', async () => {
      expect(await isPathWithinAllowedDirectories('../outside')).toBe(false);
      expect(await isPathWithinAllowedDirectories('../../etc')).toBe(false);
    });

    it('should allow paths within additional directories added via /add-dir', async () => {
      registry.registerInstance('additional_dirs_manager', {
        getAdditionalDirectories: () => ['/Users/test/external-project'],
      } as never);

      // Path within the additional directory should be allowed
      expect(await isPathWithinAllowedDirectories('/Users/test/external-project')).toBe(true);
      expect(await isPathWithinAllowedDirectories('/Users/test/external-project/src/file.ts')).toBe(true);

      // Path outside both CWD and additional directories should still be rejected
      expect(await isPathWithinAllowedDirectories('/Users/test/other-project')).toBe(false);
      expect(await isPathWithinAllowedDirectories('/etc/passwd')).toBe(false);
    });

    it('should work correctly when no additional directories are registered', async () => {
      // Without AdditionalDirectoriesManager registered, external paths should be rejected
      expect(await isPathWithinAllowedDirectories('/Users/test/external-project')).toBe(false);

      // But CWD paths should still work
      expect(await isPathWithinAllowedDirectories('./src')).toBe(true);
    });
  });


  describe('Error classes', () => {
    it('should create DirectoryTraversalError correctly', () => {
      const error = new DirectoryTraversalError('Test error');
      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(DirectoryTraversalError);
      expect(error.name).toBe('DirectoryTraversalError');
      expect(error.message).toBe('Test error');
    });

    it('should create PermissionDeniedError correctly', () => {
      const error = new PermissionDeniedError('Access denied');
      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(PermissionDeniedError);
      expect(error.name).toBe('PermissionDeniedError');
      expect(error.message).toBe('Access denied');
    });
  });

  describe('extra allowed roots', () => {
    it('is not widened by the ambient environment', async () => {
      // Regression: this function used to do `if (process.env.VITEST)
      // roots.push(os.tmpdir())`, so anything able to set an environment
      // variable could widen the filesystem boundary. Granting a root now
      // requires an explicit in-process call.
      const original = process.env.VITEST;
      try {
        process.env.VITEST = '1';
        setExtraAllowedRoots([]);
        expect(await isPathWithinAllowedDirectories(os.tmpdir())).toBe(false);
      } finally {
        if (original === undefined) delete process.env.VITEST;
        else process.env.VITEST = original;
        setExtraAllowedRoots([os.tmpdir()]);
      }
    });

    it('grants only the roots explicitly provided', async () => {
      const granted = await mkdtemp(path.join(os.tmpdir(), 'granted-'));
      try {
        setExtraAllowedRoots([granted]);
        expect(await isPathWithinAllowedDirectories(granted)).toBe(true);
        expect(await isPathWithinAllowedDirectories('/etc')).toBe(false);
      } finally {
        await rm(granted, { recursive: true, force: true });
        setExtraAllowedRoots([os.tmpdir()]);
      }
    });
  });
});
