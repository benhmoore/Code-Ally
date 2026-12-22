/**
 * Pure conversion between Ally's messages and Anthropic Messages API wire shapes.
 *
 * The provider stream is the canonical history: `providerState.messages` holds
 * the wire messages exactly as sent and received, and a request is that stream
 * plus whatever Ally messages it has not covered yet. Nothing here mutates an
 * input; the append-only property is what keeps signed thinking blocks bound to
 * an unchanged prefix and the prompt cache matching.
 */

import type { FunctionDefinition, Message, ToolCall } from '../types/index.js';
import type { ProviderCheckpointState } from '../agent/compaction/types.js';
import { createSystemReminder } from '../utils/messageUtils.js';
import { ephemeralToolPayload, persistentMessage } from '../utils/messagePersistence.js';
import { parseToolCallArguments } from './FunctionCalling.js';
import { prepareMessageImages, withoutRoutedImages } from './messageImages.js';

import type * as Wire from '@anthropic-ai/sdk/resources/beta/messages/messages';
export type WireMessage = Wire.BetaMessageParam;
export type WireBlock = Wire.BetaContentBlockParam;
export type WireTool = Wire.BetaTool;

/** A response content block as persisted: plain JSON, fields exactly as returned. */
export type JsonBlock = { type: string } & Record<string, unknown>;

export interface PendingAssistant {
  content: string;
  toolCallIds: string[];
}

export interface PrepareOptions {
  /** Cached or discovered image capability; false replaces attachments with a notice. */
  supportsImages?: boolean;
  /**
   * Request-only reminders ride along on ordinary sends and are persisted with
   * them. Compaction summarizes durable history only, so it excludes them.
   */
  includeEphemeral: boolean;
}

export interface PreparedConversation {
  system?: Wire.BetaTextBlockParam[];
  /** `providerState.messages`, untouched. */
  persisted: WireMessage[];
  /** Wire messages converted from Ally messages the stream has not covered. */
  appended: WireMessage[];
  /**
   * Request-only user content (uncached suffixes and ephemeral tool payloads). It
   * rides on this request after `appended` and is never persisted: the stream
   * keeps only the paired receipt of each ephemeral result.
   */
  tail: WireBlock[];
  lastDynamicContext?: string;
  coveredMessageIds: string[];
  pendingAssistant?: PendingAssistant;
}

const CACHE_MARKER = { type: 'ephemeral' } as const;

const UNANSWERED_TOOL_RESULT = 'Tool call was interrupted; no result was recorded.';

/** Thinking is bound to its position in the stream and cannot carry a cache marker. */
const UNCACHEABLE_BLOCK_TYPES = new Set(['thinking', 'redacted_thinking', 'fallback']);

const MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

type ImageMediaType = Wire.BetaBase64ImageSource['media_type'];

/** Sniff the container from the first bytes; Ally stores attachments as bare base64. */
function sniffMediaType(base64: string): ImageMediaType {
  const head = Buffer.from(base64.slice(0, 16), 'base64');
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }
  return 'image/png';
}

export function imageBlock(image: string): Wire.BetaImageBlockParam {
  const dataUrl = /^data:([^;,]*)[^,]*,(.*)$/s.exec(image);
  const data = dataUrl ? dataUrl[2]! : image;
  const declared = dataUrl?.[1];
  const media_type = declared && MEDIA_TYPES.has(declared) ? declared as ImageMediaType : sniffMediaType(data);
  return { type: 'image', source: { type: 'base64', media_type, data } };
}

function assistantMatches(message: Message, pending: PendingAssistant): boolean {
  if (message.role !== 'assistant') return false;
  const ids = (message.tool_calls ?? []).map(call => call.id);
  return message.content === pending.content
    && ids.length === pending.toolCallIds.length
    && ids.every((id, index) => id === pending.toolCallIds[index]);
}

function textBlock(text: string): Wire.BetaTextBlockParam {
  return { type: 'text', text };
}

function toolUseBlock(call: ToolCall): Wire.BetaToolUseBlockParam {
  return {
    type: 'tool_use',
    id: call.id,
    name: call.function.name,
    input: parseToolCallArguments(call.function.arguments),
  };
}

function toolResultBlock(message: Message): Wire.BetaToolResultBlockParam {
  const content = message.content ?? '';
  return {
    type: 'tool_result',
    tool_use_id: message.tool_call_id ?? '',
    // Anthropic accepts images inside the result itself, so they stay attached to their call.
    content: message.images?.length
      ? [...(content ? [textBlock(content)] : []), ...message.images.map(imageBlock)]
      : content,
    ...(message.is_error ? { is_error: true } : {}),
  };
}

/** `tool_result` blocks must lead a user message that answers tool calls. */
function toolResultsFirst(blocks: WireBlock[]): WireBlock[] {
  return [
    ...blocks.filter(block => block.type === 'tool_result'),
    ...blocks.filter(block => block.type !== 'tool_result'),
  ];
}

/**
 * Join separate Ally messages into one user turn. The model reads adjacent text
 * blocks as continuous text, so without a break one message runs into the next.
 * Only `added` is changed: earlier blocks may already be part of a sent prefix.
 */
function joinTurn(blocks: readonly WireBlock[], added: readonly WireBlock[]): WireBlock[] {
  const joined = [...blocks];
  for (const block of added) {
    const previous = joined.at(-1);
    joined.push(block.type === 'text' && previous?.type === 'text' && !/\n\n$/.test(previous.text) && !block.text.startsWith('\n\n')
      ? { ...block, text: '\n\n' + block.text }
      : block);
  }
  return joined;
}

function blocksOf(message: WireMessage): Array<{ type: string; id?: string; tool_use_id?: string }> {
  return Array.isArray(message.content) ? message.content as Array<{ type: string; id?: string; tool_use_id?: string }> : [];
}

/**
 * Tool calls of the stream's last assistant message that no later message has
 * answered yet. Anthropic only accepts a `tool_result` in the user turn right
 * after its `tool_use`, so these are the only results the next append may carry.
 */
function openToolUses(stream: readonly WireMessage[] | undefined): Set<string> {
  const open = new Set<string>();
  if (!stream) return open;
  const lastAssistant = stream.findLastIndex(message => message.role === 'assistant');
  if (lastAssistant < 0) return open;
  for (const block of blocksOf(stream[lastAssistant]!)) {
    if (block.type === 'tool_use' && block.id) open.add(block.id);
  }
  for (const message of stream.slice(lastAssistant + 1)) {
    for (const block of blocksOf(message)) {
      if (block.type === 'tool_result' && block.tool_use_id) open.delete(block.tool_use_id);
    }
  }
  return open;
}

/** Ally message → wire blocks for the role it will be sent as; undefined when it carries nothing. */
function convert(message: Message, asSystemReminder: boolean): { role: 'user' | 'assistant'; blocks: WireBlock[] } | undefined {
  if (message.role === 'tool') {
    return { role: 'user', blocks: [toolResultBlock(message)] };
  }
  if (message.role === 'assistant') {
    if (message.metadata?.isError) return undefined;
    const blocks: WireBlock[] = [
      ...(message.content.trim() ? [textBlock(message.content)] : []),
      ...(message.tool_calls ?? []).map(toolUseBlock),
    ];
    // Ally never holds signed thinking, so no thinking blocks are emitted for re-sent turns.
    return blocks.length ? { role: 'assistant', blocks } : undefined;
  }
  const blocks: WireBlock[] = [
    ...(message.content.trim() ? [textBlock(message.content)] : []),
    ...(asSystemReminder ? [] : (message.images ?? []).map(imageBlock)),
  ];
  return blocks.length ? { role: 'user', blocks } : undefined;
}

/**
 * Split Ally's window into the top-level system prompt and the wire messages
 * the persisted stream does not already contain.
 *
 * Only leading durable system messages become `system`; every later system
 * message is already `<system-reminder>`-style text and rides as user content,
 * because mid-conversation system roles are not generally available. Ephemeral
 * reminders are converted and, unlike other providers, persisted by the caller:
 * Ally deletes them between requests, so dropping them from the stream would
 * rewrite the prefix.
 */
export function prepareConversation(
  allyMessages: readonly Message[],
  providerState: ProviderCheckpointState | undefined,
  options: PrepareOptions,
): PreparedConversation {
  // Tool images stay on their tool message; only the text-only fallback needs the shared rewrite.
  const messages = options.supportsImages === false
    ? prepareMessageImages(allyMessages, false)
    : withoutRoutedImages(allyMessages);
  const state = providerState?.kind === 'anthropic-messages' ? providerState : undefined;
  // Only ids in the active window matter; the stream already holds older history.
  const activeIds = new Set(messages.map(message => message.id).filter((id): id is string => Boolean(id)));
  const covered = new Set((state?.coveredMessageIds ?? []).filter(id => activeIds.has(id)));
  let pending = state?.pendingAssistant;
  let lastDynamicContext = state?.lastDynamicContext;
  // Results are appended only while their call is open, and each call is answered
  // once: a re-sent, duplicated or displaced result would be rejected as orphaned.
  let open = openToolUses(state?.messages as WireMessage[] | undefined);

  const systemText: string[] = [];
  const appended: WireMessage[] = [];
  const tail: WireBlock[] = [];
  let leading = true;

  // Only a contiguous suffix may move outside the reusable stream. A hint
  // earlier in history must never reorder the conversation.
  const lastPersistent = messages.findLastIndex(m => m.role !== 'user' || !m.metadata?.uncachedTail);
  for (const [index, message] of messages.entries()) {
    if (index > lastPersistent) {
      if (options.includeEphemeral) tail.push(...convert(message, false)?.blocks ?? []);
      continue;
    }
    const ephemeral = Boolean(message.metadata?.ephemeral);
    // An ephemeral tool result is still the answer to its call. Its receipt is
    // the persisted, covered answer (Ally swaps the message for the same receipt
    // after the request), so the pairing never depends on the payload; the
    // payload itself rides once in the request-only tail.
    const isToolResult = message.role === 'tool';
    const ephemeralResult = ephemeral && isToolResult;
    if (message.role !== 'system') leading = false;
    if (message.role === 'system' && leading && !ephemeral) {
      if (message.content.trim()) systemText.push(message.content);
      continue;
    }
    if (ephemeral && !isToolResult && !options.includeEphemeral) continue;
    if (message.id && covered.has(message.id)) continue;
    if (!ephemeral && pending && assistantMatches(message, pending)) {
      if (message.id) covered.add(message.id);
      pending = undefined;
      continue;
    }

    // Never edit a prior signed prefix. Omit only a repeated snapshot,
    // preserving one-shot tool guidance even when the task list is unchanged.
    const reminder = ephemeral && message.role === 'system' ? message.metadata?.dynamicReminder : undefined;
    let receipt = ephemeralResult ? persistentMessage(message) : message;
    if (reminder) {
      if (reminder.context === lastDynamicContext) {
        if (!reminder.guidance) continue;
        receipt = createSystemReminder(reminder.guidance);
      }
      lastDynamicContext = reminder.context;
    }
    const converted = receipt ? convert(receipt, message.role === 'system') : undefined;
    if ((!ephemeral || isToolResult) && message.id) covered.add(message.id);
    if (!converted) continue;
    if (isToolResult) {
      const callId = message.tool_call_id ?? '';
      if (!open.has(callId)) continue;
      open.delete(callId);
      const payload = ephemeralResult && options.includeEphemeral ? ephemeralToolPayload(message) : null;
      // Images were kept on the tool message (or replaced by a notice when the
      // model is text-only), so they travel in the tail with their payload.
      if (payload) tail.push(...convert(payload, false)?.blocks ?? []);
    } else if (converted.role === 'assistant') {
      // Calls the conversation never answered before the next assistant turn
      // (an interrupted round, a rebuild after a pairing rejection) would make
      // the request invalid; answer them where the API requires, right after.
      if (open.size) {
        const missing = [...open].map((id): WireBlock => ({
          type: 'tool_result', tool_use_id: id, content: UNANSWERED_TOOL_RESULT, is_error: true,
        }));
        const previous = appended.at(-1);
        if (previous?.role === 'user') {
          previous.content = toolResultsFirst([...previous.content as WireBlock[], ...missing]);
        } else {
          appended.push({ role: 'user', content: missing });
        }
      }
      open = new Set((message.tool_calls ?? []).map(call => call.id));
    }

    const last = appended.at(-1);
    // Merge only into messages produced in this call; persisted messages are never touched.
    if (converted.role === 'user' && last?.role === 'user') {
      last.content = joinTurn([], toolResultsFirst([...last.content as WireBlock[], ...converted.blocks]));
    } else {
      appended.push({ role: converted.role, content: converted.blocks });
    }
  }

  // Consecutive user messages are one turn to the API, so the sent stream's last text needs the same break.
  const sent = state?.messages.at(-1) as WireMessage | undefined;
  const next = appended[0];
  if (sent?.role === 'user' && next?.role === 'user') {
    const before = typeof sent.content === 'string' ? textBlock(sent.content) : sent.content.at(-1);
    if (before) next.content = joinTurn([before], next.content as WireBlock[]).slice(1);
  }

  return {
    ...(systemText.length ? { system: [textBlock(systemText.join('\n\n'))] } : {}),
    persisted: (state?.messages ?? []) as WireMessage[],
    appended,
    tail,
    coveredMessageIds: [...covered],
    lastDynamicContext,
    ...(pending ? { pendingAssistant: pending } : {}),
  };
}

/**
 * The request's messages: the stream (already cache-marked) with the
 * request-only tail joined to its final user turn, or as a new user turn when
 * the stream ends with the assistant. Copies; the stream is never touched.
 */
export function withEphemeralTail(messages: readonly WireMessage[], tail: readonly WireBlock[]): WireMessage[] {
  if (!tail.length) return [...messages];
  const last = messages.at(-1);
  if (last?.role !== 'user') return [...messages, { role: 'user', content: joinTurn([], tail) }];
  const content: WireBlock[] = typeof last.content === 'string'
    ? [textBlock(last.content)]
    : [...last.content];
  return [...messages.slice(0, -1), { ...last, content: joinTurn(content, tail) }];
}

/** Everything a request sends, without cache markers (token counting). */
export function requestMessages(prepared: PreparedConversation): WireMessage[] {
  return withEphemeralTail([...prepared.persisted, ...prepared.appended], prepared.tail);
}

/** Tool definitions in name order: the tool set is part of the cached and thinking-bound prefix. */
export function toolDefinitions(functions: readonly FunctionDefinition[] | undefined): WireTool[] {
  return (functions ?? [])
    .map((tool): WireTool => ({
      name: tool.function.name,
      description: tool.function.description,
      input_schema: tool.function.parameters,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function isCacheable(block: unknown): boolean {
  const candidate = block as { type?: string; text?: string };
  if (UNCACHEABLE_BLOCK_TYPES.has(candidate.type ?? '')) return false;
  return !(candidate.type === 'text' && !candidate.text);
}

function lastCacheable(messages: readonly WireMessage[], end: number): { message: number; block: number } | undefined {
  for (let message = end - 1; message >= 0; message--) {
    const content = messages[message]!.content;
    if (!Array.isArray(content)) continue;
    for (let block = content.length - 1; block >= 0; block--) {
      if (isCacheable(content[block])) return { message, block };
    }
  }
  return undefined;
}

/**
 * Add the prompt-cache breakpoints to a deep copy: end of system, end of the
 * previous input (before the generated reply) and end of the request (written for the next one).
 * Persisted history never carries markers.
 */
export function withCacheBreakpoints(
  system: readonly Wire.BetaTextBlockParam[] | undefined,
  messages: readonly WireMessage[],
  persistedCount: number,
): { system?: Wire.BetaTextBlockParam[]; messages: WireMessage[] } {
  const marked = structuredClone(messages) as WireMessage[];
  const markedSystem = system ? structuredClone(system) as Wire.BetaTextBlockParam[] : undefined;
  const lastSystem = markedSystem?.at(-1);
  if (lastSystem) lastSystem.cache_control = CACHE_MARKER;

  // A persisted assistant reply was generated *after* the preceding cache write.
  // Point directly at that write even when the reply spans 20+ blocks.
  const previousEnd = messages[persistedCount - 1]?.role === 'assistant' ? persistedCount - 1 : persistedCount;
  for (const end of new Set([previousEnd, messages.length])) {
    const at = lastCacheable(marked, end);
    if (at) (marked[at.message]!.content as Array<{ cache_control?: unknown }>)[at.block]!.cache_control = CACHE_MARKER;
  }
  return { ...(markedSystem ? { system: markedSystem } : {}), messages: marked };
}

/**
 * Normalize SDK response blocks to plain JSON and apply the server-side-fallback
 * echo rule: blocks produced before the turn's final `fallback` block belong to a
 * refused attempt, and echoing its thinking or tool calls is rejected. All other
 * blocks are kept exactly as returned.
 */
export function persistableContent(content: readonly unknown[]): JsonBlock[] {
  const blocks = JSON.parse(JSON.stringify(content)) as JsonBlock[];
  const fallbackAt = blocks.map(block => block.type).lastIndexOf('fallback');
  if (fallbackAt < 0) return blocks;

  const answered = new Set(blocks.slice(0, fallbackAt).map(block => block.tool_use_id));
  return blocks.filter((block, index) => {
    if (index >= fallbackAt) return true;
    if (block.type === 'thinking' || block.type === 'redacted_thinking' || block.type === 'tool_use') return false;
    return !(block.type === 'server_tool_use' && !answered.has(block.id));
  });
}

export interface ExtractedResponse {
  text: string;
  /** Summarized thinking, newline-joined. */
  thinking: string;
  toolCalls: ToolCall[];
}

export function extractResponse(content: readonly JsonBlock[]): ExtractedResponse {
  const text: string[] = [];
  const thinking: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      text.push(block.text);
    } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
      thinking.push(block.thinking);
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: String(block.id),
        type: 'function',
        function: {
          name: String(block.name),
          arguments: parseToolCallArguments(block.input as Record<string, unknown>),
        },
      });
    }
  }
  return { text: text.join(''), thinking: thinking.join('\n'), toolCalls };
}

/**
 * A 400 saying the request breaks the tool_use/tool_result pairing rule, e.g.
 * "unexpected `tool_use_id` found in `tool_result` blocks" or "`tool_use` ids were
 * found without `tool_result` blocks immediately after".
 */
export function isToolPairingRejection(error: unknown): boolean {
  const message = String((error as { message?: unknown })?.message ?? error);
  return /tool_use_id/.test(message) && /tool_result/.test(message)
    || /tool_use/.test(message) && /without `?tool_result`?/.test(message)
    || /tool_result/.test(message) && /corresponding `?tool_use`?/.test(message);
}

/** Wire history that would be replayed as-is: a trailing assistant `tool_use` still awaits its results. */
export function endsWithUnansweredToolUse(messages: readonly WireMessage[]): boolean {
  const last = messages.at(-1);
  return last?.role === 'assistant'
    && Array.isArray(last.content)
    && last.content.some(block => block.type === 'tool_use');
}
