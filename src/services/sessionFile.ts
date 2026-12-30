/** What a session file has to hold, and of which kind the rest is. What is not known here is handed on as it is. */
import { emptySemanticCheckpoint } from '../agent/compaction/types.js';
import type { Session } from '../types/index.js';
import { isObject, objectWith } from '../utils/jsonFile.js';

const TEXTS = ['id', 'name', 'created_at', 'updated_at', 'working_dir'] as const;

const isText = (value: unknown): boolean => typeof value === 'string';
const isTexts = (value: unknown): boolean => Array.isArray(value) && value.every(isText);
const optionalText = (value: unknown): boolean => value === undefined || isText(value);

function isToolCall(call: unknown): boolean {
  if (!isObject(call) || !isText(call.id) || !isObject(call.function) || !isText(call.function.name)) return false;
  const args = call.function.arguments;
  if (typeof args !== 'string') return isObject(args);
  // Older providers encoded arguments as JSON text. Preserve the stored bytes
  // so archived segment hashes and provider replay still agree.
  try {
    return isObject(JSON.parse(args));
  } catch {
    return false;
  }
}

/** Shared by the active window, transcript tail, and archived segments. */
export function isSessionMessage(entry: unknown): boolean {
  return isObject(entry) && isText(entry.content)
    && (entry.role === 'user' || entry.role === 'assistant' || entry.role === 'system' || entry.role === 'tool')
    && optionalText(entry.id) && optionalText(entry.name) && optionalText(entry.thinking) && optionalText(entry.tool_call_id)
    && (entry.images === undefined || isTexts(entry.images))
    && (entry.metadata === undefined || (isObject(entry.metadata) && optionalText(entry.metadata.submittedContent)))
    && (entry.tool_calls === undefined || (Array.isArray(entry.tool_calls) && entry.tool_calls.every(isToolCall)));
}

function isProviderState(state: unknown): boolean {
  if (!isObject(state)) return false;
  if (state.kind === 'chat') return true;
  const pending = state.pendingAssistant;
  if (pending !== undefined && !(isObject(pending) && isText(pending.content) && isTexts(pending.toolCallIds))) return false;
  if (!isTexts(state.coveredMessageIds)) return false;
  return (state.kind === 'openai-responses' && Array.isArray(state.items))
    || (state.kind === 'anthropic-messages' && Array.isArray(state.messages)
      && (state.betas === undefined || isTexts(state.betas)));
}

const isCount = (value: unknown, least: number): boolean => Number.isSafeInteger(value) && value as number >= least;
/** The hash names the file that is read, and a list of sessions is told from the discussion alone. */
const isSegment = (entry: unknown): boolean =>
  isObject(entry) && isText(entry.hash) && /^[a-f0-9]{64}$/.test(entry.hash as string) && isCount(entry.message_count, 1)
  && isObject(entry.discussion) && isCount(entry.discussion.count, 0);

const LISTS: Readonly<Record<string, (entry: unknown) => boolean>> = {
  messages: isSessionMessage,
  transcript_segments: isSegment,
  transcript_tail: isSessionMessage,
};

/** The summary that a long conversation goes on from. A part that is missing would be a requirement lost unnoticed. */
function isCheckpoint(value: unknown): boolean {
  if (!isObject(value) || !isText(value.id)) return false;
  const { source, semanticState } = value;
  return isObject(source) && isTexts(source.messageIds)
    && (value.providerState === undefined || isProviderState(value.providerState))
    && (value.retainedMessageIds === undefined || isTexts(value.retainedMessageIds))
    && (value.replacementMessages === undefined || (Array.isArray(value.replacementMessages) && value.replacementMessages.every(isSessionMessage)))
    && isObject(semanticState)
    && Object.entries(emptySemanticCheckpoint()).every(([section, empty]) => {
      const entries = semanticState[section];
      if (empty === null) return entries === null || isFact(entries);
      return Array.isArray(entries) && entries.every(section === 'artifacts' ? isArtifact : isFact);
    });
}

function isFact(value: unknown): boolean {
  return isObject(value) && isText(value.text) && isTexts(value.sourceMessageIds)
    && optionalText(value.rationale) && optionalText(value.exactError);
}

function isArtifact(value: unknown): boolean {
  return isObject(value) && isText(value.path) && isText(value.reason)
    && isText(value.operation) && isTexts(value.sourceMessageIds);
}

const OPTIONAL: Readonly<Record<string, (value: unknown) => boolean>> = {
  conversation_checkpoint: isCheckpoint,
  metadata: value => isObject(value) && (value.title === undefined || isText(value.title)),
  todos: value => Array.isArray(value)
    && value.every(entry => isObject(entry) && isText(entry.id) && isText(entry.task) && isText(entry.status)),
  additional_directories: isTexts,
  project_context: isObject,
  provider_state: isProviderState,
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
