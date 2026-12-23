import type { RewindTarget, UndoCoordinator } from '@services/UndoCoordinator.js';
import { page, type Next, type PageSource } from '../pages/page.js';
import { displayPath } from '@utils/pathUtils.js';
import { plural, joined } from '@utils/format.js';
import { formatMessageTime } from '@utils/time.js';
import type { SurfaceContext } from './context.js';
import { undoCoordinator } from './undo.js';

export function rewindPage(context: SurfaceContext): PageSource {
  const undo = undoCoordinator(context);
  return page('messages', async () => {
    requireIdle(context, undo);
    const targets = undo.rewindTargets();
    // The files are a help in choosing. Rewinding the conversation does not need them.
    const changed = await undo.changedFilesSince(targets.map(({ message }) => message.timestamp)).catch(() => undefined);
    return {
      kind: 'list',
      title: 'Rewind conversation',
      empty: 'No messages to rewind to.',
      selected: targets.at(-1)?.id,
      rows: targets.map((target, index) => ({
        id: target.id,
        label: joined(formatMessageTime(target.message.timestamp), target.message.content || 'Empty message'),
        detail: filesSince(changed?.[index]),
        open: { verb: 'review', page: targetPage(context, undo, target) },
      })),
    };
  });
}

function requireIdle({ agent }: SurfaceContext, undo: UndoCoordinator): void {
  const { isThinking, activeToolCalls } = agent.getSession().getSnapshot();
  const blocked = undo.rewindBlocker(isThinking, activeToolCalls);
  if (blocked) throw new Error(blocked);
}

function filesSince(paths?: readonly string[]): string {
  if (!paths) return 'File changes unavailable';
  if (!paths.length) return 'No file changes since';
  return paths.length === 1 ? `Changed since: ${displayPath(paths[0]!)}` : `${plural(paths.length, 'file')} changed since`;
}

const targetPage = (context: SurfaceContext, undo: UndoCoordinator, { id, message }: RewindTarget): PageSource =>
  page('file changes', async () => {
    // Without the files the conversation can still be rewound.
    const preview = await undo.previewRewind(message.timestamp).catch(() => undefined);
    const { files, stuck } = preview ?? { files: [], stuck: [] };
    const deleted = files.filter(({ outcome }) => outcome === 'deleted');
    // Something else changed them too, or the record of the change is gone.
    const kept = stuck.length ? `Can no longer be undone, so left as is: ${stuck.map(path => displayPath(path)).join(', ')}.` : '';
    const rewind = (restoreFiles: boolean) => async (): Promise<Next> => {
      await performRewind(context, undo, id, restoreFiles);
      return { to: 'close' };
    };
    return {
      kind: 'report',
      title: `Rewind to "${message.content}"?`,
      // Named first: a short terminal cuts the end of a long text.
      text: `${files.length && kept ? `${kept} ` : ''}A saved session keeps the current conversation as a branch you can resume. Shell commands and other effects outside tracked files stay.`,
      heading: files.length ? 'What undoing the files changes' : undefined,
      body: files.length ? { diffs: files }
        : { text: !preview ? 'The file changes could not be read, so files stay as they are.' : kept || 'No tracked file changes to restore.' },
      rows: [
        // Files stay as they are unless they are asked for.
        { id: 'conversation', label: files.length ? 'Rewind and keep the files' : 'Rewind',
          detail: files.length ? 'The files stay as they are.' : undefined,
          run: { label: 'rewind', run: rewind(false) } },
        ...(files.length ? [{ id: 'files', danger: true,
          label: `Rewind and undo ${plural(files.length, 'file')}${deleted.length ? ` (${deleted.length} deleted)` : ''}`,
          detail: deleted.length ? `Deletes ${deleted.map(({ path }) => displayPath(path)).join(', ')}.` : 'The files change as shown above.',
          run: { label: 'rewind', run: rewind(true) } }] : []),
        { id: 'cancel', label: 'Cancel', run: { label: 'cancel', run: async () => ({ to: 'back' }) } },
      ],
    };
  });

async function performRewind(context: SurfaceContext, undo: UndoCoordinator, id: string, restoreFiles: boolean): Promise<void> {
  const { actions, insert } = context;
  // A finished background command can have woken Ally since the page was opened.
  requireIdle(context, undo);
  const { targetIndex, targetTimestamp, targetMessageContent, undoneFiles, failedRestorations } =
    await undo.performRewind(id, restoreFiles);
  actions.clearRewindNotices();
  undo.clearTodos();
  actions.resetTranscriptView();
  const contextUsage = undo.refreshContextUsage();
  if (contextUsage !== undefined) actions.setContextUsage(contextUsage);
  // After the reset has been drawn, at the place in the conversation that was rewound to.
  setImmediate(() => actions.addRewindNotice({
    id: `rewind_${Date.now()}`,
    timestamp: targetTimestamp ? targetTimestamp + 1 : Date.now(),
    targetMessageIndex: targetIndex,
    undoneFiles,
    failedRestorations,
  }));
  insert(targetMessageContent);
}
