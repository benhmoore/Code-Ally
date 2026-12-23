import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { UserError } from '../../utils/UserError.js';
import { VERSION } from '../../utils/version.js';
import { parseArguments, type CLIOptions } from '../arguments.js';

const parse = (...args: string[]) => parseArguments(['node', 'ally', ...args]);
const options = (...args: string[]) => parse(...args)?.options;
/** What `--help` and `--version` print. */
function printed(...args: string[]): string {
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  expect(parse(...args)).toBeUndefined();
  return write.mock.calls.map(([text]) => text).join('');
}
afterEach(() => { vi.restoreAllMocks(); });

describe('options', () => {
  it('are absent unless they are given', () => {
    expect(parse()).toEqual({ options: {}, scheduler: undefined });
  });

  it.each<[string[], CLIOptions]>([
    [['--model', 'qwen2.5:7b', '--provider', 'openai-compat', '--endpoint', 'http://127.0.0.1:8014'],
      { model: 'qwen2.5:7b', provider: 'openai-compat', endpoint: 'http://127.0.0.1:8014' }],
    [['--temperature', '0.7', '--context-size', '32768', '--max-tokens', '4096'], { temperature: 0.7, contextSize: 32768, maxTokens: 4096 }],
    [['--resume'], { resume: true }],
    [['--resume', 'session-123'], { resume: 'session-123' }],
    [['--session', 'mine'], { session: 'mine' }],
    [['--no-session'], { session: false }],
    [['--session-list'], { sessionList: true }],
    [['--session-delete', 'old'], { sessionDelete: 'old' }],
    [['--once', 'What is it?'], { once: 'What is it?' }],
    [['-1', 'Hello'], { once: 'Hello' }],
    [['--output-format', 'stream-json', '--input-format', 'stream-json'], { outputFormat: 'stream-json', inputFormat: 'stream-json' }],
    [['--ready-file', '/tmp/ally.ready'], { readyFile: '/tmp/ally.ready' }],
    [['--permission-mode', 'auto'], { permissionMode: 'auto' }],
    [['--auto-confirm'], { autoConfirm: true }],
    [['--no-auto-confirm'], { autoConfirm: false }],
    [['--allowed-tools', 'Read, Bash(git diff:*) ,'], { allowedTools: ['Read', 'Bash(git diff:*)'] }],
    [['--durable-objective'], { durableObjective: true }],
    [['--init'], { init: true }],
    [['--config-show'], { configShow: true }],
    [['--config-show', 'model'], { configShow: 'model' }],
    [['--config-set', 'model=llama3.2'], { configSet: 'model=llama3.2' }],
    [['--config-reset', '--yes'], { configReset: true, yes: true }],
    [['--config-reset', 'model'], { configReset: 'model' }],
    [['--profile', 'work', '--profile-create', 'new', '--profile-from', 'work'], { profile: 'work', profileCreate: 'new', profileFrom: 'work' }],
    [['-v', '--debug'], { verbose: true, debug: true }],
  ])('%j', (args, expected) => {
    expect(options(...args)).toEqual(expected);
  });

  it('have the type of what they parse', () => {
    expectTypeOf<CLIOptions['contextSize']>().toEqualTypeOf<number | undefined>();
    expectTypeOf<CLIOptions['resume']>().toEqualTypeOf<string | true | undefined>();
    expectTypeOf<CLIOptions['permissionMode']>().toEqualTypeOf<'manual' | 'auto' | 'allow-all' | undefined>();
  });
});

describe('the scheduler', () => {
  it.each([
    [['status'], { action: 'status' }],
    [['install'], { action: 'install' }],
    [['uninstall'], { action: 'uninstall' }],
    [['tick'], { action: 'tick' }],
    [['list'], { action: 'list', all: false }],
    [['list', '--all'], { action: 'list', all: true }],
    [['run', 't-1'], { action: 'run', taskId: 't-1' }],
  ])('%j', (args, scheduler) => {
    expect(parse('--profile', 'work', 'scheduler', ...args)).toEqual({ options: { profile: 'work' }, scheduler });
  });

  it('is only a command where a command goes', () => {
    expect(parse('--once', 'scheduler')).toEqual({ options: { once: 'scheduler' }, scheduler: undefined });
  });
});

describe('what cannot be understood', () => {
  it.each([
    [['--modle', 'x'], /^Unknown option '--modle' \(Did you mean --model\?\)$/],
    [['--context-size', 'abc'], /--context-size/],
    [['--context-size', '0'], /at least 1/],
    [['--temperature', '9'], /--temperature/],
    [['--provider', 'foo'], /--provider/],
    [['--output-format', 'xml'], /Choose one of: text, json, stream-json/],
    [['--model'], /argument missing/],
    [['fix', 'the', 'bug'], /^Unexpected: fix, the, bug\. See ally --help\.$/],
    [['scheduler', 'instal'], /instal/],
    [['scheduler', 'run'], /task-id/],
    [['--configs'], /^--configs is now a part of --help$/],
    [['--permission-mode', 'auto', '--auto-confirm'], /contradict each other/],
  ])('%j is one line that says so', (args, message) => {
    const attempt = () => parse(...args);
    expect(attempt).toThrow(UserError);
    expect(attempt).toThrow(message);
    expect(attempt).not.toThrow(/\n/);
  });
});

it('lists every option in the help of its group, and hides what only Ally uses', () => {
  const help = printed('--help');
  for (const heading of ['Sessions:', 'Model:', 'Permissions:', 'Scripts:', 'Settings:', 'Profiles:', 'Logging:']) expect(help).toContain(heading);
  expect(help).toContain('--context-size <tokens>');
  expect(help).toContain('scheduler');
  expect(help).not.toContain('--scheduled-task');
  expect(printed('scheduler')).toContain('uninstall');
});

it('has one version', () => {
  expect(printed('--version').trim()).toBe(VERSION);
});
