import { TaskCommand } from '@agent/commands/TaskCommand.js';
import { ActivityEventType } from '@shared/index.js';
import { confirm } from '../pages/confirmation.js';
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
        open: { verb: 'stop', page: confirm({
          question: 'Stop this command?',
          effect: 'It is asked to end, and what it has not saved is lost.',
          verb: 'Stop',
          details: { text: command },
          run: () => runCommand(new TaskCommand(), registry, ['kill', id], 'root'),
        }) },
      })),
    };
  },
});
