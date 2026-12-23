import { SessionRestoreCoordinator } from '@services/SessionRestoreCoordinator.js';
import { page, type PageSource } from '../pages/page.js';
import { plural } from '@utils/format.js';
import { formatRelativeTime } from '@utils/time.js';
import type { SurfaceContext } from './context.js';

export const sessionsPage = ({ registry, resume }: SurfaceContext): PageSource => page('saved sessions', async () => {
  const manager = registry.get('session_manager');
  const listed = await new SessionRestoreCoordinator({
    getSessionManager: () => manager,
    getPatchManager: () => registry.get('patch_manager'),
  }).listSessions();
  if (listed.status !== 'ok') throw new Error(listed.status === 'error' ? listed.message : 'Session storage is unavailable');
  const open = manager?.getCurrentSession();
  return {
    kind: 'list',
    title: 'Resume session',
    empty: 'No saved sessions in this project. A conversation is saved as soon as you send a message.',
    rows: listed.sessions.map(session => ({
      id: session.session_id,
      label: session.display_name || 'Untitled session',
      meta: session.unreadable ? undefined : [formatRelativeTime(session.last_modified_timestamp), plural(session.message_count, 'message')],
      detail: session.lastUserMessage || 'No message preview',
      current: session.session_id === open,
      unavailable: session.unreadable && 'cannot be read',
      run: {
        label: 'resume',
        run: async () => {
          await resume(session.session_id);
          return { to: 'close' };
        },
      },
    })),
  };
});
