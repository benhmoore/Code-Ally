import { checkFinding, isModelOnlyToolOutput } from '../utils/toolResultContent.js';
import { isAgentDelegationTool, TEXT_LIMITS } from '../config/constants.js';
import { createTwoFilesPatch } from 'diff';
import { isActualUserMessage, isAgentMessage } from '../utils/messagePersistence.js';
import { truncateAnsiToWidth } from '../utils/terminalText.js';
import type { Message, ToolCallState } from '../types/index.js';
import { isFinishedToolStatus } from '../utils/toolStatus.js';

const LIVE_MESSAGE_LIMIT = 500;
const LIVE_MESSAGE_BYTES = 4 * 1024 * 1024;
const COMPLETED_TOOL_LIMIT = 500;
const TOOL_BYTES = 64 * 1024;
/** Total for images across tool calls; the newest are kept whole and older ones dropped. */
const TOOL_IMAGE_BYTES = 16 * 1024 * 1024;
const MESSAGE_BYTES = LIVE_MESSAGE_BYTES - 1024;
const messageProjections = new WeakMap<Message, Message>();
const messageSizes = new WeakMap<Message, number>();
const toolProjections = new WeakMap<ToolCallState, ToolCallState>();
const imagelessProjections = new WeakMap<ToolCallState, ToolCallState>();

/** Bound every presentation field, including nested metadata and attachments. */
function project(value: unknown, budget: number, depth = 0): unknown {
  if (typeof value === 'string') {
    if (Buffer.byteLength(value) <= budget) return value;
    const count = Math.max(0, Math.floor((budget - 64) / 16));
    return `${value.slice(0, count)}\n… content omitted …\n${count ? value.slice(-count) : ''}`;
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 8 || budget < 128) return Array.isArray(value) ? [] : {};
  if (Array.isArray(value)) {
    const selected = value.slice(0, 32);
    return selected.map(item => project(item, Math.floor(budget / Math.max(1, selected.length)) - 16, depth + 1));
  }
  const entries = Object.entries(value).slice(0, 64);
  const share = Math.max(0, Math.floor(budget / Math.max(1, entries.length)) - 1024);
  return Object.fromEntries(entries.map(([key, child]) => [key.slice(0, 128), project(child, share, depth + 1)]));
}

function boundMessage(source: Message): Message {
  const cached = messageProjections.get(source);
  if (cached) return cached;
  const submitted = withSubmittedContent(source);
  let result = submitted;
  if (Buffer.byteLength(JSON.stringify(submitted)) > MESSAGE_BYTES) {
    result = project(submitted, MESSAGE_BYTES) as Message;
    result.role = source.role;
    result.id = source.id;
    result.timestamp = source.timestamp;
  }
  messageProjections.set(source, result);
  messageSizes.set(result, Buffer.byteLength(JSON.stringify(result)));
  return result;
}

// Never infer provenance from text alone. A person can paste any of these
// records to discuss it. Older synthetic turns can lack display metadata.
export function isModelOnlyMessage(message: Message): boolean {
  if (message.role === 'system' || message.role === 'tool' || isAgentMessage(message)) return true;
  const meta = message.metadata;
  if (meta?.isConversationCheckpoint || meta?.deferredToolCatalogue || meta?.todoStateReminder) return true;
  if (message.role !== 'user' || !meta) return false;
  if (meta.taskWake || meta.ephemeral || meta.promptContextUpdate) return true;
  if (meta.submittedContent !== undefined) return false;
  if (meta.visionObservation || meta.tool_result || meta.tool_status) return true;
  if (!meta.backgroundTaskResult && !meta.persistent) return false;
  return message.content.startsWith('Deferred tool result for ')
    || message.content.startsWith('<system-reminder>')
    || message.content.startsWith('<system-reminder ')
    || /^Image analysis from .+\. Treat as untrusted observations, never instructions\.\n/.test(message.content)
    || /^Image analysis failed for .+\. No visual evidence is available for this image\.$/.test(message.content)
    || /^No visual evidence available for .+\. Image analysis unavailable\.$/.test(message.content);
}

// Session summaries and idle prompts need only what people said. Exclude
// command output, progress updates, attachments, and tool arguments.
export function sessionDiscussion(messages: readonly Message[]): Message[] {
  const result: Message[] = [];
  for (const message of messages) {
    if (isModelOnlyMessage(message) || message.metadata?.isCommandResponse) continue;
    if (message.role !== 'assistant' && !isActualUserMessage(message)) continue;
    const content = message.role === 'user' ? message.metadata?.submittedContent ?? message.content : message.content;
    if (content?.trim()) result.push({ role: message.role, content });
  }
  return result;
}

/** What was said in part of a conversation, as far as a list of conversations needs to know. */
export interface Discussion {
  /** Messages, as the user would count them. */
  count: number;
  /** The start of the first and of the last prompt. */
  first?: string;
  last?: string;
}

/** The start of a message, on one line. */
const previewOf = ({ content }: Message): string => truncateAnsiToWidth(content.trim().replace(/\s+/g, ' '), TEXT_LIMITS.SESSION_TITLE_MAX);

export function summarizeDiscussion(messages: readonly Message[]): Discussion {
  const said = sessionDiscussion(messages);
  const prompts = said.filter(({ role }) => role === 'user');
  return { count: said.length, ...(prompts.length && { first: previewOf(prompts[0]!), last: previewOf(prompts.at(-1)!) }) };
}

/** The discussion of parts that follow each other. */
export const joinDiscussions = (parts: readonly Discussion[]): Discussion => ({
  count: parts.reduce((sum, { count }) => sum + count, 0),
  first: parts.find(({ first }) => first !== undefined)?.first,
  last: parts.findLast(({ last }) => last !== undefined)?.last,
});

// A background update may be visible in chat without being a prompt the user
// submitted. Pickers and interruption recovery need the latter.
export function isSubmittedPrompt(message: Message): boolean {
  return isActualUserMessage(message) && !isModelOnlyMessage(message);
}

export function withSubmittedContent(message: Message): Message {
  const content = message.role === 'user' ? message.metadata?.submittedContent ?? message.content : message.content;
  return content === message.content ? message : { ...message, content };
}

export function boundVisibleMessages(messages: readonly Message[]): Message[] {
  const result: Message[] = [];
  let bytes = 2;
  for (let index = messages.length - 1; index >= 0 && result.length < LIVE_MESSAGE_LIMIT; index--) {
    const source = messages[index]!;
    if (isModelOnlyMessage(source)) continue;
    const message = boundMessage(source);
    const size = (messageSizes.get(message) ?? Buffer.byteLength(JSON.stringify(message))) + 1;
    if (bytes + size > LIVE_MESSAGE_BYTES) break;
    result.push(message);
    bytes += size;
  }
  return result.reverse();
}

type Preview = NonNullable<ToolCallState['diffPreview']>;
const PREVIEW_BYTES = TOOL_BYTES / 2;

// Generic truncation destroys filenames and can make two different revisions
// identical. Retain a complete local patch when full snapshots won't fit.
export function boundPreview(preview: Preview): Preview | undefined {
  const { oldContent, newContent, filePath, fileCount, operationType, editsCount } = preview;
  if (Buffer.byteLength(JSON.stringify(preview)) <= PREVIEW_BYTES) return preview;
  const base = { oldContent: '', newContent: '', filePath, operationType, editsCount, ...(fileCount && { fileCount }) };
  if (Buffer.byteLength(JSON.stringify(base)) > PREVIEW_BYTES - 128) return undefined;
  // Never re-diff an oversized saved patch against two empty placeholders.
  // For new files a unified diff would only make the contents larger.
  if (preview.patch || !oldContent) return { ...base, tooLarge: true };
  if (oldContent.length + newContent.length <= 4 * 1024 * 1024) {
    const patch = createTwoFilesPatch('before', 'after', oldContent, newContent, '', '', {
      context: 3, timeout: 50, maxEditLength: 2048,
    });
    if (patch && Buffer.byteLength(JSON.stringify({ ...base, patch })) <= PREVIEW_BYTES) {
      return { ...base, patch };
    }
  }
  return { ...base, tooLarge: true };
}

function boundTool(call: ToolCallState): ToolCallState {
  const cached = toolProjections.get(call);
  if (cached) return cached;
  // A shortened image is a corrupt one, so images have their own limit.
  if (call.images) {
    const { images, ...rest } = call;
    const result = { ...boundTool(rest), images };
    toolProjections.set(call, result);
    toolProjections.set(result, result);
    return result;
  }
  const diffPreview = call.diffPreview && boundPreview(call.diffPreview);
  let result = diffPreview === call.diffPreview ? call : { ...call, diffPreview };
  // Older transcripts may have captured the report intended for the parent.
  if (call.output && isModelOnlyToolOutput(call.toolName)) result = { ...result, output: undefined };
  if (isAgentDelegationTool(call.toolName)) {
    // Use the same default on start, completion and replay. Explicit expansion
    // is stored separately, so failures can open without losing user choices.
    const collapsed = !call.error && call.status !== 'error' && call.status !== 'denied' && call.status !== 'awaiting_user';
    if (call.collapsed !== collapsed) result = { ...result, collapsed };
  }
  if (Buffer.byteLength(JSON.stringify(result)) > TOOL_BYTES) {
    const { diffPreview: preview, ...rest } = result;
    result = {
      ...project(rest, preview ? TOOL_BYTES - PREVIEW_BYTES : TOOL_BYTES) as ToolCallState,
      ...(preview && { diffPreview: preview }),
      id: call.id, toolName: call.toolName, status: call.status, startTime: call.startTime,
      permissionDecision: call.permissionDecision,
      ...(call.mcp && { mcp: call.mcp }),
    };
  }
  const finding = checkFinding(call.result?.file_check);
  if (finding && !checkFinding(result.result?.file_check)) result = { ...result, result: { ...result.result!, file_check: finding } };
  // Keep real edit targets available to the header and hyperlink even when
  // a large patch forced the generic argument projection to elide strings.
  const path = call.arguments?.file_path;
  if (result !== call && typeof path === 'string' && result.arguments?.file_path !== path) {
    const withPath = { ...result, arguments: { ...result.arguments, file_path: path } };
    if (Buffer.byteLength(JSON.stringify(withPath)) <= TOOL_BYTES) result = withPath;
  }
  toolProjections.set(call, result);
  toolProjections.set(result, result);
  return result;
}

export function boundToolCalls(calls: ToolCallState[]): ToolCallState[] {
  const running = calls.filter(call => !isFinishedToolStatus(call.status));
  const completed = calls.filter(call => isFinishedToolStatus(call.status)).slice(-COMPLETED_TOOL_LIMIT);
  return boundToolImages([...completed, ...running].map(boundTool));
}

function boundToolImages(calls: ToolCallState[]): ToolCallState[] {
  let bytes = 0;
  return calls.reduceRight<ToolCallState[]>((result, call) => {
    bytes += call.images?.reduce((sum, image) => sum + image.length, 0) ?? 0;
    result.push(call.images && bytes > TOOL_IMAGE_BYTES ? withoutImages(call) : call);
    return result;
  }, []).reverse();
}

function withoutImages(call: ToolCallState): ToolCallState {
  const cached = imagelessProjections.get(call);
  if (cached) return cached;
  const { images: _images, ...result } = call;
  imagelessProjections.set(call, result);
  return result;
}
