/** Durable objectives, which outlive the session that began them. */
import { formatDateTime } from '@utils/time.js';
import { ask, failure, open, report } from './CommandResult.js';
import { action, service, type CommandContext, type CommandSpec } from './spec.js';

const supervisorOf = (context: CommandContext) => service(context, 'run_supervisor', 'The list of objectives');

export const runCommand: CommandSpec = {
  name: 'run',
  description: 'See and resume interrupted objectives',
  category: 'Tasks',
  scope: 'primary-conversation',
  actions: [
    action({ run: () => open({ kind: 'objectives' }) }),
    action({
      name: 'list',
      description: 'List the interrupted and blocked objectives',
      async run(_, context) {
        const runs = await supervisorOf(context).listResumableRuns();
        if (!runs.length) return report('No objectives were interrupted or blocked.');
        return report(runs.map(({ runId, objective, status, updatedAt }) =>
          `- \`${runId}\` ${objective.slice(0, 160)} (${status}, ${formatDateTime(updatedAt)})`).join('\n'));
      },
    }),
    action({
      name: 'resume',
      description: 'Resume an objective',
      args: [{ name: 'id', complete: 'objective' }],
      async run({ id }, context) {
        const supervisor = supervisorOf(context);
        const objective = (await supervisor.listResumableRuns()).find(({ runId }) => runId === id);
        if (!objective) return failure(`No objective "${id}" can be resumed. Use /run to see them.`);
        return ask({
          question: 'Resume this objective?',
          effect: 'Ally waits for your next message before it continues.',
          verb: 'Resume',
          details: { text: [objective.objective, objective.nextAction && `Next step: ${objective.nextAction}`].filter(Boolean).join('\n\n') },
        }, async () => {
          await supervisor.resumeRun(id);
          return report(`Resumed "${objective.objective}". Send a message to continue.`);
        });
      },
    }),
  ],
};
