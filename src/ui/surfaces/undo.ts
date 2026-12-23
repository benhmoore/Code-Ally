import type { UndoFileEntry } from '@services/PatchManager.js';
import { UndoCoordinator } from '@services/UndoCoordinator.js';
import { confirmationPage } from '../pages/confirmation.js';
import { page, type PageSource } from '../pages/page.js';
import { displayPath } from '@utils/pathUtils.js';
import { formatDisplayName, joined } from '@utils/format.js';
import { formatDiffStats } from '../utils/formatters.js';
import { formatRelativeTime } from '@utils/time.js';
import type { SurfaceContext } from './context.js';

export const undoCoordinator = ({ registry, agent }: Pick<SurfaceContext, 'registry' | 'agent'>): UndoCoordinator => new UndoCoordinator({
  getPatchManager: () => registry.get('patch_manager'),
  getAgent: () => agent,
  getTodoManager: () => registry.get('todo_manager'),
  getTokenManager: () => registry.get('token_manager'),
});

export function undoPage(context: SurfaceContext): PageSource {
  const undo = undoCoordinator(context);
  return page('file changes', async () => ({
    kind: 'list',
    title: 'Undo a file change',
    empty: 'No file changes to undo.',
    rows: (await undo.recentChanges()).map(entry => ({
      id: String(entry.patch_number),
      label: displayPath(entry.file_path),
      meta: joined(`${formatDisplayName(entry.operation_type)} ${formatDiffStats(entry.stats)}`, formatRelativeTime(entry.timestamp)),
      open: { verb: 'review', page: changePage(undo, entry) },
    })),
  }));
}

const changePage = (undo: UndoCoordinator, { patch_number, file_path }: UndoFileEntry): PageSource =>
  page('change', async () => {
    const { current_content, predicted_content } = await undo.previewPatch(patch_number);
    const path = displayPath(file_path);
    return confirmationPage({
      question: `Undo the change to ${path}?`,
      effect: predicted_content === '' && current_content !== '' ? 'The file will be deleted.'
        : predicted_content !== '' && current_content === '' ? 'The file will be created again.'
        : 'The file changes as shown.',
      verb: 'Undo',
      details: { diffs: [{ path: file_path, before: current_content, after: predicted_content }] },
      run: async () => {
        await undo.undoPatch(patch_number);
        return { to: 'root', notice: `Undid the change to ${path}` };
      },
    });
  });
