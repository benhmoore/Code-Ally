/** Shell commands that go on in the background. */
import { processTitle } from '@services/BashProcessManager.js';
import { plural, joined } from '@utils/format.js';
import { formatDuration } from '@utils/time.js';
import { ask, failure, notice, open, report } from './CommandResult.js';
import { action, service, type CommandContext, type CommandSpec } from './spec.js';

const processesOf = (context: CommandContext) => service(context, 'bash_process_manager', 'The list of background commands');

export const processesCommand: CommandSpec = {
  name: 'processes',
  description: 'See and stop background commands',
  category: 'Tasks',
  scope: 'primary-conversation',
  actions: [
    action({ run: () => open({ kind: 'processes' }) }),
    action({
      name: 'list',
      description: 'List the background commands',
      run(_, context) {
        const running = processesOf(context).listProcesses().filter(({ status }) => status === 'running');
        if (!running.length) return report('No background commands are running.');
        return report([
          `**${plural(running.length, 'background command')}**`, '',
          ...running.map(({ id, command, description, pid, startTime }) =>
            joined(`- ${description ? `${processTitle({ description, command })}\n  ` : ''}\`${processTitle({ command })}\`\n  ${id}`, `PID ${pid}`, `running ${formatDuration(Date.now() - startTime)}`)),
        ].join('\n'));
      },
    }),
    action({
      name: 'stop',
      description: 'Stop a background command',
      args: [{ name: 'id', complete: 'process' }],
      run({ id }, context) {
        const processes = processesOf(context);
        const found = processes.getProcess(id);
        if (!found) return failure(`No background command "${id}". Use /processes to see them.`);
        if (found.status === 'exited') return failure(`It has ended already (${found.exitSignal ?? `exit code ${found.exitCode ?? 'unknown'}`})`);
        if (found.status === 'stopping') return failure('It is stopping already');
        return ask({
          question: 'Stop this command?',
          effect: 'It is asked to end, and what it has not saved is lost.',
          verb: 'Stop',
          danger: true,
          details: { text: found.command },
        }, async () => processes.killProcess(id, 'SIGTERM') ? notice('Asked the command to stop') : failure('The command could not be stopped'));
      },
    }),
  ],
};
