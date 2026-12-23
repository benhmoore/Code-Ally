import { DebugCommand } from '@agent/commands/DebugCommand.js';
import { logger, LogLevel } from '@services/Logger.js';
import { page, type PageSource, type Row } from '../pages/page.js';
import { runCommand, type SurfaceContext } from './context.js';

export const diagnosticsPage = ({ registry }: Pick<SurfaceContext, 'registry'>): PageSource => page('diagnostics', () => {
  const logging = logger.getLevel() === LogLevel.DEBUG;
  const run = (action: string, to?: 'back') => runCommand(new DebugCommand(), registry, [action], to);
  const saved = (id: string, label: string): Row => ({
    id, label: `${label}…`, run: { label: 'review', run: () => run(id, 'back') },
  });
  return {
    kind: 'list',
    title: 'Diagnostics',
    meta: `log level ${LogLevel[logger.getLevel()]?.toLowerCase()}`,
    rows: [
      { id: 'calls', label: 'Recent tool calls', run: { label: 'show', run: () => run('calls') } },
      { id: 'errors', label: 'Failed tool calls', run: { label: 'show', run: () => run('errors') } },
      { id: 'logging', label: logging ? 'Stop debug logging' : 'Start debug logging',
        run: { label: logging ? 'stop' : 'start', run: () => run(logging ? 'disable' : 'enable') } },
      saved('dump', 'Save recent activity'),
      saved('request', 'Save the last model request'),
      saved('agent', 'Save agent prompts and responses'),
    ],
  };
});
