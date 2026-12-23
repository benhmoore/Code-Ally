/**
 * Error handling and formatting utilities
 */

import type { ToolResult, ErrorType } from '../types/index.js';
import { ERROR_TRUNCATION } from '../config/toolDefaults.js';
import { redactSensitiveText } from './redaction.js';

/**
 * Format an unknown error value to a string message
 *
 * @param error - The error to format (can be Error, string, or any value)
 * @returns Formatted error message
 */
export function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** An error as text to show and to save, which a server or a command can have put a key into. */
export const describeError = (error: unknown): string => redactSensitiveText(formatError(error));

/**
 * Truncate an error message to prevent context waste from long stack traces or command output.
 * Keeps the beginning and end of the message with a truncation notice in between.
 */
function truncateErrorMessage(
  message: string,
  maxChars: number = ERROR_TRUNCATION.MAX_CHARS
): string {
  if (message.length <= maxChars) {
    return message;
  }
  const truncatedCount = message.length - ERROR_TRUNCATION.HEAD_CHARS - ERROR_TRUNCATION.TAIL_CHARS;
  return (
    message.slice(0, ERROR_TRUNCATION.HEAD_CHARS) +
    `\n[...${truncatedCount} chars truncated...]\n` +
    message.slice(-ERROR_TRUNCATION.TAIL_CHARS)
  );
}

/**
 * Create a structured error ToolResult with one canonical message and separate
 * tool/argument context.
 *
 * @param errorMessage - The error message
 * @param errorType - Type of error
 * @param toolName - Name of the tool that errored
 * @param parameters - Optional parameters that were passed
 * @returns Structured ToolResult with error_details
 */
export function createStructuredError(
  errorMessage: string | null | undefined,
  errorType: ErrorType,
  toolName: string | null | undefined,
  parameters?: Record<string, any>
): ToolResult {
  // Input validation: ensure non-empty errorMessage and toolName, then truncate if oversized
  const safeErrorMessage = truncateErrorMessage(errorMessage?.trim() || 'Unknown error');
  const safeToolName = toolName?.trim() || 'unknown_tool';

  // Sanitize parameters to prevent circular reference issues in storage
  const sanitizedParams = parameters && Object.keys(parameters).length > 0
    ? Object.fromEntries(
        Object.entries(parameters).map(([k, v]) => {
          try {
            JSON.stringify(v); // Test if serializable
            return [k, v];
          } catch {
            // Replace non-serializable values with placeholder
            return [k, '[non-serializable]'];
          }
        })
      )
    : undefined;

  return {
    success: false,
    error: safeErrorMessage,
    error_type: errorType,
    error_details: {
      tool_name: safeToolName,
      parameters: sanitizedParams,
    },
  };
}

/**
 * Check if an error is a file not found error
 *
 * @param error - The error to check
 * @returns True if the error is ENOENT
 */
export function isFileNotFoundError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/**
 * Check if an error is a permission error
 *
 * @param error - The error to check
 * @returns True if the error is EACCES or EPERM
 */
function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EACCES' || code === 'EPERM';
}

/**
 * Check if an error is a network error
 *
 * @param error - The error to check
 * @returns True if the error indicates network failure
 */
function isNetworkError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'ENOTFOUND';
}

export const NO_ANSWER = 'no answer in time';

const CONNECTION_PROBLEMS: Readonly<Record<string, string>> = {
  ECONNREFUSED: 'connection refused',
  ECONNRESET: 'the connection was closed',
  UND_ERR_SOCKET: 'the connection was closed',
  ENOTFOUND: 'no such host',
  EAI_AGAIN: 'no such host',
  EHOSTUNREACH: 'the host is unreachable',
  ENETUNREACH: 'the network is unreachable',
  ETIMEDOUT: NO_ANSWER,
  UND_ERR_CONNECT_TIMEOUT: NO_ANSWER,
};

/** An error and what caused it, from the outside in. */
export function causesOf(error: unknown): Error[] {
  const causes = new Set<Error>();
  for (let current = error; current instanceof Error && !causes.has(current); current = current.cause) causes.add(current);
  return [...causes];
}

/** Why a request got no answer. `fetch` only says that it failed, and has the reason further in. */
export function connectionProblem(error: unknown): string {
  const causes = causesOf(error);
  for (const cause of causes) {
    if (cause.name === 'TimeoutError' || cause.name === 'APIConnectionTimeoutError') return NO_ANSWER;
    const known = CONNECTION_PROBLEMS[(cause as NodeJS.ErrnoException).code ?? ''];
    if (known) return known;
  }
  return formatError(causes.at(-1) ?? error);
}

/**
 * Telemetry-safe error info — contains only categories and errno codes,
 * never file paths, command text, or user content.
 */
export interface SafeErrorInfo {
  /** High-level error category */
  category: string;
  /** Node.js errno code if available (e.g., 'ENOENT', 'EACCES') */
  errno?: string;
  /** Tool name (safe — it's from a known set) */
  toolName: string;
  /** ErrorType from the structured error system */
  errorType: ErrorType;
}

/**
 * Classify a tool error into telemetry-safe categories.
 * Extracts only safe metadata (errno codes, category names) for logging
 * without leaking file paths or user content.
 */
export function classifyToolError(error: unknown, toolName: string): SafeErrorInfo {
  const errno = (error as NodeJS.ErrnoException).code;

  if (isFileNotFoundError(error)) {
    return { category: 'file_not_found', errno, toolName, errorType: 'file_error' };
  }
  if (isPermissionError(error)) {
    return { category: 'permission_denied', errno, toolName, errorType: 'permission_error' };
  }
  if (isNetworkError(error)) {
    return { category: 'network_error', errno, toolName, errorType: 'system_error' };
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return { category: 'interrupted', toolName, errorType: 'interrupted' };
  }
  if (errno === 'ETIMEDOUT' || (error instanceof Error && error.message.includes('timeout'))) {
    return { category: 'timeout', errno, toolName, errorType: 'timeout_error' };
  }

  // Generic fallback — use error constructor name if safe, otherwise 'unknown'
  const errorName = error instanceof Error ? error.constructor.name : 'unknown';
  return { category: errorName, errno, toolName, errorType: 'system_error' };
}
