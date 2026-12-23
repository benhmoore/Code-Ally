/** What a session file has to hold, and of which kind the rest is. What is not known here is handed on as it is. */
import { emptySemanticCheckpoint } from '../agent/compaction/types.js';
import type { Session } from '../types/index.js';
import { isObject, objectWith } from '../utils/jsonFile.js';

const TEXTS = ['id', 'name', 'created_at', 'updated_at', 'working_dir'] as const;

const isText = (value: unknown): boolean => typeof value === 'string';
const isMessage = (entry: unknown): boolean => isObject(entry) && isText(entry.role) && isText(entry.content);
const isCount = (value: unknown, least: number): boolean => Number.isSafeInteger(value) && value as number >= least;
/** The hash names the file that is read, and a list of sessions is told from the discussion alone. */
const isSegment = (entry: unknown): boolean =>
  isObject(entry) && isText(entry.hash) && /^[a-f0-9]{64}$/.test(entry.hash as string) && isCount(entry.message_count, 1)
  && isObject(entry.discussion) && isCount(entry.discussion.count, 0);

const LISTS: Readonly<Record<string, (entry: unknown) => boolean>> = {
  messages: isMessage,
  transcript_segments: isSegment,
  transcript_tail: isMessage,
};

/** The summary that a long conversation goes on from. A part that is missing would be a requirement lost unnoticed. */
function isCheckpoint(value: unknown): boolean {
  if (!isObject(value) || !isText(value.id)) return false;
  const { source, semanticState } = value;
  return isObject(source) && Array.isArray(source.messageIds)
    && isObject(semanticState)
    && Object.entries(emptySemanticCheckpoint()).every(([section, empty]) =>
      Array.isArray(empty) ? Array.isArray(semanticState[section]) : semanticState[section] !== undefined);
}

const OPTIONAL: Readonly<Record<string, (value: unknown) => boolean>> = {
  conversation_checkpoint: isCheckpoint,
  metadata: value => isObject(value) && (value.title === undefined || isText(value.title)),
  todos: value => Array.isArray(value)
    && value.every(entry => isObject(entry) && isText(entry.id) && isText(entry.task) && isText(entry.status)),
  additional_directories: value => Array.isArray(value) && value.every(isText),
  project_context: isObject,
  provider_state: isObject,
};

const sessionObject = objectWith<Record<string, unknown>>();

export function parseSession(contents: unknown): Session {
  const session = sessionObject(contents);
  for (const key of TEXTS) {
    if (!isText(session[key])) throw new Error(`"${key}" is not a text`);
  }
  if (Number.isNaN(Date.parse(session.updated_at as string))) throw new Error('"updated_at" is not a time');
  // Saving would take it for the new transcript, and drop the one that the file refers to.
  if (session.transcript !== undefined) throw new Error('"transcript" does not belong in it');
  for (const [key, isEntry] of Object.entries(LISTS)) {
    const entries = session[key];
    if (!Array.isArray(entries) || !entries.every(isEntry)) throw new Error(`"${key}" is not the list it should be`);
  }
  for (const [key, isValid] of Object.entries(OPTIONAL)) {
    if (session[key] !== undefined && !isValid(session[key])) throw new Error(`"${key}" is incomplete or damaged`);
  }
  return session as unknown as Session;
}
