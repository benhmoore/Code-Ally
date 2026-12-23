/** The program as a shell starts it: what it prints, where, and the exit code. */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../../..');
let home: string;
let server: Server;
let endpoint: string;
/** What the model was sent, by request. */
const asked: string[] = [];
/** Ends the run that is waiting for an answer. */
let interrupt: (() => void) | undefined;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'ally-cli-'));
  server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (request.method === 'GET') {
      response.end(JSON.stringify({ data: [{ id: 'fixture' }] }));
      return;
    }
    const { messages, stream } = JSON.parse(body) as { messages: { role: string; content: unknown }[]; stream?: boolean };
    asked.push(JSON.stringify(messages.filter(({ role }) => role === 'user')));
    if (asked.at(-1)?.includes('never answered')) {
      interrupt?.();
      return;
    }
    // A run without a person goes on until the model reports that it is done, and what it says then is the answer.
    const report = asked.at(-1)?.includes('with a list') && !body.includes('"role":"tool"')
      ? { name: 'todo-write', arguments: '{"todos":[{"content":"Write it","status":"completed"}]}' }
      : asked.at(-1)?.includes('cannot be done')
      ? { name: 'block-objective', arguments: '{"reason":"No access"}' }
      : { name: 'complete-objective', arguments: '{"summary":"Fixture answer"}' };
    const answer = { tool_calls: [{ index: 0, id: report.name, type: 'function', function: report }] };
    if (stream) {
      response.setHeader('content-type', 'text/event-stream');
      response.end(`data: ${JSON.stringify({ choices: [{ delta: answer, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    } else {
      response.end(JSON.stringify({ choices: [{ message: answer, finish_reason: 'stop' }] }));
    }
  });
  await new Promise<void>(done => { server.listen(0, '127.0.0.1', done); });
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise(done => { server.close(done); });
  await rm(home, { recursive: true, force: true });
});

const ally = (...args: string[]) => allyIn(join(home, 'data'), ...args);
const allyIn = (data: string, ...args: string[]) => allyAt(root, data, ...args);
function allyAt(cwd: string, data: string, ...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), join(root, 'src/cli.ts'), ...args], {
      cwd, env: { ...process.env, TSX_TSCONFIG_PATH: join(root, 'tsconfig.json'), HOME: home, ALLY_DATA_DIR: data, NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    interrupt = () => { child.kill('SIGINT'); };
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => { done({ code, stdout, stderr }); });
  });
}
const provider = () => ['--provider', 'openai-compat', '--endpoint', endpoint, '--model', 'fixture'];

describe('ally', { timeout: 60_000 }, () => {
  it('says its version', async () => {
    const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version: string };
    expect(await ally('--version')).toEqual({ code: 0, stdout: `${version}\n`, stderr: '' });
  });

  it.each([
    [['--modle', 'x'], "Unknown option '--modle' (Did you mean --model?)"],
    [['--profile', 'work'], "Unknown option '--profile' (Did you mean --provider?)"],
    [[], 'Ally needs a terminal. Use --once for scripts.'],
    [['--config-reset'], 'Nobody can be asked here. Add --yes to reset all settings.'],
    [['--once', 'hi'], 'No model is set. Run ally --init in a terminal first, or name one with --model.'],
    [['--resume', 'nosuch', '--once', 'hi'], 'No session "nosuch". Use --session nosuch to start it.'],
  ])('%j is refused in one line', async (args, message) => {
    expect(await ally(...args)).toEqual({ code: 2, stdout: '', stderr: `${message}\n` });
  });

  it('says in one line that it failed, and keeps the details in a file, both without keys', async () => {
    const data = join(home, 'token=hunter2hunter2');
    await mkdir(data);
    await writeFile(join(data, 'projects'), 'not a folder');
    const { code, stdout, stderr } = await allyIn(data, '--session-list');
    expect({ code, stdout }).toEqual({ code: 1, stdout: '' });
    expect(stderr).toMatch(/^Ally stopped: ENOTDIR: [^\n]*token=\[REDACTED\][^\n]*\. Details: [^\n]*error-[^\n]*\.txt\n$/);
    const [file = ''] = await readdir(join(data, 'exports'));
    const details = await readFile(join(data, 'exports', file), 'utf8');
    expect(details).toContain('SessionManager');
    expect(details).not.toContain('hunter2');
  });

  it('answers a message without saving a session', async () => {
    const { code, stdout } = await ally(...provider(), '--once', 'the only message', '--no-session');
    expect({ code, stdout }).toEqual({ code: 0, stdout: 'Fixture answer\n' });
    expect(asked.at(-1)).toContain('the only message');
    expect((await ally('--session-list')).stdout).toBe('No sessions in this project\n');
  });

  it('goes on with a session by its id', async () => {
    await ally(...provider(), '--once', 'the first message', '--session-id', 'mine');
    expect((await ally('--session-list')).stdout).toContain('mine');
    expect(await ally(...provider(), '--once', 'the second message', '--resume', 'mine')).toMatchObject({ code: 0 });
    expect(asked.at(-1)).toContain('the first message');
    expect(asked.at(-1)).toContain('the second message');
  });

  it('keeps the to-dos and directories of a session it goes on with, and names a directory that is gone', async () => {
    const data = join(home, 'kept');
    await allyIn(data, ...provider(), '--once', 'the first message', '--session-id', 'kept');
    const [file = ''] = (await readdir(data, { recursive: true })).filter(name => name.endsWith('kept.json'));
    const saved = async () => JSON.parse(await readFile(join(data, file), 'utf8')) as Record<string, unknown>;
    const added = await realpath(await mkdtemp(join(home, 'added-')));
    const gone = join(home, 'gone');
    const todos = [{ id: 'one', task: 'Write it', status: 'completed', created_at: '2026-01-01T00:00:00.000Z' }];
    await writeFile(join(data, file), JSON.stringify({ ...await saved(), todos, additional_directories: [added, gone] }));
    expect(await allyIn(data, ...provider(), '--once', 'the second message', '--resume', 'kept')).toEqual({
      code: 0, stdout: 'Fixture answer\n\n[Session: kept]\n',
      stderr: `There is no directory ${gone}. This conversation no longer has access to it.\n`,
    });
    expect(await saved()).toMatchObject({ todos: [{ task: 'Write it' }], additional_directories: [added] });
  });

  it('exits with a code of its own when the work is blocked', async () => {
    expect(await ally(...provider(), '--once', 'this cannot be done', '--no-session')).toEqual({ code: 2, stdout: 'No access\n', stderr: '' });
  });

  it('goes on with a session that kept a list in an empty folder', async () => {
    const empty = await mkdtemp(join(home, 'empty-'));
    const data = join(home, 'listed');
    const run = (...args: string[]) => allyAt(empty, data, ...provider(), ...args);
    expect(await run('--once', 'work with a list', '--session-id', 'listed')).toMatchObject({ code: 0 });
    const [file = ''] = (await readdir(data, { recursive: true })).filter(name => name.endsWith('listed.json'));
    expect(JSON.parse(await readFile(join(data, file), 'utf8'))).toMatchObject({ todos: [{ task: 'Write it' }] });
    expect(await run('--once', 'the second message', '--resume', 'listed')).toMatchObject({ code: 0 });
    expect(asked.at(-1)).toContain('work with a list');
  });

  it('exits as interrupted when a signal ends the run, and says so in the result', async () => {
    const { code, stdout } = await ally(...provider(), '--once', 'never answered', '--no-session', '--output-format', 'json');
    expect(code).toBe(130);
    expect(JSON.parse(stdout)).toMatchObject({ is_error: true, outcome: { kind: 'cancelled' } });
  });
});

it('says that the key of the old server was deleted', async () => {
  const data = join(home, 'keys');
  await allyIn(data, '--config-set', 'api_key=UX-FAKE-CANARY');
  const moved = await allyIn(data, '--config-set', 'endpoint=http://other.test:1');
  expect(moved).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Saved endpoint: .*\nDeleted api_key, which was for the old endpoint\n$/) });
  expect((await allyIn(data, '--config-set', 'endpoint=http://again.test:1')).stdout).not.toContain('Deleted');
}, 30_000);
