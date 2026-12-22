/**
 * FunctionCalling - Utilities for function calling / tool use
 *
 * Provides utilities for:
 * - Converting tool schemas to function definitions
 * - Parsing tool call responses
 * - Validating function arguments
 *
 * Supports the OpenAI function calling format used by Ollama.
 */

import { TEXT_LIMITS } from '../config/constants.js';
import { logger } from '../services/Logger.js';
import { renderToolResult } from '../utils/toolResultContent.js';
import type { MessageMetadata } from '../types/index.js';

/**
 * Parse tool call arguments from string or object
 *
 * Handles both JSON strings and objects gracefully.
 *
 * @param args - Arguments (string or object)
 * @returns Parsed arguments object
 */
export function parseToolCallArguments(args: string | Record<string, any>): Record<string, any> {
  if (typeof args === 'string') {
    try {
      return JSON.parse(args);
    } catch (error) {
      logger.warn('Failed to parse tool call arguments:', error);
      logger.warn('Invalid JSON string:', args.substring(0, TEXT_LIMITS.MESSAGE_PREVIEW_MAX) + (args.length > TEXT_LIMITS.MESSAGE_PREVIEW_MAX ? '...' : ''));
      return {};
    }
  }

  return args || {};
}

/**
 * Extract tool name and arguments from a tool call
 *
 * @param toolCall - Tool call object
 * @returns Tool name and parsed arguments
 */
export function extractToolCallData(toolCall: any): {
  name: string;
  arguments: Record<string, any>;
  id: string;
} {
  const functionObj = toolCall.function || {};

  return {
    name: functionObj.name || '',
    arguments: parseToolCallArguments(functionObj.arguments || {}),
    id: toolCall.id || `call-${Date.now()}`,
  };
}

/**
 * Mark failed output so the model can tell it from successful output. This is
 * the only error signal for Ollama models, which have no protocol-level flag.
 */
export function wrapToolError(content: string, errorType?: string): string {
  const typeAttr = errorType ? ` type="${errorType}"` : '';
  return `<error${typeAttr}>\n${content}\n</error>`;
}

/**
 * Create a standardized tool result message
 *
 * @param toolCallId - ID of the tool call
 * @param toolName - Name of the tool
 * @param result - Result data
 * @returns Message object for conversation history
 */
export function createToolResultMessage(
  toolCallId: string,
  toolName: string,
  result: any,
  isError?: boolean,
  errorType?: string
): {
  role: 'tool';
  tool_call_id: string;
  name: string;
  content: string;
  is_error?: boolean;
  images?: string[];
  metadata?: MessageMetadata;
  timestamp?: number;
} {
  // Pre-serialized strings have already crossed the model-wire boundary in the
  // orchestrator. Objects cross it here.
  let content = typeof result === 'string'
    ? result
    : renderToolResult(result);

  if (isError) content = wrapToolError(content, errorType);

  // Prepend tool call ID to content so model can reference it with cleanup-call
  // (outside error tags — it's metadata, not error content)
  content = `[Tool Call ID: ${toolCallId}]\n${content}`;

  return {
    role: 'tool',
    tool_call_id: toolCallId,
    name: toolName,
    content,
    ...(isError ? { is_error: true } : {}),
  };
}

/**
 * Check if a message contains tool calls
 *
 * @param message - Message to check
 * @returns True if message has tool calls
 */
export function hasToolCalls(message: any): boolean {
  return Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
}

/**
 * Check if a tool call is valid
 *
 * @param toolCall - Tool call to validate
 * @returns True if valid
 */
export function isValidToolCall(toolCall: any): boolean {
  if (!toolCall || typeof toolCall !== 'object') {
    return false;
  }

  if (!toolCall.id) {
    return false;
  }

  if (toolCall.type !== 'function') {
    return false;
  }

  if (!toolCall.function || typeof toolCall.function !== 'object') {
    return false;
  }

  if (!toolCall.function.name || typeof toolCall.function.name !== 'string') {
    return false;
  }

  return true;
}
