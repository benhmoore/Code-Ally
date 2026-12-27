/** Calls told together: routine ones in a sentence, a running batch as one bar. */
import { basename, resolve } from 'node:path';
import type { Message, ToolCallTreeNode } from '@shared/index.js';
import { isAgentDelegationTool } from '@config/constants.js';
import { editTargets } from '@utils/editTargets.js';
import { stripAnsi, truncateAnsiToWidth, visibleLength } from '@utils/terminalText.js';
import { isFinishedToolStatus } from '@utils/toolStatus.js';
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
const READ: Kind = {
  verb: 'read', noun: ['file'], targets: args => fileNames(args.file_path),
  count: call => call.result?.files_read || Math.max(1, list(call.arguments?.file_path).length),
};
/** In the order they are told: first what the agent did, then where it looked. */
const ACTIONS: Readonly<Record<string, Kind>> = {
  bash: COMMAND,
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
const KINDS: Readonly<Record<string, Kind>> = { ...ACTIONS, ...LOOKUPS };

const isFailedCommand = (call: ToolCallTreeNode): boolean =>
  call.toolName === 'bash' && call.status === 'error' && call.error_type === 'command_failed';

/** Only what the grouping has to know about the entries around the calls. */
export interface CallItem { type: 'call'; call: ToolCallTreeNode; timestamp: number }
type OtherItem = { type: string; timestamp: number };
const isCall = (item: CallItem | OtherItem): item is CallItem => item.type === 'call';

/**
 * Commands that failed before the agent started another call in the same turn.
 * Calls still running or already underway at failure do not count. During
 * the turn nothing has recovered yet: a failure keeps its place until it ends.
 */
export function findRecoveredFailures<Other extends OtherItem>(
  items: readonly (CallItem | Other)[], startsTurn: (item: Other) => boolean, turnRunning: boolean,
): Set<string> {
  const recovered = new Set<string>();
  let latestStart = -Infinity;
  let ended = !turnRunning;
  for (const item of [...items].reverse()) {
    if (!isCall(item)) {
      if (startsTurn(item as Other)) {
        latestStart = -Infinity;
        ended = true;
      }
      continue;
    }
    const { call } = item;
    if (ended && isFailedCommand(call) && call.endTime !== undefined && latestStart >= call.endTime) recovered.add(call.id);
    if (isFinishedToolStatus(call.status)) latestStart = Math.max(latestStart, call.startTime);
  }
  return recovered;
}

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
export function isRoutine(call: ToolCallTreeNode, recoveredFailures?: ReadonlySet<string>): boolean {
  const recovered = recoveredFailures?.has(call.id) === true;
  const active = !isFinishedToolStatus(call.status) && call.status !== 'awaiting_user' && !call.approvedByUser;
  return (active || call.status === 'success' || recovered)
    && (recovered || (!call.error && !call.result?.error && call.result?.success !== false))
    && (call.mcp ? !call.mcp.warning : call.toolName === 'tool-search' ? active || loadedTools(call) > 0 : call.toolName in KINDS)
    && !call.task && !call.userCommand && !call.interjections?.length && !call.acknowledgments?.length
    && call.visibleInChat !== false && !call.isTransparent && !call.alwaysShowFullOutput
    && (!call.diffPreview || KINDS[call.toolName] === EDIT)
    && !permissionDecisionText(call.permissionDecision)
    && !call.children?.some(child => child.visibleInChat !== false);
}

export interface CallGroup {
  /** Of its first call, which it keeps while more join. */
  id: string;
  calls: ToolCallTreeNode[];
  /** What was done, with the numbers. */
  text: string;
  /** The part of the text that tells of failures, so that it can stand out. */
  failures?: string;
  /** What it was done to, each once. */
  targets: string[];
}

export function describeGroup(members: ToolCallTreeNode[]): CallGroup {
  const { id } = members[0]!;
  // Keep unfinished members available for expansion without claiming their work is done.
  const calls = members.filter(call => isFinishedToolStatus(call.status));
  const mcp = calls[0]?.mcp;
  // A run of one MCP tool can still name it.
  if (mcp && calls.every(call => call.mcp?.label === mcp.label)) {
    return { id, calls: members, text: joined(mcp.label, plural(calls.length, 'call')), targets: [] };
  }

  const servers = new Map<string, Kind>();
  const byKind = new Map<Kind, ToolCallTreeNode[]>();
  for (const call of calls) {
    let kind = KINDS[call.toolName];
    if (call.mcp) {
      const server = call.mcp.label.split(' / ')[0]!;
      kind = servers.get(server) ?? { verb: 'made', noun: [`${server} call`] };
      servers.set(server, kind);
    }
    if (kind) byKind.set(kind, [...byKind.get(kind) ?? [], call]);
  }

  const failed = calls.filter(isFailedCommand).length;
  const failures = failed ? `(${failed} failed)` : undefined;
  const lines = calls.reduce((sum, call) => sum + (call.result?.total_lines ?? 0), 0);
  const phrases = [...new Set([...Object.values(ACTIONS), ...servers.values(), ...Object.values(LOOKUPS)])].flatMap(kind => {
    const own = byKind.get(kind);
    if (!own) return [];
    if (kind.tell) return [kind.tell(own)];
    const count = own.reduce((sum, call) => sum + (kind.count?.(call) ?? 1), 0);
    const note = kind === COMMAND ? failures : kind === READ && lines > 0 ? `(${plural(lines, 'line')})` : undefined;
    return [[kind.verb, plural(count, ...kind.noun), note].filter(Boolean).join(' ')];
  });
  const targets = [...new Set(calls.flatMap(call => call.mcp ? [] : KINDS[call.toolName]?.targets?.(call.arguments ?? {}, call) ?? [])
    .map(target => stripAnsi(String(target)).replace(/\s+/g, ' ').trim()).filter(Boolean))];
  const text = phrases.join(', ');
  return { id, calls: members, text: text.charAt(0).toUpperCase() + text.slice(1), failures, targets };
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
  items: readonly (CallItem | Other)[], recoveredFailures?: ReadonlySet<string>,
): (CallItem | Other | { type: 'group'; group: CallGroup; timestamp: number })[] {
  const result: ReturnType<typeof groupCalls<Other>> = [];
  let run: CallItem[] = [];
  const flush = () => {
    if (run.length === 1) result.push(run[0]!);
    else if (run.length) result.push({ type: 'group', group: describeGroup(run.map(item => item.call)), timestamp: run[0]!.timestamp });
    run = [];
  };
  for (const item of items) {
    if (isCall(item) && isRoutine(item.call, recoveredFailures)) run.push(item);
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

/** Whether the progress row stands for a call. One that went wrong is told on its own as well. */
export const isInBar = (call: ToolCallTreeNode, recoveredFailures?: ReadonlySet<string>): boolean =>
  isFinishedToolStatus(call.status) ? isRoutine(call, recoveredFailures) : !needsOwnRow(call);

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
