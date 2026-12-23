import { RunCommand } from '@agent/commands/RunCommand.js';
import { page, type PageSource } from '../pages/page.js';
import { formatRelativeTime } from '../utils/timeUtils.js';
import { runCommand, unchanged, type SurfaceContext } from './context.js';

export const objectivesPage = ({ registry }: SurfaceContext): PageSource => page('objectives', async () => {
  const supervisor = registry.get('run_supervisor');
  if (!supervisor) throw new Error('Durable objectives are unavailable');
  return {
    kind: 'list',
    title: 'Resumable objectives',
    empty: 'No objectives were interrupted or blocked.',
    rows: (await supervisor.listResumableRuns()).map(objective => {
      const { runId, status, updatedAt, nextAction } = objective;
      return {
        id: runId, label: objective.objective, meta: `${status} · ${formatRelativeTime(updatedAt)}`, detail: runId,
        open: { verb: 'review', page: page('objective', () => ({
          kind: 'report',
          title: 'Resume this objective?',
          text: 'Ally waits for your next message before it continues.',
          body: { text: [objective.objective, nextAction && `Next step: ${nextAction}`].filter(Boolean).join('\n\n') },
          rows: [
            { id: 'cancel', label: 'Cancel', run: { label: 'cancel', run: async () => ({ to: 'back' }) } },
            { id: 'resume', label: 'Resume', run: { label: 'resume', run: async () => {
              unchanged(objective, (await supervisor.listResumableRuns()).find(item => item.runId === runId));
              return runCommand(new RunCommand(), registry, ['resume', runId], 'root');
            } } },
          ],
        })) },
      };
    }),
  };
});
