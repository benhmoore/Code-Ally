import { debugCommand } from '@agent/commands/DebugCommand.js';
import { isAgentDelegationTool } from '@config/constants.js';
import { logger, LogLevel } from '@services/Logger.js';
import { page, type PageSource, type Row } from '../pages/page.js';
import { runCommand, type SurfaceContext } from './context.js';

export const diagnosticsPage = ({ registry }: Pick<SurfaceContext, 'registry'>): PageSource => page('diagnostics', () => {
  const logging = logger.getLevel() === LogLevel.DEBUG;
  const run = (action: string, to?: 'back') => runCommand(registry, debugCommand, action, {}, to);
  const calls = registry.get('tool_call_history')?.getAll() ?? [];
  const agent = registry.get('agent');
  const show = (id: string, label: string, found: boolean): Row => ({
    id, label, unavailable: found ? undefined : 'none yet', run: { label: 'show', run: () => run(id) },
  });
  const saved = (id: string, label: string, found = true): Row => ({
    id, label: `${label}…`, unavailable: found ? undefined : 'none yet', run: { label: 'review', run: () => run(id, 'back') },
  });
  return {
    kind: 'list',
    title: 'Diagnostics',
    meta: `log level ${LogLevel[logger.getLevel()]?.toLowerCase()}`,
    rows: [
      show('calls', 'Recent tool calls', calls.length > 0),
      show('errors', 'Failed tool calls', calls.some(({ status }) => status === 'error')),
      { id: 'logging', label: logging ? 'Stop debug logging' : 'Start debug logging',
        run: { label: logging ? 'stop' : 'start', run: () => run(logging ? 'disable' : 'enable') } },
      saved('dump', 'Save recent activity'),
      saved('request', 'Save the last model request', !!agent?.getLastRequestPreview()),
      saved('agent', 'Save agent prompts and responses', calls.some(({ toolName }) => isAgentDelegationTool(toolName))),
    ],
  };
});
