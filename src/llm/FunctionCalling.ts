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
