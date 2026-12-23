import { MemoryCommand } from '@agent/commands/MemoryCommand.js';
import { confirm } from '../pages/confirmation.js';
import { page, type PageSource } from '../pages/page.js';
import { runCommand, unchanged, type SurfaceContext } from './context.js';

export const memoryPage = ({ registry }: SurfaceContext): PageSource => page('project memory', async () => {
  const service = registry.get('memory_service');
  if (!service) throw new Error('Project memory is unavailable');
  return {
    kind: 'list',
    title: 'Project memory',
    empty: 'No memories yet. Ally saves them as it learns about this project.',
    rows: (await service.list()).map(record => {
      const { name, type, description, body } = record;
      return {
        id: name, label: name, meta: type, detail: description,
        open: { verb: 'read', page: page('memory', () => ({
          kind: 'report', title: name, meta: type, body: { markdown: [description, body].filter(Boolean).join('\n\n') },
          rows: [{ id: 'forget', label: 'Forget', danger: true, open: { verb: 'review', page: confirm({
            question: `Forget "${name}"?`,
            effect: 'Ally will no longer know this in new conversations.',
            verb: 'Forget',
            run: async () => {
              unchanged(record, (await service.recall({ name }))[0]);
              return runCommand(new MemoryCommand(), registry, ['forget', name], 'root');
            },
          }) } }],
        })) },
      };
    }),
  };
});
