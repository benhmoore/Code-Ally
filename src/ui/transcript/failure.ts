/** Why a call failed, short enough to read in passing. */
import { homedir } from 'node:os';
import { sep } from 'node:path';
import type { ToolCallState } from '@shared/index.js';
import { stripAnsi, wrapAnsiText } from '@utils/terminalText.js';
import { shownStatus } from '@utils/toolStatus.js';

/** Rows of an explanation before the rest moves to the details. */
const MAX_ROWS = 3;
/** Someone developing a plugin needs the end of its output, where the cause usually is. */
const LINKED_PLUGIN_LINES = 10;
/** The user knows what they denied. PERMISSION_MESSAGES tells the model how to go on. */
const USER_DENIAL = /^The user denied (?:permission for|this operation)\b/;

export interface Failure {
  text: string;
  /** There is more to read. */
  shortened: boolean;
}

/** Paths as the rest of the interface shows them: relative in the project, `~` under home. */
const shortPaths = (text: string): string =>
  text.replaceAll(process.cwd() + sep, '').replaceAll(homedir() + sep, `~${sep}`);

/** Everything a call says about its failure, or nothing when it ended well or has not ended. */
export function failureText(call: ToolCallState): string {
  const { status } = shownStatus(call);
  if (status !== 'error' && status !== 'denied' && status !== 'cancelled') return '';
  const text = stripAnsi(call.result?.error || call.error || call.task?.error || '').trim();
  return USER_DENIAL.test(text) ? '' : shortPaths(text);
}

export function summarizeFailure(call: ToolCallState, width: number): Failure | undefined {
  const text = failureText(call);
  if (!text) return undefined;
  const lines = text.split('\n');
  if (call.isLinkedPlugin) return { text: lines.slice(-LINKED_PLUGIN_LINES).join('\n'), shortened: lines.length > LINKED_PLUGIN_LINES };
  const first = lines[0]!;
  const rows = wrapAnsiText(first, width);
  if (rows.length <= MAX_ROWS) return { text: first, shortened: lines.length > 1 };
  const end = rows.slice(0, MAX_ROWS).reduce((at, row) => first.indexOf(row, at) + row.length, 0);
  return { text: `${first.slice(0, end - 1).trimEnd()}…`, shortened: true };
}
