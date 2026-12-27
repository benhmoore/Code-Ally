/**
 * The entries of a conversation, in the order they are read. A live and a
 * resumed conversation come through here with the same fields, so they read
 * the same.
 */
import type { Config, Message, ToolCallState, ToolCallTreeNode } from '@shared/index.js';
import { isModelOnlyMessage } from '@services/conversationBounds.js';
import { isActualUserMessage } from '@utils/messagePersistence.js';
import type { PlacedMark } from '@utils/conversationMarks.js';
import type { StatusMessage } from '../contexts/AppContext.js';
import type { AgentRun } from './AgentHeader.js';
import { markText } from './marks.js';
import { planImagePreviews, type ImagePreviews } from '../utils/imagePreviews.js';
import { callSearchText } from './call.js';
import { findCorrectedEdits, groupCalls, isInBar, isRoutine, type CallBatch, type CallGroup, type CallItem } from './groups.js';

type Item =
  | CallItem
  /** The start of an agent's work, in its own conversation. */
  | { type: 'agent'; run: AgentRun; timestamp: number }
  | { type: 'message'; message: Message; /** Still being written. */ streaming?: boolean; timestamp: number }
  /** Time spent reasoning, as a message without text. */
  | { type: 'thought'; message: Message; timestamp: number }
  | { type: 'batch'; batch: CallBatch; timestamp: number }
  | { type: 'mark'; mark: PlacedMark; more?: PlacedMark[]; timestamp: number }
  | { type: 'notice'; notice: StatusMessage; timestamp: number };

/** A run of calls in one row, with the calls below it while it is open. */
type GroupItem = { type: 'group'; group: CallGroup; open: boolean; timestamp: number };

export type TimelineEntry = (Item | GroupItem) & {
  /** The same for as long as the entry is shown, whatever else arrives or joins it. */
  key: string;
  /** Images returned by its calls. */
  previews?: ImagePreviews;
};

export interface Timeline {
  /** The conversation this belongs to. */
  messages: readonly Message[];
  /** From buildCallTree. Each keeps the place it began at, whatever state it is in. */
  calls: readonly ToolCallTreeNode[];
  marks?: readonly PlacedMark[];
  statusMessages?: readonly StatusMessage[];
  /** The agent whose conversation this is, unless that is Ally. */
  run?: AgentRun;
  /** The agent is still working on the last prompt. */
  turnRunning?: boolean;
  /** Calls shown together in one row until all of them have ended. */
  batch?: CallBatch;
  /** Groups the user opened. */
  openGroups?: ReadonlySet<string>;
  /** Every call on its own and open. */
  expanded?: boolean;
  config?: Pick<Partial<Config>, 'show_thinking_in_chat' | 'show_full_tool_output'>;
}

// Older sessions kept a single display string. Only a single explicit shell
// target can safely claim it, and only when the wait completed normally.
function shellOutputs(call: ToolCallState) {
  if (call.result?._shellOutputs) return call.result._shellOutputs;
  const ids = call.arguments?.task_ids;
  const text = call.result?.display_content ?? call.output;
  const prefix = 'All tasks completed.\n\n';
  if (Array.isArray(ids) && ids.length === 1 && typeof ids[0] === 'string' && ids[0].startsWith('shell-')
    && text?.startsWith(prefix)) {
    return [{ id: ids[0], output: text.slice(prefix.length) }];
  }
  return [];
}

/** Arrange calls below the ones that made them, without those nobody should see. */
export function buildCallTree(calls: readonly ToolCallState[]): ToolCallTreeNode[] {
  const nodes = new Map(calls.map(call => [call.id, { ...call, children: [] as ToolCallTreeNode[] }]));
  // Attach output before building the tree: the command usually precedes the wait.
  const shells = new Map<string, ToolCallTreeNode>();
  for (const call of nodes.values()) {
    if (call.toolName === 'bash' && call.task && call.visibleInChat !== false) shells.set(call.task.id, call);
  }
  for (const call of nodes.values()) {
    if (call.toolName !== 'wait' || call.status !== 'success' || call.userCommand || call.visibleInChat === false) continue;
    const outputs = shellOutputs(call);
    if (!outputs.length) continue;
    // A transcript page may not include the command that started the work.
    const remaining: string[] = [];
    for (const { id, output } of outputs) {
      const shell = shells.get(id);
      if (!shell) remaining.push(output || 'No output');
      else if (output) shell.output = output;
    }
    call.output = remaining.join('\n\n');
    if (call.result) call.result = { ...call.result, display_content: call.output };
  }
  const roots: ToolCallTreeNode[] = [];
  for (const node of nodes.values()) {
    const parent = node.parentId ? nodes.get(node.parentId) : undefined;
    (parent ? parent.children : roots).push(node);
  }
  // A transparent wrapper stands for what it calls.
  const visible = (level: readonly ToolCallTreeNode[]): ToolCallTreeNode[] => level.flatMap(call => {
    if (call.visibleInChat === false) return [];
    // The status line covers an active wait. A completed wait may still
    // carry shell output, an interruption, a timeout or a failure.
    if (call.toolName === 'wait' && !call.userCommand && !call.interjections?.length && !call.acknowledgments?.length) {
      if (!call.expanded && ['pending', 'validating', 'scheduled', 'executing'].includes(call.status)) return [];
      if (call.status === 'success' && (call.result?.display_content ?? call.output) === '') return [];
    }
    const children = visible(call.children ?? []);
    return call.isTransparent && children.length ? children : [{ ...call, children }];
  });
  return visible(roots);
}

/** A submitted prompt starts a turn; directions sent while the agent works do not. */
const startsTurn = (item: Item | GroupItem): boolean =>
  item.type === 'agent' || item.type === 'message' && isActualUserMessage(item.message) && !item.message.metadata?.isInterjection;

export function buildTimeline({
  messages, calls, marks = [], statusMessages = [], run,
  turnRunning = false, batch, openGroups, expanded = false, config,
}: Timeline): TimelineEntry[] {
  const full = expanded || config?.show_full_tool_output === true;
  const items: Item[] = [
    // An agent that works again for a message has its earlier work above.
    ...(run ? [{ type: 'agent' as const, run, timestamp: run.startTime }] : []),
    ...messages.flatMap(messageItems),
    ...(batch ? [{ type: 'batch' as const, batch, timestamp: Math.min(...batch.calls.map(call => call.startTime)) }] : []),
    ...calls.map(call => ({ type: 'call' as const, call, timestamp: call.startTime })),
    ...marks.map(mark => ({ type: 'mark' as const, mark, timestamp: mark.timestamp })),
    ...statusMessages.map(notice => ({ type: 'notice' as const, notice, timestamp: notice.timestamp })),
  ];
  items.sort((a, b) => a.timestamp - b.timestamp);

  const corrected = findCorrectedEdits(items, startsTurn, turnRunning);
  const inBar = new Set(batch?.calls.filter(isInBar).map(call => call.id));
  const settled = items.filter(item => item.type !== 'call'
    || !(inBar.has(item.call.id) || (corrected.has(item.call.id) && !full && !item.call.expanded)));
  const thoughts = config?.show_thinking_in_chat ? settled : combineThoughts(settled);
  const compact: Item[] = [];
  for (const item of thoughts) {
    const last = compact.at(-1);
    if (item.type === 'mark' && item.mark.kind === 'arrival' && item.mark.from === 'message'
      && last?.type === 'mark' && last.mark.kind === 'arrival' && last.mark.from === 'message') {
      (last.more ??= []).push(item.mark);
    } else compact.push(item);
  }
  const grouped = full ? thoughts : groupCalls(compact).map(item => item.type === 'group'
    ? { ...item, open: openGroups?.has(item.group.id) === true || item.group.calls.some(call => call.expanded) } : item);

  const keys = new Map<string, number>();
  const entries = grouped.map((item): TimelineEntry => {
    const key = keyOf(item);
    // Two messages can share a time, and only saved ones have an ID.
    const seen = keys.get(key) ?? 0;
    keys.set(key, seen + 1);
    return { ...item, key: seen ? `${key}-${seen}` : key };
  });
  const previews = planImagePreviews(entries.map(entry => ({ key: entry.key, startsTurn: startsTurn(entry), images: imagesOf(entry) })));
  return entries.map(entry => previews.has(entry.key) ? { ...entry, previews: previews.get(entry.key) } : entry);
}

/** Messages do not change once made. Keeping their entries spares drawing them all again whenever a call changes. */
const itemsOfMessage = new WeakMap<Message, readonly Item[]>();

function messageItems(message: Message): readonly Item[] {
  let items = itemsOfMessage.get(message);
  if (!items) itemsOfMessage.set(message, items = splitMessage(message));
  return items;
}

function splitMessage(message: Message): Item[] {
  if (isModelOnlyMessage(message)) return [];
  const { role, content, metadata, thinkingStartTime, thinkingEndTime, timestamp = 0 } = message;
  // A direction to a running agent is shown below its call.
  if (metadata?.isInterjection && metadata.parentId && metadata.parentId !== 'root') return [];
  if (role !== 'assistant') return [{ type: 'message', message, timestamp }];

  const items: Item[] = [];
  const thinking = message.thinking?.trim() || metadata?.shownThinking?.trim();
  if (thinking || (thinkingStartTime && thinkingEndTime)) {
    items.push({
      type: 'thought', timestamp: Math.min(thinkingEndTime ?? timestamp, timestamp),
      message: { role, content: '', thinking, thinkingStartTime, thinkingEndTime },
    });
  }
  if (content?.trim()) items.push({ type: 'message', timestamp, message: { ...message, thinking: undefined, thinkingStartTime: undefined, thinkingEndTime: undefined } });
  return items;
}

/**
 * Tell the reasoning around routine calls once, in front of them, so that it
 * does not split them and stays in place as more follows. Overlapping times
 * count once and idle time not at all.
 */
function combineThoughts(items: readonly Item[]): Item[] {
  const result: Item[] = [];
  /** Where the current run of routine calls and thoughts begins. */
  let start = 0;
  let intervals: [start: number, end: number][] = [];
  for (const item of items) {
    if (item.type !== 'thought') {
      result.push(item);
      if (item.type !== 'call' || !isRoutine(item.call)) {
        start = result.length;
        intervals = [];
      }
      continue;
    }
    const { thinkingStartTime: from, thinkingEndTime: until } = item.message;
    if (!from || !until || until < from) continue;
    const first = intervals.length ? result[start] as typeof item : item;
    intervals.push([from, until]);
    result.splice(start, Number(first !== item), {
      ...first, message: { ...first.message, thinkingEndTime: first.message.thinkingStartTime! + covered(intervals) },
    });
  }
  return result;
}

function covered(intervals: readonly [start: number, end: number][]): number {
  let total = 0;
  let until = 0;
  for (const [start, end] of [...intervals].sort(([a], [b]) => a - b)) {
    total += Math.max(0, end - Math.max(start, until));
    until = Math.max(until, end);
  }
  return total;
}

function keyOf(item: Item | GroupItem): string {
  switch (item.type) {
    case 'agent': return `agent-${item.run.id}`;
    case 'call': return `call-${item.call.id}`;
    // A second call joins the row of the first.
    case 'group': return `call-${item.group.id}`;
    case 'message': return `message-${item.message.id ?? item.timestamp}`;
    case 'thought': return `thought-${item.timestamp}`;
    case 'batch': return item.batch.id;
    case 'mark': return `mark-${item.mark.id}`;
    case 'notice': return `notice-${item.notice.id}`;
  }
}

function imagesOf(item: Item | GroupItem): readonly string[] {
  switch (item.type) {
    case 'call': return item.call.images ?? [];
    case 'group': return item.group.calls.flatMap(call => call.images ?? []);
    case 'message': return startsTurn(item) ? item.message.images ?? [] : [];
    default: return [];
  }
}

/** Everything a search should find an entry by, whether or not all of it is on screen. */
export function searchText(entry: TimelineEntry, config?: Timeline['config']): string {
  switch (entry.type) {
    case 'agent': return [entry.run.subject, entry.run.instruction].filter(Boolean).join('\n');
    case 'call': return callSearchText(entry.call, config);
    case 'group': return [entry.group.text, ...entry.group.calls.map(call => callSearchText(call, config))].join('\n');
    case 'message': return entry.message.content;
    case 'thought': return config?.show_thinking_in_chat ? entry.message.thinking ?? '' : '';
    case 'notice': return entry.notice.message;
    case 'mark': return [entry.mark, ...entry.more ?? []].map(mark => markText(mark)).join('\n');
    case 'batch': return '';
  }
}
