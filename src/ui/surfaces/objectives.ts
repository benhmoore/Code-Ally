import { runCommand as objectivesCommand } from '@agent/commands/RunCommand.js';
import { page, type PageSource } from '../pages/page.js';
import { formatRelativeTime } from '../utils/timeUtils.js';
import { runCommand, type SurfaceContext } from './context.js';

export const objectivesPage = ({ registry }: SurfaceContext): PageSource => page('objectives', async () => {
  const supervisor = registry.get('run_supervisor');
  if (!supervisor) throw new Error('Durable objectives are unavailable');
  return {
    kind: 'list',
    title: 'Resumable objectives',
    empty: 'No objectives were interrupted or blocked.',
    rows: (await supervisor.listResumableRuns()).map(({ runId, objective, status, updatedAt }) => ({
      id: runId, label: objective, meta: `${status} · ${formatRelativeTime(updatedAt)}`, detail: runId,
      run: { label: 'review', run: () => runCommand(registry, objectivesCommand, 'resume', { id: runId }, 'root') },
    })),
  };
});
