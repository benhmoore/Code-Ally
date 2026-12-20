import type { Message } from '../types/index.js';

// Provenance survives resume and compaction. Text that looks like a report
// is still ordinary chat when it came from a person.
export function isAgentMessage(message: Message): boolean {
  return message.role === 'user' && (!!message.metadata?.agentMessage || message.metadata?.source === 'agent');
}

/** Distinguish submitted user directions from harness messages using the user role. */
export function isActualUserMessage(message: Message): boolean {
  return message.role === 'user'
    && !isAgentMessage(message)
    && !message.metadata?.ephemeral
    && !message.metadata?.isConversationCheckpoint
    && !message.metadata?.isCommandResponse
    && !message.metadata?.deferredToolCatalogue
    && !message.metadata?.todoStateReminder
    && !message.metadata?.backgroundTaskResult;
}

/** Conversation lifetime is independent of a message's presentation role. */
export function isPersistentMessage(message: Message): boolean {
  return !message.metadata?.ephemeral
    && (message.role !== 'system' || message.metadata?.persistent === true);
}

/** Retain tool outcomes without retaining request-scoped payloads or attachments. */
export function persistentMessage(message: Message): Message | null {
  if (isPersistentMessage(message)) return message;
  if (!message.metadata?.ephemeral || message.role !== 'tool' || !message.tool_call_id) return null;
  return {
    id: message.id,
    timestamp: message.timestamp,
    role: 'tool',
    name: message.name,
    tool_call_id: message.tool_call_id,
    is_error: message.is_error,
    content: `[Tool Call ID: ${message.tool_call_id}]\nEphemeral tool output discarded; this call completed${message.is_error ? ' with an error' : ''}.`,
    metadata: { tool_status: message.metadata.tool_status, tool_permission: message.metadata.tool_permission },
  };
}

/**
 * The request-only half of an ephemeral tool result: its payload (text and
 * images) as a user turn, labelled with the call it answers. The provider
 * stream pairs the call with `persistentMessage(message)` instead, so the
 * payload is seen once and never enters persisted history.
 */
export function ephemeralToolPayload(message: Message): Message | null {
  if (message.role !== 'tool' || !message.metadata?.ephemeral || !message.tool_call_id) return null;
  return {
    role: 'user',
    timestamp: message.timestamp,
    content: `[Full output of tool call ${message.tool_call_id}]\n${message.content ?? ''}`,
    ...(message.images?.length ? { images: message.images } : {}),
    metadata: { ephemeral: true },
  };
}

export function persistentMessages(messages: readonly Message[]): Message[] {
  return messages.map(persistentMessage).filter((message): message is Message => message !== null);
}
