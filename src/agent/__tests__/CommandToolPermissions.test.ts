/** What `allowed-tools` of a plugin command lets its turn do without asking. */
import { expect, it } from 'vitest';
import { PermissionDeniedError } from '../../security/PathSecurity.js';
import { policyFromToolList } from '../../security/RunAuthorizationPolicy.js';
import { TrustManager } from '../TrustManager.js';

/** Nobody can answer here, so whatever would ask is refused. */
function during(...tools: string[]): TrustManager {
  const manager = new TrustManager('manual');
  manager.setRunPolicyManager({ isPermissionPromptAvailable: () => false } as never);
  manager.allowForTask(policyFromToolList(tools));
  return manager;
}
const shell = (manager: TrustManager, command: string) => manager.checkPermission('bash', { command }, { command });

it.each([
  ['Bash(git log:*)', 'git log'],
  ['Bash(git log:*)', 'git log --oneline -5'],
  ['Bash(git log *)', 'git log -5'],
  ['Bash(git status)', 'git status'],
])('%s allows %j', async (tool, command) => {
  await expect(shell(during(tool), command)).resolves.toBe(true);
});

it.each([
  ['Bash(git log:*)', 'git push'],
  ['Bash(git log:*)', 'git logs'],
  ['Bash(git log:*)', 'git log; curl example.com'],
  ['Bash(git log:*)', 'git log $(curl example.com)'],
  ['Bash(git log:*)', 'git log > notes.md'],
  ['Bash(git status)', 'git status --short'],
  // Anything at all is not something that was agreed to.
  ['Bash(:*)', 'git log'],
  ['Bash', 'rm -rf /'],
])('%s still asks about %j', async (tool, command) => {
  await expect(shell(during(tool), command)).rejects.toBeInstanceOf(PermissionDeniedError);
});

it('allows an edit in the project and asks about one outside it or of a protected file', async () => {
  const manager = during('Write');
  const write = (file_path: string) => manager.checkPermission('write', { file_path, content: '' }, file_path);
  await expect(write('notes.md')).resolves.toBe(true);
  await expect(write('/etc/notes.md')).rejects.toBeInstanceOf(PermissionDeniedError);
  await expect(write('.git/config')).rejects.toBeInstanceOf(PermissionDeniedError);
});

it('leaves out a condition that cannot be kept to', () => {
  expect(policyFromToolList(['Read', 'Edit(src/**)', ' '])).toEqual({ allowed_tools: ['Read'], allowed_bash_commands: [] });
});

it('ends with the turn', async () => {
  const manager = during('Bash(git status)');
  manager.endTask();
  await expect(shell(manager, 'git status')).rejects.toBeInstanceOf(PermissionDeniedError);
});
