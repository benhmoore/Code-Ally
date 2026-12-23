import type { SessionManager } from '../../services/SessionManager.js';
import { plural } from '../../utils/format.js';
import { formatRelativeTime } from '../../utils/time.js';
import { UserError } from '../../utils/UserError.js';
import type { CLIOptions } from '../arguments.js';

async function list(sessions: SessionManager): Promise<void> {
  const saved = await sessions.getSessionsInfo();
  if (!saved.length) console.log('No sessions in this project');
  for (const { session_id, display_name, message_count, last_modified_timestamp, unreadable } of saved) {
    console.log(unreadable ? `${session_id}  ${unreadable}` : `${session_id}  ${display_name}  ${plural(message_count, 'message')}, ${formatRelativeTime(last_modified_timestamp)}`);
  }
}

export async function runSessionMaintenance({ sessionList, sessionDelete }: CLIOptions, sessions: SessionManager): Promise<boolean> {
  if (sessionList) {
    await list(sessions);
  } else if (sessionDelete !== undefined) {
    if (!await sessions.deleteSession(sessionDelete)) throw new UserError(`No session "${sessionDelete}" in this project`);
    console.log(`Deleted the session ${sessionDelete}`);
  } else {
    return false;
  }
  return true;
}
