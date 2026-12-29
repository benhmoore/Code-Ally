import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ActivityStream } from '../../services/ActivityStream.js';
import { ServiceRegistry } from '../../services/ServiceRegistry.js';
import { TerminalSessions } from '../../services/TerminalSessions.js';
import { ToolCapability } from '../ToolCapability.js';
import { TerminalTool } from '../TerminalTool.js';

const tool = new TerminalTool(new ActivityStream());
const run = (args: Record<string, unknown>) => tool.execute(args, 'call');

describe('terminal permissions and arguments', () => {
  it('confirms what runs or types, and nothing else', () => {
    for (const action of ['start', 'send']) expect(tool.requiresConfirmation({ action }), action).toBe(true);
    for (const action of ['screen', 'resize', 'stop']) expect(tool.requiresConfirmation({ action }), action).toBe(false);
    expect(tool.capabilitiesFor({ action: 'something-else' })).toContain(ToolCapability.ShellExec);
  });

  it('presents typed input as the command to judge', () => {
    expect(tool.getShellCommand({ action: 'start', command: 'vim' })).toBe('vim');
    expect(tool.getShellCommand({ action: 'send', text: 'rm -rf x', keys: ['Enter'] })).toBe('rm -rf x');
    expect(tool.getShellCommand({ action: 'send', keys: ['Down', 'Enter'] })).toBe('Down Enter');
    expect(tool.getShellCommand({ action: 'screen' })).toBeNull();
  });

  it.each([
    [{ action: 'start' }, 'needs command'],
    [{ action: 'send', terminal_id: 'x' }, 'text or keys'],
    [{ action: 'screen' }, 'needs terminal_id'],
    [{ action: 'screen', terminal_id: 'x', text: 'y' }, 'only for send'],
    [{ action: 'start', command: 'ls', columns: 1 }, 'columns must be'],
    [{ action: 'start', command: 'ls', timeout: 0 }, 'timeout must be'],
    [{ action: 'jump' }, 'action must be'],
  ])('rejects %j', (args, message) => {
    expect(tool.validateArgs(args)?.error).toContain(message);
  });
});

describe.skipIf(process.platform === 'win32')('terminal programs', () => {
  const registry = ServiceRegistry.getInstance();
  let terminals: TerminalSessions;
  beforeAll(() => {
    terminals = new TerminalSessions();
    registry.registerInstance('terminal_sessions', terminals);
  });
  afterAll(async () => {
    await terminals.cleanup();
    registry['_services'].delete('terminal_sessions');
  });

  const node = (script: string) => `node -e '${script}'`;

  it('shows a redrawn screen as a person would see it and reports the exit', async () => {
    const result = await run({
      action: 'start', columns: 40, rows: 5,
      command: String.raw`printf 'loading 10%%\rloading 99%%\r\033[2Kready\n\033[31mred\033[0m\033[?25l'; test -t 0 && exit 3`,
      wait_for: 'red',
    });
    expect(result.success, result.error).toBe(true);
    expect(result.content).toContain('Screen (40x5, cursor hidden):\nready\nred');
    expect(result.content).not.toContain('loading');
    const last = await run({ action: 'screen', terminal_id: result.terminal_id });
    expect(last.status).toBe('exited with code 3');
  });

  it('tells a permission reviewer what input would reach', async () => {
    const started = await tool.execute(
      { action: 'start', command: 'echo token=abc123def; cat', wait_for: 'token' }, 'call', undefined, false, false, { agentId: 'agent-1' });
    const send = { action: 'send', terminal_id: started.terminal_id, text: 'x' };
    expect(tool.inputTarget(send, 'agent-1')).toMatchObject({
      running: true, owned: true, command: expect.stringContaining('cat'), screen: expect.stringContaining('[REDACTED]'),
    });
    expect(tool.inputTarget(send, 'agent-2')?.owned).toBe(false);
    expect(tool.inputTarget({ ...send, terminal_id: 'unknown' }, 'agent-1')).toBeUndefined();
    await run({ action: 'stop', terminal_id: started.terminal_id });
    expect(tool.inputTarget(send, 'agent-1')?.running).not.toBe(true);
  });

  it('types, presses keys, resizes and stops', async () => {
    const script = [
      'process.stdin.setRawMode(true);',
      'process.stdout.write("prompt> ");',
      'process.stdout.on("resize", () => process.stdout.write("size " + process.stdout.columns));',
      'process.stdin.on("data", data => process.stdout.write(JSON.stringify(String(data))));',
    ].join('');
    const started = await run({ action: 'start', command: node(script), wait_for: 'prompt>', timeout: 20 });
    expect(started.status).toBe('running');
    const terminal_id = started.terminal_id;
    expect(terminals.getStatusReminders()[0]?.text).toContain(terminal_id);

    const typed = await run({ action: 'send', terminal_id, text: 'hello', keys: ['Up', 'Ctrl+C'], wait_for: 'u0003' });
    expect(typed.content).toContain('"hello\\u001b[A\\u0003"');
    const unknown = await run({ action: 'send', terminal_id, text: 'not sent', keys: ['Bogus'] });
    expect(unknown.error).toContain('Unknown key "Bogus"');
    const resized = await run({ action: 'resize', terminal_id, columns: 60, wait_for: 'size 60' });
    expect(resized.content).toContain('Screen (60x30');
    expect(resized.content).not.toContain('not sent');

    expect((await run({ action: 'stop', terminal_id })).success).toBe(true);
    expect((await run({ action: 'screen', terminal_id })).status).toMatch(/^exited/);
    expect((await run({ action: 'send', terminal_id, text: 'x' })).error).toContain('has exited');
    expect(terminals.getStatusReminders()).toEqual([]);
  });

  it('records screens that were drawn over, and says when expected text never came', async () => {
    const result = await run({
      action: 'start', record: true, wait_for: 'never', timeout: 1,
      command: `for n in one two three; do printf "\\r$n    "; sleep 0.1; done; sleep 30`,
    });
    expect(result.status).toBe('running; the expected text did not appear in time');
    for (const text of ['one', 'two', 'three']) expect(result.content).toMatch(new RegExp(`\\[\\d+ ms\\]\\n${text}`));
    await run({ action: 'stop', terminal_id: result.terminal_id });
  });

  it('returns lines that scrolled away on request', async () => {
    const result = await run({ action: 'start', rows: 5, command: 'seq 1 50', wait_for: '50', history_lines: 3 });
    expect(result.content).toMatch(/last 3 of \d+ lines\):\n\d+\n\d+\n\d+\n/);
  });

  it('does not start a disallowed command', async () => {
    expect((await run({ action: 'start', command: 'rm -rf /' })).error).toContain('disallowed');
  });
});
