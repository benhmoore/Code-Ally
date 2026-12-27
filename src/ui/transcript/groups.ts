/** Calls told together: routine ones in a sentence, a running batch as one bar. */
import { basename, resolve } from 'node:path';
import type { Message, ToolCallTreeNode } from '@shared/index.js';
import { isAgentDelegationTool } from '@config/constants.js';
import { editTargets } from '@utils/editTargets.js';
import { stripAnsi, truncateAnsiToWidth, visibleLength } from '@utils/terminalText.js';
import type { PlacedMark } from '@utils/conversationMarks.js';
import { isFinishedToolStatus, shownStatus } from '@utils/toolStatus.js';
import { plural, joined } from '@utils/format.js';
import { permissionDecisionText } from '../utils/permissionPresentation.js';
import { isRejectedEdit } from './call.js';

/** Targets named before the rest is a number. */
const MAX_TARGETS = 3;

/** How calls of one kind are told. */
interface Kind {
  verb: string;
  noun: [one: string, many?: string];
  /** What a call worked on, in few words. */
  targets?: (args: Record<string, unknown>, call: ToolCallTreeNode) => readonly unknown[];
  /** What one call adds to the number, 1 unless given. */
  count?: (call: ToolCallTreeNode) => number;
  /** All of it in other words, where the number of calls would read as what they found. */
  tell?: (calls: readonly ToolCallTreeNode[]) => string;
}

const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : value ? [value] : [];
const fileNames = (value: unknown): string[] => list(value).map(path => basename(String(path)) || String(path));
const loadedTools = (call: ToolCallTreeNode): number => Number(/^Loaded (\d+) tool/.exec(call.output ?? '')?.[1] ?? 0);

function hostOf(url: unknown): string[] {
  try {
    return [new URL(String(url)).hostname];
  } catch {
    return [];
  }
}

const COMMAND: Kind = { verb: 'ran', noun: ['command'] };
const EDIT: Kind = { verb: 'made', noun: ['edit'], targets: (args, call) => fileNames(editTargets(call.toolName, args)) };
const FILES: Omit<Kind, 'verb'> = {
  noun: ['file'], targets: args => fileNames(args.file_paths),
  count: call => Math.max(1, list(call.arguments?.file_paths).length),
};
const READ: Kind = {
  verb: 'read', noun: ['file'], targets: args => fileNames(args.file_path),
  count: call => call.result?.files_read || Math.max(1, list(call.arguments?.file_path).length),
};
/** In the order they are told: first what the agent did, then where it looked. */
const ACTIONS: Readonly<Record<string, Kind>> = {
  bash: COMMAND,
  agent: { verb: 'started', noun: ['agent'] },
  wait: { verb: 'completed', noun: ['wait'] },
  format: { ...FILES, verb: 'formatted' },
  lint: { ...FILES, verb: 'linted' },
  'send-message': { verb: 'sent', noun: ['message'] },
  write: EDIT,
  'apply-patch': EDIT,
  'read-history': { verb: 'read', noun: ['history page'] },
  'read-checkpoint': { verb: 'read', noun: ['checkpoint page'] },
  'web-search': { verb: 'made', noun: ['web search', 'web searches'], targets: args => list(args.query) },
  'web-fetch': { verb: 'fetched', noun: ['web page'], targets: args => hostOf(args.url) },
  'tool-search': { verb: 'loaded', noun: ['tool'], count: loadedTools },
};
const LOOKUPS: Readonly<Record<string, Kind>> = {
  grep: { verb: 'searched for', noun: ['pattern'], targets: args => list(args.pattern) },
  glob: {
    verb: 'looked for', noun: ['file'], targets: args => list(args.patterns),
    tell: calls => {
      const found = calls.map(call => call.result?.total_matches);
      // A search that runs or failed has no number.
      if (found.some(number => number === undefined)) return 'looked for files';
      const total = found.reduce<number>((sum, number) => sum + number!, 0);
      return `looked for files (${total ? `${total} found` : 'no matches'})`;
    },
  },
  ls: { verb: 'listed', noun: ['directory', 'directories'], targets: args => fileNames(args.path) },
  tree: {
    verb: 'inspected', noun: ['tree'], targets: args => fileNames(args.paths),
    count: call => Math.max(1, list(call.arguments?.paths).length),
  },
  read: READ,
};
const OTHER: Kind = { verb: 'made', noun: ['tool call'] };
const SEARCH: Kind = { verb: 'made', noun: ['tool search', 'tool searches'] };
const KINDS: Readonly<Record<string, Kind>> = { ...ACTIONS, ...LOOKUPS };

export const isFailedCommand = (call: ToolCallTreeNode): boolean =>
  call.toolName === 'bash' && call.status === 'error' && call.error_type === 'command_failed';

/** Only what the grouping has to know about the entries around the calls. */
export interface CallItem { type: 'call'; call: ToolCallTreeNode; timestamp: number }
export interface MarkItem { type: 'mark'; mark: PlacedMark; timestamp: number }
type OtherItem = { type: string; timestamp: number; mark?: PlacedMark };
type Activity = CallItem | MarkItem;
export function isActivity(item: CallItem | OtherItem): item is Activity {
  return isCall(item) ? isRoutine(item.call) : item.type === 'mark' && item.mark?.kind === 'arrival';
}
const isCall = (item: CallItem | OtherItem): item is CallItem => item.type === 'call';

const EDIT_TOOLS = new Set(Object.keys(ACTIONS).filter(name => ACTIONS[name] === EDIT));
const editedFiles = (call: ToolCallTreeNode): string[] => editTargets(call.toolName, call.arguments).map(file => resolve(file));

/**
 * Rejected edits that need no telling: the agent is still correcting them, or
 * has made them after all. One that came to nothing is told when the turn ends.
 */
export function findCorrectedEdits<Other extends OtherItem>(
  items: readonly (CallItem | Other)[], startsTurn: (item: Other) => boolean, turnRunning: boolean,
): Set<string> {
  const corrected = new Set<string>();
  let later = new Set<string>();
  let ended = !turnRunning;
  for (const item of [...items].reverse()) {
    if (!isCall(item)) {
      if (startsTurn(item as Other)) {
        later = new Set();
        ended = true;
      }
      continue;
    }
    if (!EDIT_TOOLS.has(item.call.toolName)) continue;
    const files = editedFiles(item.call);
    if (item.call.status === 'success') for (const file of files) later.add(file);
    // A call can be rejected because it names no file.
    else if (isRejectedEdit(item.call) && (!ended || (later.size > 0 && files.every(file => later.has(file))))) {
      corrected.add(item.call.id);
    }
  }
  return corrected;
}

/** Routine calls join their neighbours from the first frame, unless they need attention. */
export function isRoutine(call: ToolCallTreeNode): boolean {
  const { status } = shownStatus(call);
  return status !== 'awaiting_user' && (isFinishedToolStatus(status) || !call.approvedByUser)
    && !call.userCommand && !call.interjections?.length && !call.acknowledgments?.length
    && call.visibleInChat !== false && !call.alwaysShowFullOutput
    && !permissionDecisionText(call.permissionDecision)
    && !call.children?.some(child => child.visibleInChat !== false && !isRoutine(child));
}

export interface CallGroup {
  id: string;
  calls: ToolCallTreeNode[];
  items: Activity[];
  /** What was done, with the numbers. */
  text: string;
  /** The part of the text that tells of failures, so that it can stand out. */
  failures?: string;
  /** What it was done to, each once. */
  targets: string[];
}

export function describeGroup(members: ToolCallTreeNode[]): CallGroup {
  return describeActivity(members.map(call => ({ type: 'call', call, timestamp: call.startTime })));
}

function describeActivity(items: Activity[]): CallGroup {
  const members = items.filter(isCall).map(item => item.call);
  const first = items[0]!;
  const id = first.type === 'call' ? first.call.id : 'mark-' + first.mark.id;
  const base = { id, calls: members, items };
  const arrivals = items.flatMap(item => item.type === 'mark' && item.mark.kind === 'arrival' ? [item.mark] : []);
  const messages = arrivals.filter(mark => mark.from === 'message').length;
  const calls: ToolCallTreeNode[] = [];
  let failed = arrivals.filter(mark => mark.status === 'error').length;
  let stopped = arrivals.filter(mark => mark.status === 'cancelled').length;
  let denied = 0;
  let warnings = 0;
  for (const call of members) {
    const { status } = shownStatus(call);
    if (!isFinishedToolStatus(status)) continue;
    if (call.mcp?.warning) warnings++;
    if (status === 'cancelled') stopped++;
    else if (status === 'denied') denied++;
    else if (status === 'error' || call.error || call.result?.error || call.result?.success === false) {
      failed++;
      // Commands that exited nonzero still ran. Failed edits didn't change files.
      if (isFailedCommand(call)) calls.push(call);
    } else calls.push(call);
  }
  const notes = [failed && `${failed} failed`, denied && `${denied} denied`, stopped && `${stopped} stopped`,
    warnings && plural(warnings, 'warning')].filter(Boolean);
  const failures = notes.length ? '(' + notes.join(', ') + ')' : undefined;
  const mcp = calls[0]?.mcp;
  if (!arrivals.length && !failures && mcp && calls.every(call => call.mcp?.label === mcp.label)) {
    return { ...base, text: joined(mcp.label, plural(calls.length, 'call')), targets: [] };
  }

  const servers = new Map<string, Kind>();
  const byKind = new Map<Kind, ToolCallTreeNode[]>();
  for (const call of calls) {
    let kind = Object.hasOwn(KINDS, call.toolName) ? KINDS[call.toolName]! : OTHER;
    if (call.toolName === 'tool-search' && !loadedTools(call)) kind = SEARCH;
    if (call.mcp) {
      const server = call.mcp.label.split(' / ')[0]!;
      kind = servers.get(server) ?? { verb: 'made', noun: [`${server} call`] };
      servers.set(server, kind);
    }
    const own = byKind.get(kind);
    if (own) own.push(call);
    else byKind.set(kind, [call]);
  }

  const commandOnly = failed > 0 && notes.length === 1 && failed === calls.filter(isFailedCommand).length;
  const lines = calls.reduce((sum, call) => sum + (call.result?.total_lines ?? 0), 0);
  const phrases = [...new Set([...Object.values(ACTIONS), SEARCH, OTHER, ...servers.values(), ...Object.values(LOOKUPS)])].flatMap(kind => {
    const own = byKind.get(kind);
    if (!own) return [];
    if (kind.tell) return [kind.tell(own)];
    const count = own.reduce((sum, call) => sum + (kind.count?.(call) ?? 1), 0);
    const note = kind === COMMAND && commandOnly ? failures : kind === READ && lines > 0 ? `(${plural(lines, 'line')})` : undefined;
    return [[kind.verb, plural(count, ...kind.noun), note].filter(Boolean).join(' ')];
  });
  const targets = [...new Set(calls.flatMap(call => call.mcp ? [] : KINDS[call.toolName]?.targets?.(call.arguments ?? {}, call) ?? [])
    .map(target => stripAnsi(String(target)).replace(/\s+/g, ' ').trim()).filter(Boolean))];
  if (messages) phrases.push('received ' + plural(messages, 'message'));
  if (arrivals.length > messages) phrases.push('received ' + plural(arrivals.length - messages, 'task update'));
  const text = joined(failures && !commandOnly ? failures : undefined, phrases.join(', '));
  return { ...base, text: text.charAt(0).toUpperCase() + text.slice(1), failures, targets };
}

/** Up to three names and the number of the others, in the cells there are. */
export function fitTargets(targets: readonly string[], width: number): string {
  for (let named = Math.min(MAX_TARGETS, targets.length); named > 0; named--) {
    const rest = targets.length - named;
    const more = rest ? ` +${rest}` : '';
    const text = targets.slice(0, named).join(', ');
    if (visibleLength(text + more) <= width) return text + more;
    // One name is worth cutting short, two are not.
    if (named === 1 && width > more.length + 4) return truncateAnsiToWidth(text, width - more.length) + more;
  }
  return '';
}

/** Fold runs of routine calls into groups. A single call stays a call. */
export function groupCalls<Other extends OtherItem>(
  items: readonly (Activity | Other)[],
): (Activity | Other | { type: 'group'; group: CallGroup; timestamp: number })[] {
  const result: ReturnType<typeof groupCalls<Other>> = [];
  let run: Activity[] = [];
  const flush = () => {
    if (run.length === 1) result.push(run[0]!);
    else if (run.length) result.push({ type: 'group', group: describeActivity(run), timestamp: run[0]!.timestamp });
    run = [];
  };
  for (const item of items) {
    if (isActivity(item)) run.push(item);
    else {
      flush();
      result.push(item);
    }
  }
  flush();
  return result;
}

/** Calls requested together by the agent, shown as one progress row until all finish. */
export interface CallBatch {
  id: string;
  calls: ToolCallTreeNode[];
}

const MAX_BAR_CELLS = 24;
const MAX_CELLS_PER_CALL = 3;

/** Whether an unfinished call has details to show that the progress row cannot. */
const needsOwnRow = (call: ToolCallTreeNode): boolean =>
  !!(call.interjections?.length || call.children?.length || call.alwaysShowFullOutput);

/** Whether the progress row stands for a call. Non-command errors keep their own row. */
export const isInBar = (call: ToolCallTreeNode): boolean =>
  isRoutine(call) && (isFinishedToolStatus(call.status) ? call.status === 'success' || isFailedCommand(call) : !needsOwnRow(call));

/** The latest calls requested together, while at least one of them still has work that only the progress row shows. */
export function findActiveBatch(messages: readonly Message[], calls: readonly ToolCallTreeNode[]): CallBatch | undefined {
  const request = messages.findLast(message => message.role === 'assistant' && message.tool_calls?.length);
  if (!request?.tool_calls || request.tool_calls.length < 2) return undefined;
  const byId = new Map(calls.map(call => [call.id, call]));
  const members = request.tool_calls.flatMap(({ id }) => {
    const call = byId.get(id);
    return call && !call.expanded && call.status !== 'awaiting_user' && !call.approvedByUser && !isAgentDelegationTool(call.toolName) ? [call] : [];
  });
  if (members.length < 2 || members.every(call => isFinishedToolStatus(call.status) || needsOwnRow(call))) return undefined;
  return { id: `batch-${request.tool_calls[0]!.id}`, calls: members };
}

/** Bar cells in fill order: finished calls, then executing, then queued. The bar widens with the batch. */
export function batchCells(calls: readonly ToolCallTreeNode[], width: number): ToolCallTreeNode[] {
  const rank = (call: ToolCallTreeNode) => isFinishedToolStatus(call.status) ? 0 : call.status === 'executing' ? 1 : 2;
  const ordered = [...calls].sort((a, b) => rank(a) - rank(b));
  const limit = Math.max(1, Math.min(MAX_BAR_CELLS, Math.floor(width / 3)));
  const perCall = Math.min(MAX_CELLS_PER_CALL, Math.floor(limit / ordered.length));
  const count = perCall > 0 ? ordered.length * perCall : limit;
  return Array.from({ length: count }, (_, index) => ordered[Math.floor(index * ordered.length / count)]!);
}
