import { Command } from './Command.js';
import type { Message } from '@shared/index.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { failure, open, report, type CommandResult } from './CommandResult.js';
import { CommandRegistry } from './CommandRegistry.js';
import type { CommandMetadata, Interaction } from './types.js';

export class RunCommand extends Command {
  static readonly metadata: CommandMetadata = {
    name: '/run',
    description: 'Inspect or explicitly resume durable objectives',
    helpCategory: 'Tasks',
    subcommands: [
      { name: 'list', description: 'List interrupted or blocked durable objectives' },
      { name: 'resume', destructive: true, args: '<run-id>', description: 'Resume an interrupted or blocked objective' },
    ],
  };
  static { CommandRegistry.register(RunCommand.metadata); }
  readonly name = RunCommand.metadata.name;
  readonly description = RunCommand.metadata.description;

  async execute(
    args: string[],
    _messages: Message[],
    registry: ServiceRegistry,
    context?: Interaction,
  ): Promise<CommandResult> {
    if (!args.length && context?.interactive) {
      return open({ kind: 'objectives' });
    }
    const supervisor = registry.get('run_supervisor');
    if (!supervisor) return failure('Durable run supervisor is unavailable');
    const action = args[0]?.toLowerCase() ?? 'list';
    if (action === 'list') {
      const runs = await supervisor.listResumableRuns();
      if (!runs.length) return report('No resumable durable objectives.');
      return report(runs.map((run) =>
        `\`${run.runId}\` — ${run.objective.slice(0, 160)} [${run.status}] (${new Date(run.updatedAt).toLocaleString()})`
      ).join('\n'));
    }
    if (action === 'resume' && args.length === 2 && args[1]) {
      const id = args[1];
      const objective = (await supervisor.listResumableRuns()).find(run => run.runId === id);
      if (!objective) return failure(`No resumable objective ${id}`);
      return this.askFirst(context, {
        question: 'Resume this objective?',
        effect: 'Ally waits for your next message before it continues.',
        verb: 'Resume',
        details: { text: [objective.objective, objective.nextAction && `Next step: ${objective.nextAction}`].filter(Boolean).join('\n\n') },
      }, async () => {
        const run = await supervisor.resumeRun(id);
        return report(
          `Resumed durable objective \`${run.runId}\`. Send a message to continue. Ally will wait until you do.`
        );
      });
    }
    return failure('Usage: /run list | /run resume <run-id>');
  }
}
