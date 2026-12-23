/**
 * Marks tell what happened in a conversation besides its messages. They are
 * saved in the transcript, so a live, a resumed and a rewound conversation all
 * read them from the same place.
 */
import type { ConversationMark, Message } from '../types/index.js';
import { generateMessageId } from './id.js';

/** A transcript entry that is nothing but a mark. The model's messages never have one. */
export const markRecord = (mark: ConversationMark, timestamp = Date.now()): Message => ({
  id: generateMessageId(), role: 'system', content: '', timestamp, metadata: { persistent: true, marks: [mark] },
});

export const isMarkRecord = (message: Message): boolean =>
  message.role === 'system' && message.content === '' && !!message.metadata?.marks?.length;

/** A mark where it is shown. */
export type PlacedMark = Exclude<ConversationMark, { kind: 'task' }> & { id: string; timestamp: number };

/** The marks to show between messages. The end of a task is shown by the call that started it. */
export function placedMarks(messages: readonly Message[]): PlacedMark[] {
  return messages.flatMap(({ id = '', timestamp = 0, metadata }) => (metadata?.marks ?? []).flatMap((mark, index) =>
    mark.kind === 'task' ? [] : [{ ...mark, id: `${id}-${index}`, timestamp }]));
}
