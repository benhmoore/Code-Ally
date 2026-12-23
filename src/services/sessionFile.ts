/** What a session file has to hold. All else in it is optional, and handed on as it is. */
import { emptySemanticCheckpoint } from '../agent/compaction/types.js';
import type { Session } from '../types/index.js';
import { isObject, objectWith } from '../utils/jsonFile.js';

const TEXTS = ['id', 'name', 'created_at', 'updated_at', 'working_dir'] as const;

const isMessage = (entry: unknown): boolean => isObject(entry) && typeof entry.role === 'string';
const isSegment = (entry: unknown): boolean =>
  isObject(entry) && typeof entry.hash === 'string' && typeof entry.message_count === 'number';

const LISTS: Readonly<Record<string, (entry: unknown) => boolean>> = {
  messages: isMessage,
  transcript_segments: isSegment,
  transcript_tail: isMessage,
};

/** The summary that a long conversation goes on from. A part that is missing would be a requirement lost unnoticed. */
function isCheckpoint(value: unknown): boolean {
  if (!isObject(value) || typeof value.id !== 'string') return false;
  const { source, semanticState } = value;
  return isObject(source) && Array.isArray(source.messageIds)
    && isObject(semanticState)
    && Object.entries(emptySemanticCheckpoint()).every(([section, empty]) =>
      Array.isArray(empty) ? Array.isArray(semanticState[section]) : semanticState[section] !== undefined);
}

const sessionObject = objectWith<Record<string, unknown>>();

export function parseSession(contents: unknown): Session {
  const session = sessionObject(contents);
  for (const key of TEXTS) {
    if (typeof session[key] !== 'string') throw new Error(`"${key}" is not a text`);
  }
  for (const [key, isEntry] of Object.entries(LISTS)) {
    const entries = session[key];
    if (!Array.isArray(entries) || !entries.every(isEntry)) throw new Error(`"${key}" is not the list it should be`);
  }
  if (session.conversation_checkpoint !== undefined && !isCheckpoint(session.conversation_checkpoint)) {
    throw new Error('"conversation_checkpoint" is incomplete');
  }
  return session as unknown as Session;
}
