import { MemoryCommand } from '@agent/commands/MemoryCommand.js';
import { page, type PageSource } from '../pages/page.js';
import { runCommand, type SurfaceContext } from './context.js';

export const memoryPage = ({ registry }: SurfaceContext): PageSource => page('project memory', async () => {
  const service = registry.get('memory_service');
  if (!service) throw new Error('Project memory is unavailable');
  return {
    kind: 'list',
    title: 'Project memory',
    empty: 'No memories yet. Ally saves them as it learns about this project.',
    rows: (await service.list()).map(({ name, type, description, body }) => ({
      id: name, label: name, meta: type, detail: description,
      open: { verb: 'read', page: page('memory', () => ({
        kind: 'report', title: name, meta: type, body: { markdown: [description, body].filter(Boolean).join('\n\n') },
        rows: [{ id: 'forget', label: 'Forget…', danger: true,
          run: { label: 'review', run: () => runCommand(new MemoryCommand(), registry, ['forget', name], 'root') } }],
      })) },
    })),
  };
});
