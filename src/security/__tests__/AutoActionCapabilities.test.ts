import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { classifyAutoAction } from '../AutoActionPolicy.js';
import { ToolCapability as C } from '../../tools/ToolCapability.js';

let directory: string;
let root: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'ally-capability-permission-'));
  root = path.join(directory, 'workspace');
  await mkdir(root);
  await writeFile(path.join(root, 'source.ts'), 'existing');
  await writeFile(path.join(directory, 'outside.txt'), 'outside');
  await symlink(directory, path.join(root, 'escape'));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

it.each([[], [C.AppStateWrite], [C.FsRead], [C.FsRead, C.AppStateWrite]].map(capabilities => ({ capabilities })))(
  'admits declared baseline capabilities $capabilities within canonical workspace',
  async ({ capabilities }) => {
    expect(
      (
        await classifyAutoAction({
          toolName: 'generic',
          args: {},
          workspaceRoot: root,
          toolMetadata: { capabilities, localPaths: ['source.ts'] },
        })
      ).kind
    ).toBe('allow');
  }
);

it.each([C.Network, C.RemoteEffect, C.ShellExec, C.ProcessControl, C.FsWrite])(
  'does not admit unbounded generic %s effects',
  async capability => {
    expect(
      (
        await classifyAutoAction({
          toolName: 'generic',
          args: {},
          workspaceRoot: root,
          toolMetadata: { capabilities: [capability], localPaths: [] },
        })
      ).kind
    ).toBe('ask');
  }
);

it.each([
  { capabilities: [C.ProcessControl], ownWork: true, kind: 'allow' },
  { capabilities: [C.ProcessControl], ownWork: false, kind: 'ask' },
  { capabilities: [C.ProcessControl, C.ShellExec], ownWork: true, kind: 'ask' },
])('decides process control by who owns the work: $capabilities own=$ownWork', async ({ capabilities, ownWork, kind }) => {
  const decision = await classifyAutoAction({
    toolName: 'kill-shell', args: { shell_id: 'shell-1', ownWork: true }, workspaceRoot: root,
    toolMetadata: { capabilities, localPaths: [], ownWork },
  });
  expect(decision.kind).toBe(kind);
});

const input = { running: true, owned: true, command: 'node', screen: '> ' };
it.each([
  ['starting a program', { action: 'start', command: 'node', working_dir: 'src' }, undefined, 'review'],
  ['starting nothing', { action: 'start' }, undefined, 'ask'],
  ['input to its own program', { action: 'send', text: '1' }, input, 'review'],
  ["input to another agent's program", { action: 'send', text: '1' }, { ...input, owned: false }, 'ask'],
  ['input to an exited program', { action: 'send', text: '1' }, { ...input, running: false }, 'allow'],
  ['input to an unknown terminal', { action: 'send', text: '1' }, undefined, 'allow'],
  ['an unknown action', { action: 'jump' }, input, 'ask'],
] as const)('judges %s', async (_, args, terminalInput, kind) => {
  const action = {
    toolName: 'terminal', args, workspaceRoot: root,
    toolMetadata: { capabilities: [C.ShellExec], localPaths: [], terminalInput },
  };
  const decision = await classifyAutoAction({ ...action, reviewShell: true });
  expect(decision.kind).toBe(kind);
  if (args.action === 'start' && kind === 'review') expect(decision.review).toEqual({ workingDirectory: path.join(root, 'src') });
  // Without a reviewer, whatever it would have judged goes to a person.
  expect((await classifyAutoAction(action)).kind).toBe(kind === 'review' ? 'ask' : kind);
});

it('does not trust the name of a web reader or a model-supplied marker', async () => {
  const decision = await classifyAutoAction({
    toolName: 'web-search',
    args: { query: 'TypeScript', webReader: 'web-search' },
    workspaceRoot: root,
    toolMetadata: { capabilities: [C.Network], localPaths: [] },
  });
  expect(decision.kind).toBe('ask');
});

it('does not infer safe metadata from a name or model arguments', async () => {
  for (const toolName of ['agent', 'ask-user-question', 'read-history', 'unknown']) {
    expect(
      (
        await classifyAutoAction({
          toolName,
          workspaceRoot: root,
          args: { toolMetadata: { capabilities: [], localPaths: [] } },
        })
      ).kind
    ).toBe('ask');
  }
});

it('retains builtin read and edit boundaries despite incorrect safe metadata', async () => {
  const toolMetadata = { capabilities: [], localPaths: [] };
  expect(
    (
      await classifyAutoAction({
        toolName: 'read',
        args: { file_path: '../outside.txt' },
        workspaceRoot: root,
        toolMetadata,
      })
    ).kind
  ).toBe('ask');
  expect(
    (
      await classifyAutoAction({
        toolName: 'write',
        args: { file_path: 'new.ts', content: 'new' },
        workspaceRoot: root,
        toolMetadata,
      })
    ).kind
  ).toBe('review');
  expect(
    (
      await classifyAutoAction({
        toolName: 'apply-patch',
        args: { file_path: 'source.ts', patch: '@@ -1,1 +1,1 @@\n-existing\n+new\n' },
        workspaceRoot: root,
        toolMetadata,
      })
    ).kind
  ).toBe('review');
});

it.each(['../outside.txt', 'escape/outside.txt'])(
  'asks for declared generic read target %s outside canonical root',
  async localPath => {
    expect(
      (
        await classifyAutoAction({
          toolName: 'generic',
          args: {},
          workspaceRoot: root,
          toolMetadata: { capabilities: [C.FsRead], localPaths: [localPath] },
        })
      ).kind
    ).toBe('ask');
  }
);
