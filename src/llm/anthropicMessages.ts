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
  coveredMessageIds: string[];
  pendingAssistant?: PendingAssistant;
}

const CACHE_MARKER = { type: 'ephemeral' } as const;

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

  const systemText: string[] = [];
  const appended: WireMessage[] = [];
  let leading = true;

  for (const message of messages) {
    const ephemeral = Boolean(message.metadata?.ephemeral);
    if (message.role !== 'system') leading = false;
    if (message.role === 'system' && leading && !ephemeral) {
      if (message.content.trim()) systemText.push(message.content);
      continue;
    }
    if (ephemeral && !options.includeEphemeral) continue;
    if (message.id && covered.has(message.id)) continue;
    if (!ephemeral && pending && assistantMatches(message, pending)) {
      if (message.id) covered.add(message.id);
      pending = undefined;
      continue;
    }

    const converted = convert(message, message.role === 'system');
    if (!ephemeral && message.id) covered.add(message.id);
    if (!converted) continue;

    const last = appended.at(-1);
    // Merge only into messages produced in this call; persisted messages are never touched.
    if (converted.role === 'user' && last?.role === 'user') {
      last.content = toolResultsFirst([...last.content as WireBlock[], ...converted.blocks]);
    } else {
      appended.push({ role: converted.role, content: converted.blocks });
    }
  }

  return {
    ...(systemText.length ? { system: [textBlock(systemText.join('\n\n'))] } : {}),
    persisted: (state?.messages ?? []) as WireMessage[],
    appended,
    coveredMessageIds: [...covered],
    ...(pending ? { pendingAssistant: pending } : {}),
  };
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
 * persisted prefix (where the previous request ended, so a guaranteed read hit
 * however many blocks follow) and end of the request (written for the next one).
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

  for (const end of new Set([persistedCount, messages.length])) {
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

/** Wire history that would be replayed as-is: a trailing assistant `tool_use` still awaits its results. */
export function endsWithUnansweredToolUse(messages: readonly WireMessage[]): boolean {
  const last = messages.at(-1);
  return last?.role === 'assistant'
    && Array.isArray(last.content)
    && last.content.some(block => block.type === 'tool_use');
}
