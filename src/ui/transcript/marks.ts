/** What a mark in the conversation says. */
import type { PlacedMark } from '@utils/conversationMarks.js';
import { joined } from '@utils/format.js';
import { stripAnsi } from '@utils/terminalText.js';
import { undoneSummary } from '../utils/formatters.js';

const SENDERS = { agent: 'Agent', command: 'Background command', watch: 'Watch' } as const;
const ENDS = { done: 'finished', error: 'failed', cancelled: 'stopped' } as const;
/** A command has ended whatever came of it, and its row tells what. */
const COMMAND_ENDS = { ...ENDS, done: 'ended' } as const;
const HOW_TO_UNDO = 'Use /undo to revert a change or press escape twice to rewind the conversation.';

export function markText(mark: PlacedMark): string {
  switch (mark.kind) {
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
