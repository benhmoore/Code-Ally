/** What a mark in the conversation says. */
import type { PlacedMark } from '@utils/conversationMarks.js';
import { joined, SEPARATOR } from '@utils/format.js';
import { stripAnsi, truncateAnsiToWidth, visibleLength } from '@utils/terminalText.js';
import { undoneSummary } from '../utils/formatters.js';

const SENDERS = { agent: 'Agent', command: 'Background command', watch: 'Watch' } as const;
const ENDS = { done: 'finished', error: 'failed', cancelled: 'stopped' } as const;
/** A command has ended whatever came of it, and its row tells what. */
const COMMAND_ENDS = { ...ENDS, done: 'ended' } as const;
const HOW_TO_UNDO = 'Use /undo to revert a change or press escape twice to rewind the conversation.';

const plain = (value: string) => stripAnsi(value).replace(/[\p{Cc}\p{Bidi_Control}]/gu, char => char === '\n' ? char : ' ');
const inline = (value: string) => plain(value).replace(/\s+/gu, ' ').trim();

export function markText(mark: PlacedMark, compactWidth?: number): string {
  switch (mark.kind) {
    case 'peer': {
      const r = mark.record;
      const outgoing = r.direction === 'outgoing';
      const title = `${outgoing ? '↗' : '↙'} ${inline(r.alias)}`;
      const status = outgoing ? `${SEPARATOR}${r.status}` : '';
      if (compactWidth !== undefined) {
        const body = joined(title, inline(r.text));
        const space = compactWidth - visibleLength(status);
        return space < 4 ? truncateAnsiToWidth(`${title[0]} ${outgoing ? r.status : inline(r.alias)}`, compactWidth)
          : truncateAnsiToWidth(body, space) + status;
      }
      return `${title} (${inline(r.peerId)})${SEPARATOR}${new Date(r.timestamp).toISOString()}${status}\n${plain(r.text)}`
        + (r.error ? `\n${plain(r.error)}` : '');
    }
    case 'compaction': return 'Conversation compacted';
    case 'rewind': return ['Conversation rewound',
      ...undoneSummary(mark.undoneFiles ?? []),
      ...(mark.failedRestorations ?? []).map(failure => `Could not restore ${failure}`),
    ].join('\n');
    case 'interrupted': return [mark.text, mark.changedFiles && HOW_TO_UNDO].filter(Boolean).join(' ');
    case 'arrival': {
      const subject = stripAnsi(mark.subject).replace(/\s+/g, ' ').trim();
      if (mark.from === 'message') return `Message from ${subject}`;
      return joined(`${SENDERS[mark.from]} ${(mark.from === 'agent' ? ENDS : COMMAND_ENDS)[mark.status ?? 'done']}`, subject);
    }
  }
}
