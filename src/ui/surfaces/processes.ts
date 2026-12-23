import { processesCommand } from '@agent/commands/ProcessesCommand.js';
import { ActivityEventType } from '@shared/index.js';
import type { PageSource } from '../pages/page.js';
import { formatDuration } from '../utils/timeUtils.js';
import { onActivity, runCommand, type SurfaceContext } from './context.js';

export const processesPage = ({ registry }: SurfaceContext): PageSource => ({
  subject: 'background commands',
  subscribe: onActivity(registry, ActivityEventType.BACKGROUND_PROCESS_EXIT, ActivityEventType.TOOL_CALL_END),
  load: () => {
    const manager = registry.get('bash_process_manager');
    if (!manager) throw new Error('Background commands are unavailable');
    return {
      kind: 'list',
      title: 'Background commands',
      empty: 'No background commands are running.',
      rows: manager.listProcesses().filter(process => process.status !== 'exited').map(({ id, command, startTime, status }) => ({
        id, label: command, meta: `running ${formatDuration(Date.now() - startTime)}`, detail: id,
        unavailable: status === 'stopping' ? 'stopping' : undefined,
        run: { label: 'stop', run: () => runCommand(registry, processesCommand, 'stop', { id }, 'root') },
      })),
    };
  },
});
