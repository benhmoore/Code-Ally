/**
 * Tests for BashTool
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { BashTool } from '@tools/BashTool.js';
import { ActivityStream } from '@services/ActivityStream.js';
import { CircularBuffer } from '@services/BashProcessManager.js';

describe('BashTool', () => {
  let activityStream: ActivityStream;
  let bashTool: BashTool;

  beforeEach(() => {
    activityStream = new ActivityStream();
    bashTool = new BashTool(activityStream);
  });

  describe('basic properties', () => {
    it('should have correct name', () => {
      expect(bashTool.name).toBe('bash');
    });

    it('should require confirmation', () => {
      expect(bashTool.requiresConfirmation({})).toBe(true);
    });

    it('should have function definition', () => {
      const def = bashTool.getFunctionDefinition();
      expect(def.function.name).toBe('bash');
      expect(def.function.parameters.required).toContain('command');
    });
  });

  describe('execute', () => {
    it('should execute simple command', async () => {
      const result = await bashTool.execute({
        command: 'echo "Hello World"',
      });

      expect(result.success).toBe(true);
      expect(result.content).toContain('Hello World');
      expect(result.return_code).toBe(0);
    });

    it.each([
      ['a failure', 'echo out; echo warned >&2; exit 3', false],
      ['a success', 'echo out; echo warned >&2', true],
    ])('shows both streams of %s as a terminal does, and names them only for the model', async (_name, command, success) => {
      const result = await bashTool.execute({ command });
      expect(result).toMatchObject({ success, content: 'out\n', stderr: 'warned\n', display_content: 'out\nwarned\n' });
      expect(bashTool.getPersistableOutput(result)).toBe('stdout:\nout\nstderr:\nwarned\n');
    });

    it('flags a failed && chain masked by cleanup without skipping cleanup or changing the status', async () => {
      const result = await bashTool.execute({
        command: 'true && (exit 7) && echo skipped; echo cleanup-status=$?',
      });
      expect(result).toMatchObject({ success: true, return_code: 0, content: 'cleanup-status=7\n', stderr: '' });
      expect(result.warning).toContain('earlier step returned nonzero');
      expect(result.warning).toContain('(7, at or after `true`)');
    });

    it.each([
      'grep zz /dev/null; echo done',
      'echo a | grep zz; echo done',
      '[[ a == b ]]; echo done',
      'if grep -q zz /dev/null; then echo yes; else echo done; fi',
      'grep zz /dev/null | head -3; echo done',
      'cat /dev/null 2>/dev/null | grep "a  b" | sort | head -3; echo done',
      'cat package-lock.json package-lock.json | head -1 >/dev/null; echo done',
    ])('does not warn about an empty search or a reader cut short: %s', async command => {
      const result = await bashTool.execute({ command });
      expect(result).toMatchObject({ success: true, content: 'done\n', stderr: '' });
      expect(result.warning).toBeUndefined();
    });

    it.each([
      ['grep zz /dev/null; false; echo done', '(1, at or after `false`)'],
      ['(exit 1) | grep zz; echo done', '(1, at or after `grep zz`)'],
      ['grep zz /missing-file 2>/dev/null; echo done', '(2, at or after `grep zz'],
      ['false | cat; echo done', '(1, at or after `false`)'],
      ['false | grep zz; echo done', '(1, at or after `false`)'],
      ['grep zz /dev/null; (exit 1) | cat; echo done', '(1, at or after `cat`)'],
      ['true | true | true | false | true; echo done', '(1, at or after `true`)'],
    ])('still reports a real failure around a search: %s', async (command, expected) => {
      const result = await bashTool.execute({ command });
      expect(result.content).toBe('done\n');
      expect(result.warning).toContain(expected);
    });

    it.each([
      ['false | true; echo "$? ${PIPESTATUS[*]}"', '1 1 0\n'],
      ['(exit 7) | cat; echo "${PIPESTATUS[0]}"', '7\n'],
      ['true | true; echo "$? ${PIPESTATUS[*]}"', '0 0 0\n'],
      ['echo hi there >/dev/null; echo "$_"', 'there\n'],
      ['set -u; false; echo "$?"', '1\n'],
      ['for i in {1..50}; do false; done; echo "$?"', '1\n'],
      ['grep zz /dev/null; (exit 7) | cat; echo "$? ${PIPESTATUS[*]}"', '7 7 0\n'],
      ['false; (exit 7) | cat | cat; echo "$?"', '7\n'],
      ['false; { echo a; exit 3; } | cat; echo "$?"', 'a\n3\n'],
      ['f() { local x=1; false; return 4; }; f; echo "$?"', '4\n'],
      ['false; sleep 0 & wait $!; echo "$?"', '0\n'],
      ['x=$(false; echo sub); echo "$x"', 'sub\n'],
    ])('leaves shell state unchanged while observing: %s', async (command, content) => {
      expect(await bashTool.execute({ command })).toMatchObject({ success: true, content, stderr: '' });
    });

    it('leaves successful stderr and explicitly preserved failure statuses alone', async () => {
      const ok = await bashTool.execute({ command: 'echo progress >&2; echo done' });
      expect(ok.warning).toBeUndefined();
      expect(ok.stderr).toBe('progress\n');
      const failure = await bashTool.execute({ command: "trap 'echo cleanup' EXIT; false | true" });
      expect(failure).toMatchObject({ success: false, return_code: 1, content: 'cleanup\n' });
      expect(failure.warning).toBeUndefined();
    });

    const big = 'cat package-lock.json package-lock.json package-lock.json';
    it.each([
      `${big} | head -1`,
      `true && ${big} | grep . | head -1;`,
    ])('succeeds when the last pipeline only stopped reading early: %s', async command => {
      const result = await bashTool.execute({ command });
      expect(result).toMatchObject({ success: true, return_code: 0, content: '{\n' });
      expect(result.warning).toBeUndefined();
    });

    it.each([
      ['a later step was skipped', `${big} | head -1 && echo skipped`],
      ['the writer is not a plain reader', 'yes | head -1'],
    ])('explains exit code 141 when %s', async (_case, command) => {
      const result = await bashTool.execute({ command });
      expect(result).toMatchObject({ success: false, return_code: 141 });
      expect(result.error).toContain('SIGPIPE');
      expect(result.content).not.toContain('skipped');
    });

    it('reports a failure status chosen by the command', async () => {
      expect(await bashTool.execute({ command: 'exit 7' })).toMatchObject({ success: false, return_code: 7 });
    });

    it('should handle command with non-zero exit code', async () => {
      const args = { command: 'exit 1' };
      const result = await bashTool.execute({
        ...args,
      });

      expect(result.success).toBe(false); // Command failed
      expect(result.error).toBe('Command exited with code 1');
      expect(result.return_code).toBe(1);
      expect(result.content).toBe('');
      expect(result.stderr).toBe('');
    });

    it('does not hide a failed pipeline stage behind a successful formatter', async () => {
      const result = await bashTool.execute({
        command: `node -e "process.exit(7)" | tail -n 1`,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('code 7');
    });

    it('preserves stdout diagnostics when a failed command also writes stderr', async () => {
      const result = await bashTool.execute({
        command: `node -e "console.log('actionable failure'); console.error('warning only'); process.exit(1)"`,
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Command exited with code 1');
      expect(result.content).toBe('actionable failure\n');
      expect(result.stderr).toBe('warning only\n');
      expect(result.return_code).toBe(1);
    });

    it('should require command parameter', async () => {
      const result = await bashTool.execute({});

      expect(result.success).toBe(false);
      expect(result.error).toContain('command parameter is required');
      expect(result.error_type).toBe('validation_error');
    });

    it('should use working directory if provided', async () => {
      const result = await bashTool.execute({
        command: 'pwd',
        working_dir: process.cwd(),
      });

      expect(result.success).toBe(true);
      expect(result.content).toContain(process.cwd());
    });

    it('should respect timeout', async () => {
      const result = await bashTool.execute({
        command: 'sleep 10',
        timeout: 1, // 1 second
      });

      // Should timeout and fail
      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
      expect(result.transitioned).not.toBe(true);
    }, 10000); // Increase test timeout

    it('accepts an explicit infinite timeout without scheduling Infinity', async () => {
      const result = await bashTool.execute({ command: 'printf ok', timeout: -1 });
      expect(result.success).toBe(true);
      expect(result.content).toBe('ok');
    });

    it('describes one overall deadline instead of a separate silence timeout', () => {
      const definition = bashTool.getFunctionDefinition();
      const properties = definition.function.parameters.properties as Record<string, { description?: string }>;

      expect(properties.command?.description).toContain('stdin is closed');
      expect(properties.command?.description).not.toContain('idle');
      expect(properties.timeout?.description).toContain('Foreground wait');
      expect(properties.timeout?.description).toContain('same command continues');
      expect(properties.timeout?.description).toContain('default 120');
    });

    it('defaults to plain output and provides rg even without a system copy', async () => {
      const result = await bashTool.execute({ command: 'echo "$NO_COLOR:${FORCE_COLOR-unset}" && rg --version' });
      // Setting FORCE_COLOR to anything, 0 included, turns colour on in Python's rich.
      expect(result.content).toContain('1:unset');
      expect(result.content).toContain('ripgrep');
    });

    it('uses a noninteractive environment', async () => {
      const result = await bashTool.execute({ command: 'printf "%s:%s:%s" "$CI" "$GIT_TERMINAL_PROMPT" "$PAGER"' });
      expect(result.content).toBe('1:0:cat');
    });

    it('should block dangerous commands', async () => {
      const result = await bashTool.execute({
        command: 'rm -rf /',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('disallowed');
      expect(result.error_type).toBe('security_error');
    });

    it('does not confuse an absolute descendant with the filesystem root', async () => {
      const result = await bashTool.execute({
        command: 'printf "%s" "rm -rf /tmp/isolated-test-state"',
      });

      expect(result.success).toBe(true);
      expect(result.content).toBe('rm -rf /tmp/isolated-test-state');
    });
  });

  describe('background process validation', () => {
    it.each([
      'node server.js &',
      'node server.js&',
      'first & second',
    ])('rejects shell-detached commands in supervised mode: %s', (command) => {
      expect(bashTool.validateArgs({ command, run_in_background: true })).toMatchObject({
        valid: false,
        error_type: 'validation_error',
      });
    });

    it.each([
      'first && second',
      'node server.js 2>&1',
      'node server.js &>server.log',
      'node server.js |& tee server.log',
      'printf "&"',
      "printf '&'",
      'printf \\&',
    ])('preserves non-background uses of ampersands: %s', (command) => {
      expect(bashTool.validateArgs({ command, run_in_background: true })).toBeNull();
    });

    it('allows ordinary foreground shell backgrounding', () => {
      expect(bashTool.validateArgs({ command: 'short-task &', run_in_background: false })).toBeNull();
    });
  });

  it('bounds giant no-newline background output by bytes', () => {
    const buffer = new CircularBuffer(10_000, 1024);
    buffer.append('x'.repeat(10_000));
    expect(Buffer.byteLength(buffer.getLines().join('\n'))).toBeLessThanOrEqual(1024);
  });
});
