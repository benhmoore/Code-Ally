/**
 * Marks tell what happened in a conversation besides its messages. They are
 * saved in the transcript, so a live, a resumed and a rewound conversation all
 * read them from the same place.
 */
import type { ConversationMark, Message, TaskEnd, UndoOutcome } from '../types/index.js';
import { generateMessageId } from './id.js';

/** A transcript entry that is nothing but a mark. The model's messages never have one. */
export const markRecord = (mark: ConversationMark, timestamp = Date.now()): Message => ({
  id: generateMessageId(), role: 'system', content: '', timestamp, metadata: { persistent: true, marks: [mark] },
});

export const isMarkRecord = (message: Message): boolean =>
  message.role === 'system' && message.content === '' && !!message.metadata?.marks;

const isText = (value: unknown): value is string => typeof value === 'string';
const isOptional = (value: unknown, is: (value: unknown) => boolean): boolean => value === undefined || is(value);
const isTexts = (value: unknown): boolean => Array.isArray(value) && value.every(isText);

const UNDO_OUTCOMES: ReadonlySet<unknown> = new Set<UndoOutcome>(['restored', 'recreated', 'deleted']);
const areUndoneFiles = (value: unknown): boolean =>
  Array.isArray(value) && value.every(file => isText(file?.path) && UNDO_OUTCOMES.has(file.outcome));

const TASK_ENDS: ReadonlySet<unknown> = new Set<TaskEnd['status']>(['done', 'error', 'cancelled']);
const SENDERS: ReadonlySet<unknown> = new Set<Extract<ConversationMark, { kind: 'arrival' }>['from']>(['agent', 'command', 'watch', 'message']);

const READABLE: { [Kind in ConversationMark['kind']]: (mark: Record<string, unknown>) => boolean } = {
  interrupted: ({ text }) => isText(text),
  compaction: () => true,
  rewind: ({ undoneFiles, failedRestorations }) => isOptional(undoneFiles, areUndoneFiles) && isOptional(failedRestorations, isTexts),
  task: ({ callId, status, endTime, error }) =>
    isText(callId) && TASK_ENDS.has(status) && typeof endTime === 'number' && isOptional(error, isText),
  arrival: ({ from, subject, status }) => SENDERS.has(from) && isText(subject) && isOptional(status, value => TASK_ENDS.has(value)),
};

function isReadable(mark: unknown): mark is ConversationMark {
  if (typeof mark !== 'object' || mark === null || !('kind' in mark)) return false;
  return Object.hasOwn(READABLE, String(mark.kind)) && READABLE[mark.kind as ConversationMark['kind']](mark as Record<string, unknown>);
}

/** The marks of a message. One that is damaged, or from a later version, must not keep a saved conversation from opening. */
export function marksOf({ metadata }: Message): ConversationMark[] {
  const marks: unknown = metadata?.marks;
  return Array.isArray(marks) ? marks.filter(isReadable) : [];
}

/** A mark where it is shown. */
export type PlacedMark = Exclude<ConversationMark, { kind: 'task' }> & { id: string; timestamp: number };

/** The marks to show between messages. The end of a task is shown by the call that started it. */
export function placedMarks(messages: readonly Message[]): PlacedMark[] {
  return messages.flatMap(message => marksOf(message).flatMap((mark, index) =>
    mark.kind === 'task' ? [] : [{ ...mark, id: `${message.id ?? ''}-${index}`, timestamp: message.timestamp ?? 0 }]));
}
