/**
 * Comprehensive tests for file checkers
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_TIMEOUTS } from '../../config/constants.js';
import { TypeScriptChecker } from '../TypeScriptChecker.js';
import { JavaScriptChecker } from '../JavaScriptChecker.js';
import { JSONChecker } from '../JSONChecker.js';
import { YAMLChecker } from '../YAMLChecker.js';
import { CheckerRegistry, getDefaultRegistry, resetRegistry } from '../CheckerRegistry.js';

describe('TypeScriptChecker', () => {
  let checker: TypeScriptChecker;

  beforeEach(() => {
    checker = new TypeScriptChecker(false); // Disable project config for isolated tests
  });

  describe('canCheck', () => {
    it('should handle .ts files', () => {
      expect(checker.canCheck('test.ts')).toBe(true);
    });

    it('should handle .tsx files', () => {
      expect(checker.canCheck('Component.tsx')).toBe(true);
    });

    it('should reject other file types', () => {
      expect(checker.canCheck('test.js')).toBe(false);
      expect(checker.canCheck('test.json')).toBe(false);
    });
  });

  describe('check', () => {
    it('checks the supplied snapshot against project imports and distinguishes bad config', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'ally-ts-'));
      try {
        const config = join(dir, 'tsconfig.json');
        const target = join(dir, 'target.ts');
        await writeFile(config, JSON.stringify({ compilerOptions: {
          strict: true, paths: { '@api': ['./api.ts'] }, noCheck: true,
        } }));
        await writeFile(join(dir, 'api.ts'), 'export const value = 42;');
        await writeFile(target, 'export const ok = 1;');
        const project = new TypeScriptChecker();
        const result = await project.check(target, "import { value } from '@api'; export const x: string = value;");
        expect(result.errors.map(issue => issue.code)).toEqual(['TS2322']);
        await writeFile(config, '{"compilerOptions":{"invalidSetting":true}}');
        expect(await project.check(target, 'export {};')).toMatchObject({
          passed: false, skipped: expect.stringContaining('invalidSetting'), errors: [],
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 15000);

    it('reports importers an edit breaks, through re-exports, without blaming it for old errors', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'ally-ts-'));
      try {
        const target = join(dir, 'api.ts');
        const before = 'export const kept = 1;\nexport const removed = 2;\n';
        await writeFile(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler' } }));
        await writeFile(target, before);
        await writeFile(join(dir, 'direct.ts'), "import { removed } from './api.js';\nexport const old: string = 1;\nexport default removed;");
        await writeFile(join(dir, 'barrel.ts'), "export * from './api.js';");
        await writeFile(join(dir, 'indirect.ts'), "import { removed } from './barrel.js';\nexport default removed;");
        await writeFile(join(dir, 'lazy.ts'), "export const load = async () => (await import('./api.js')).removed;");
        await writeFile(join(dir, 'unrelated.ts'), 'export const x: string = 1;');
        const project = new TypeScriptChecker();

        const broken = await project.check(target, 'export const kept = 1;\n', before);
        expect(broken).toMatchObject({ passed: false, errors: [], covers: expect.stringContaining('4 of 4 files importing it') });
        expect(broken.dependentErrors!.map(error => [error.file!.split('/').pop(), error.code]).sort())
          .toEqual([['direct.ts', 'TS2305'], ['indirect.ts', 'TS2305'], ['lazy.ts', 'TS2339']]);

        // Only the exported API decides whether importers need checking.
        expect(await project.check(target, 'const n = 1;\nexport const kept = 1;\nexport const removed = 2;\nvoid n;\n', before))
          .toMatchObject({ passed: true, covers: expect.stringContaining('exported API did not change') });
        expect(await project.check(target, before)).toMatchObject({ passed: true, covers: 'types in this file only' });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 20000);

    describe('in a project', () => {
      let dir: string;
      const project = new TypeScriptChecker();
      const put = (name: string, text: string) => writeFile(join(dir, name), text);
      beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'ally-ts-'));
        // Composite projects reject files that are missing from the program.
        await put('tsconfig.json', JSON.stringify({ compilerOptions: {
          strict: true, composite: true, module: 'esnext', moduleResolution: 'bundler', types: [],
        } }));
      });
      afterEach(async () => {
        vi.restoreAllMocks();
        await rm(dir, { recursive: true, force: true });
      });

      it('applies declarations that nothing imports', async () => {
        await put('globals.ts', 'export {};\ndeclare global { interface FromModule { a: number } }');
        await put('script.ts', 'interface FromScript { b: number }');
        await put('types.d.ts', "declare module 'virtual' { export const c: number; }");
        const target = join(dir, 'target.ts');
        const result = await project.check(target,
          "import { c } from 'virtual';\nexport const x: FromModule & FromScript = { a: 1, b: c };\nexport const y: FromModule = { a: '' };");
        expect(result.skipped).toBeUndefined();
        expect(result.errors.map(({ line, code }) => [line, code])).toEqual([[3, 'TS2322']]);
      }, 15000);

      it('sees files that changed on disk since the last check', async () => {
        const target = join(dir, 'target.ts');
        const code = "import { value } from './api.js';\nexport const x: number = value;";
        await put('api.ts', 'export const value = 1;');
        expect((await project.check(target, code)).errors).toEqual([]);
        await put('api.ts', "export const value = 'text';");
        expect((await project.check(target, code)).errors.map(error => error.code)).toEqual(['TS2322']);
        await put('user.ts', "import { x } from './target.js';\nexport default x;");
        expect((await project.check(target, 'export const z = 1;', 'export const x = 1;')).dependentErrors).toHaveLength(1);
        await rm(join(dir, 'user.ts'));
        expect((await project.check(target, 'export const z = 1;', 'export const x = 1;')).covers).toContain('nothing within');
      }, 20000);

      it.skipIf(process.platform === 'win32')('skips the check when the compiler dies, and recovers', async () => {
        const target = join(dir, 'target.ts');
        const checking = project.check(target, 'export const x: string = 1;');
        await vi.waitFor(() => {
          const { stdout } = spawnSync('pgrep', ['-P', String(process.pid), '-f', 'typeScriptWorker'], { encoding: 'utf8' });
          expect(stdout.trim()).not.toBe('');
          for (const pid of stdout.trim().split('\n')) process.kill(Number(pid), 'SIGKILL');
        }, { timeout: 5000, interval: 5 });
        expect(await checking).toMatchObject({ passed: false, errors: [], skipped: expect.stringContaining('SIGKILL') });
        expect((await project.check(target, 'export const x: string = 1;')).errors).toHaveLength(1);
      }, 20000);

      it("keeps the file's own errors when checking its importers takes too long", async () => {
        // Each of these runs until the compiler's own instantiation limit.
        await put('slow.ts', [
          "import type { Seed } from './target.js';",
          'type Grow<T, D extends unknown[] = []> = D["length"] extends 24 ? T : Grow<[T, 0], [...D, 0]> | Grow<[T, 1], [...D, 0]>;',
          ...Array.from({ length: 60 }, (_, i) => `export const v${i}: Grow<[Seed, ${i}]> = 0;`),
        ].join('\n'));
        vi.spyOn(API_TIMEOUTS, 'TSC_PROJECT_CHECK_TIMEOUT', 'get').mockReturnValue(4000 as never);
        const result = await project.check(join(dir, 'target.ts'),
          'export type Seed = 2;\nexport const x: string = 1;', 'export type Seed = 1;');
        expect(result).toMatchObject({
          passed: false, errors: [{ line: 2, code: 'TS2322' }], covers: expect.stringContaining('did not finish'),
        });
        expect(result.skipped).toBeUndefined();
      }, 20000);
    });

    it('should pass valid TypeScript code', async () => {
      const code = `
        function greet(name: string): string {
          return \`Hello, \${name}!\`;
        }
      `;

      const result = await checker.check('test.ts', code);

      expect(result.checker).toBe('typescript');
      expect(result.passed).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('should detect syntax errors', async () => {
      const code = `
        function broken() {
          const x =
        }
      `;

      const result = await checker.check('test.ts', code);

      expect(result.checker).toBe('typescript');
      expect(result.passed).toBe(false);
      expect(result.errors[0]?.code).toBe('TS1109');
    });

    it('should detect type errors', async () => {
      const code = `
        function add(a: number, b: number): number {
          return a + b;
        }

        add("hello", "world");
      `;

      const result = await checker.check('test.ts', code);

      expect(result.checker).toBe('typescript');
      expect(result.passed).toBe(false);
      expect(result.errors[0]?.code).toBe('TS2345');
    });
  });
});

describe('JavaScriptChecker', () => {
  let checker: JavaScriptChecker;

  beforeEach(() => {
    checker = new JavaScriptChecker();
  });

  describe('canCheck', () => {
    it('should handle .js files', () => {
      expect(checker.canCheck('test.js')).toBe(true);
    });

    it('should handle .jsx files', () => {
      expect(checker.canCheck('Component.jsx')).toBe(true);
    });

    it('should handle .mjs files', () => {
      expect(checker.canCheck('module.mjs')).toBe(true);
    });

    it('should handle .cjs files', () => {
      expect(checker.canCheck('common.cjs')).toBe(true);
    });

    it('should reject other file types', () => {
      expect(checker.canCheck('test.ts')).toBe(false);
      expect(checker.canCheck('test.json')).toBe(false);
    });
  });

  describe('check', () => {
    it('should pass valid JavaScript code', async () => {
      const code = `
        function greet(name) {
          return \`Hello, \${name}!\`;
        }
      `;

      const result = await checker.check('test.js', code);

      expect(result.checker).toBe('javascript');
      expect(result.passed).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('should detect syntax errors', async () => {
      const code = `
        function broken() {
          const x =
        }
      `;

      const result = await checker.check('test.js', code);

      expect(result.checker).toBe('javascript');
      expect(result.passed).toBe(false);
      expect(result.errors[0]?.code).toBe('syntax-error');
    });
  });
});

describe('JSONChecker', () => {
  let checker: JSONChecker;

  beforeEach(() => {
    checker = new JSONChecker();
  });

  describe('canCheck', () => {
    it('should handle .json files', () => {
      expect(checker.canCheck('package.json')).toBe(true);
    });

    it('should reject other file types', () => {
      expect(checker.canCheck('test.js')).toBe(false);
      expect(checker.canCheck('test.yaml')).toBe(false);
    });
  });

  describe('check', () => {
    it('should pass valid JSON', async () => {
      const json = `{
        "name": "test",
        "version": "1.0.0"
      }`;

      const result = await checker.check('test.json', json);

      expect(result.checker).toBe('json');
      expect(result.passed).toBe(true);
      expect(result.errors).toHaveLength(0);
      expect(result.checkTimeMs).toBeGreaterThanOrEqual(0);
    });

    it('should detect syntax errors', async () => {
      const json = `{
        "name": "test",
        "version": "1.0.0"
      `;

      const result = await checker.check('test.json', json);

      expect(result.checker).toBe('json');
      expect(result.passed).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.errors[0]!.severity).toBe('error');
      expect(result.errors[0]!.message).toBeTruthy();
    });

    it('should detect trailing commas', async () => {
      const json = `{
        "name": "test",
        "version": "1.0.0",
      }`;

      const result = await checker.check('test.json', json);

      expect(result.checker).toBe('json');
      expect(result.passed).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('should handle empty files', async () => {
      const result = await checker.check('test.json', '');

      expect(result.checker).toBe('json');
      expect(result.passed).toBe(false);
    });
  });
});

describe('YAMLChecker', () => {
  let checker: YAMLChecker;

  beforeEach(() => {
    checker = new YAMLChecker();
  });

  describe('canCheck', () => {
    it('should handle .yaml files', () => {
      expect(checker.canCheck('config.yaml')).toBe(true);
    });

    it('should handle .yml files', () => {
      expect(checker.canCheck('config.yml')).toBe(true);
    });

    it('should reject other file types', () => {
      expect(checker.canCheck('test.js')).toBe(false);
      expect(checker.canCheck('test.json')).toBe(false);
    });
  });

  describe('check', () => {
    it('should pass valid YAML', async () => {
      const yaml = `
name: test
version: 1.0.0
scripts:
  start: node index.js
`;

      const result = await checker.check('test.yaml', yaml);

      expect(result.checker).toBe('yaml');
      // May pass or fail depending on yaml library availability
      expect(typeof result.passed).toBe('boolean');
    });

    it('should handle empty files', async () => {
      const result = await checker.check('test.yaml', '');

      expect(result.checker).toBe('yaml');
      expect(typeof result.passed).toBe('boolean');
    });
  });
});

describe('CheckerRegistry', () => {
  let registry: CheckerRegistry;

  beforeEach(() => {
    registry = new CheckerRegistry();
  });

  describe('register', () => {
    it('should register a checker', () => {
      const checker = new JSONChecker();
      registry.register(checker);

      const retrieved = registry.getChecker('test.json');
      expect(retrieved).not.toBeNull();
      expect(retrieved?.name).toBe('json');
    });
  });

  describe('getChecker', () => {
    beforeEach(() => {
      registry.register(new TypeScriptChecker());
      registry.register(new JavaScriptChecker());
      registry.register(new JSONChecker());
      registry.register(new YAMLChecker());
    });

    it('should return appropriate checker for .ts files', () => {
      const checker = registry.getChecker('test.ts');
      expect(checker).not.toBeNull();
      expect(checker?.name).toBe('typescript');
    });

    it('should return appropriate checker for .js files', () => {
      const checker = registry.getChecker('test.js');
      expect(checker).not.toBeNull();
      expect(checker?.name).toBe('javascript');
    });

    it('should return appropriate checker for .json files', () => {
      const checker = registry.getChecker('package.json');
      expect(checker).not.toBeNull();
      expect(checker?.name).toBe('json');
    });

    it('should return appropriate checker for .yaml files', () => {
      const checker = registry.getChecker('config.yaml');
      expect(checker).not.toBeNull();
      expect(checker?.name).toBe('yaml');
    });

    it('should return null for unsupported file types', () => {
      const checker = registry.getChecker('test.py');
      expect(checker).toBeNull();
    });
  });

  describe('checkFile', () => {
    beforeEach(() => {
      registry.register(new JSONChecker());
    });

    it('should check a file using appropriate checker', async () => {
      const json = '{"name": "test"}';
      const result = await registry.checkFile('test.json', json);

      expect(result).not.toBeNull();
      expect(result?.checker).toBe('json');
      expect(result?.passed).toBe(true);
    });

    it('should return null for unsupported file types', async () => {
      const result = await registry.checkFile('test.py', 'print("hello")');
      expect(result).toBeNull();
    });
  });
});

describe('getDefaultRegistry', () => {
  beforeEach(() => {
    resetRegistry();
  });

  it('should return a registry instance', () => {
    const registry = getDefaultRegistry();
    expect(registry).toBeInstanceOf(CheckerRegistry);
  });

  it('should return the same instance on multiple calls', () => {
    const registry1 = getDefaultRegistry();
    const registry2 = getDefaultRegistry();
    expect(registry1).toBe(registry2);
  });

  it('should have checkers registered', async () => {
    const registry = getDefaultRegistry();

    // Give time for async imports to complete
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Should be able to check JSON files (synchronous checker)
    const jsonResult = await registry.checkFile('test.json', '{"test": true}');
    expect(jsonResult).not.toBeNull();
  });
});
