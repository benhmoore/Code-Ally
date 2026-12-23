import { boundPreview, isModelOnlyMessage } from './conversationBounds.js';
import { editTargets } from '../utils/editTargets.js';
import { toolEndStatus } from '../utils/toolStatus.js';
import type { CallTask, Message, TaskEnd, ToolCallAnnotation, ToolCallState } from '../types/index.js';
import type { BackgroundTask } from './BackgroundTaskRegistry.js';
import type { ToolManager } from '../tools/ToolManager.js';
import { marksOf } from '../utils/conversationMarks.js';
import { resolveDisplayContent } from '../utils/toolResultContent.js';

/** Merge replayed and live annotations without depending on a mounted row. */
export function mergeToolAnnotations(...groups: ReadonlyArray<readonly ToolCallAnnotation[] | undefined>): ToolCallAnnotation[] {
  const merged: ToolCallAnnotation[] = [];
  for (const group of groups) for (const entry of group ?? []) {
    if (!entry.message.trim() || merged.some(previous =>
      (entry.id !== undefined && previous.id === entry.id)
      || (Math.abs(previous.timestamp - entry.timestamp) < 100 && previous.message === entry.message))) continue;
    merged.push(entry);
  }
  return merged.sort((left, right) => left.timestamp - right.timestamp);
}

/** How the work ended that calls left running, by the call. */
export function taskEndsIn(messages: readonly Message[]): Map<string, TaskEnd> {
  return new Map(messages.flatMap(message => marksOf(message).flatMap(mark => {
    if (mark.kind !== 'task') return [];
    const { kind: _kind, callId, ...end } = mark;
    return [[callId, end] as const];
  })));
}

/** The calls once the work that one of them left running has ended. */
export const withTaskEnd = (calls: readonly ToolCallState[], callId: string, end: TaskEnd): ToolCallState[] =>
  calls.map(call => call.id === callId && call.task ? { ...call, task: { ...call.task, ...end, awaitingUser: undefined } } : call);

/** Work that nobody saw end, and that this process does not know, ended with the process that ran it. */
function taskState(id: string, end: TaskEnd | undefined, known: BackgroundTask | undefined): CallTask {
  if (end) return { id, ...end };
  if (!known) return { id, status: 'interrupted' };
  return { id, status: known.status, ...(known.endTime && { endTime: known.endTime }), ...(known.error && { error: known.error }) };
}

/**
 * Reconstruct ToolCallState objects from message history
 *
 * When loading a session from disk, we have messages with tool_calls and tool results,
 * but we don't have the ToolCallState objects that are needed for proper UI rendering.
 * This function reconstructs those states from the message history.
 *
 * Tool context data is stored in two places:
 * - Assistant messages: parentId, thinking, thinkingDuration (in metadata.tool_context)
 * - Tool result messages: executionStartTime, agentModel, target (in metadata.tool_context)
 *
 * @param messages - Array of messages from the session
 * @param serviceRegistry - Service registry to look up tool definitions
 * @param findTask - Looks up background work of this process, which may still run
 * @returns Array of reconstructed ToolCallState objects
 */
export function reconstructToolCallsFromMessages(
  messages: Message[],
  serviceRegistry: { get: (name: 'tool_manager') => ToolManager | null | undefined },
  findTask?: (id: string) => BackgroundTask | undefined,
): ToolCallState[] {
  const toolCalls: ToolCallState[] = [];
  const interjections = new Map<string, ToolCallAnnotation[]>();
  const taskEnds = taskEndsIn(messages);
  const toolResultsMap = new Map<string, {
    output: string;
    error?: string;
    isError: boolean;
    timestamp?: number;
    metadata?: Message['metadata'];
    images?: string[];
  }>();

  // Get ToolManager to look up tool visibility
  const toolManager = serviceRegistry.get('tool_manager');

  // First pass: collect all tool results.
  // Output is read from the persisted DISPLAY payload (metadata.tool_result),
  // never from msg.content — that field holds the LLM wire format
  // ([Tool Call ID]\n<JSON> / <error> wrappers) and must not reach the UI.
  messages.forEach(msg => {
    if (msg.role === 'user' && !isModelOnlyMessage(msg) && msg.metadata?.isInterjection && msg.metadata.parentId) {
      const parent = msg.metadata.parentId;
      interjections.set(parent, mergeToolAnnotations(interjections.get(parent), [{
        id: msg.id, message: msg.metadata.submittedContent ?? msg.content, timestamp: msg.timestamp ?? 0,
      }]));
    }
    if (msg.metadata?.backgroundTaskResult && msg.metadata.tool_result) {
      for (const [id, display] of Object.entries(msg.metadata.tool_result)) {
        const prior = toolResultsMap.get(id);
        toolResultsMap.set(id, {
          output: resolveDisplayContent(display), error: display.error,
          isError: msg.metadata.tool_status?.[id] === 'error', timestamp: msg.timestamp,
          metadata: { ...prior?.metadata, ...msg.metadata },
          images: msg.images,
        });
      }
    }
    if (msg.role === 'tool' && msg.tool_call_id) {
      const display = msg.metadata?.tool_result?.[msg.tool_call_id];
      toolResultsMap.set(msg.tool_call_id, {
        output: resolveDisplayContent(display),
        error: display?.error,
        // `is_error` is the protocol-level source of truth and is present even
        // on recovery results created before display metadata existed.
        isError: msg.is_error === true,
        timestamp: msg.timestamp,
        metadata: msg.metadata,
        images: msg.images,
      });
    }
  });

  // Second pass: reconstruct tool call states from assistant messages
  messages.forEach(msg => {
    if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
      const baseTimestamp = msg.timestamp || Date.now();

      msg.tool_calls.forEach((tc, index) => {
        const result = toolResultsMap.get(tc.id);
        const hasDisplayError = typeof result?.error === 'string'
          ? result.error.length > 0
          : result?.error != null;
        const hasError = result?.isError === true || hasDisplayError;

        // Parse arguments if they're a string
        let parsedArgs: any;
        try {
          parsedArgs = typeof tc.function.arguments === 'string'
            ? JSON.parse(tc.function.arguments)
            : tc.function.arguments;
        } catch {
          parsedArgs = tc.function.arguments;
        }

        // Stored visibility wins: the tool may have changed since.
        const tool = toolManager?.getTool(tc.function.name);
        const visibleInChat = msg.metadata?.tool_visibility?.[tc.id] ?? tool?.visibleInChat ?? true;
        let status: ToolCallState['status'] = result ? 'success' : 'pending';

        // Try to get status from stored metadata (prefer tool result message metadata over assistant message)
        // Tool result message metadata is more accurate as it's set at execution time
        const errorType = result?.metadata?.tool_result?.[tc.id]?.error_type;
        // A permission receipt contains display text in the error field. Its
        // structured reason takes precedence over legacy binary failure flags.
        if (errorType) {
          status = toolEndStatus(false, errorType);
        } else if (result?.isError === true) {
          status = 'error';
        } else if (result) {
          status = result.metadata?.tool_status?.[tc.id] ?? (hasError ? 'error' : 'success');
        }

        // Merge tool_context from both assistant message and tool result message
        // Assistant message contains: parentId, thinking, thinkingDuration
        // Tool result message contains: executionStartTime, agentModel, target
        const assistantToolContext = msg.metadata?.tool_context?.[tc.id];
        const resultToolContext = result?.metadata?.tool_context?.[tc.id];

        // Extract context data from both sources
        const parentId = assistantToolContext?.parentId;
        const thinking = assistantToolContext?.thinking;
        const thinkingDuration = assistantToolContext?.thinkingDuration;
        const executionStartTime = resultToolContext?.executionStartTime;
        const agentModel = resultToolContext?.agentModel;
        const target = resultToolContext?.target;

        // Calculate thinking timing if we have thinking content
        let thinkingStartTime: number | undefined;
        let thinkingEndTime: number | undefined;
        if (thinking) {
          // If we have thinking duration, calculate timing based on message timestamp
          if (thinkingDuration !== undefined) {
            // Thinking ends when the message is created (baseTimestamp)
            thinkingEndTime = baseTimestamp + index;
            thinkingStartTime = thinkingEndTime - thinkingDuration;
          } else {
            // Fallback: estimate thinking occurred just before the message
            thinkingEndTime = baseTimestamp + index;
            // Without duration, we can't accurately set startTime
          }
        }

        const operationType = tc.function.name;
        const display = result?.metadata?.tool_result?.[tc.id];
        const edited = status === 'success' && (operationType === 'write' || operationType === 'apply-patch');
        const [filePath, ...otherPaths] = editTargets(operationType, parsedArgs);
        let diffPreview: ToolCallState['diffPreview'];
        if (edited && filePath) {
          const base = { filePath, operationType, oldContent: '', newContent: '', ...(otherPaths.length && { fileCount: otherPaths.length + 1 }) };
          if (typeof display?.diff === 'string' && display.diff) {
            diffPreview = boundPreview({ ...base, patch: display.diff });
          } else if (display?.diffTooLarge) {
            diffPreview = boundPreview({ ...base, tooLarge: true });
          } else if (operationType === 'write' && !msg.metadata?.toolArgumentsEvicted && typeof parsedArgs.content === 'string') {
            diffPreview = boundPreview({ ...base, newContent: parsedArgs.content });
          }
        }

        const facts = status === 'success' ? {
          ...(edited && display?.file_check && { file_check: display.file_check }),
          ...(display?.files_read !== undefined && { files_read: display.files_read }),
          ...(display?.total_lines !== undefined && { total_lines: display.total_lines }),
          ...(display?.total_matches !== undefined && { total_matches: display.total_matches }),
        } : {};

        const toolCallState: ToolCallState = {
          ...(diffPreview && { diffPreview }),
          ...(Object.keys(facts).length > 0 && { result: { success: true, error: '', ...facts } }),
          id: tc.id,
          status,
          toolName: tc.function.name,
          arguments: parsedArgs,
          ...(result?.images?.length && { images: result.images }),
          ...(result?.metadata?.tool_permission?.[tc.id] ? { permissionDecision: result.metadata.tool_permission[tc.id] } : {}),
          ...(display?.mcp ? { mcp: display.mcp, output: display.content } : { output: result?.output }),
          error: status === 'awaiting_user' ? undefined : result?.error,
          error_type: errorType,
          startTime: baseTimestamp + index, // Slightly offset multiple calls in same message
          // Legacy recovery results had no timestamp. A terminal call with an
          // unknown end time should render zero/unknown duration, not keep
          // aging every time the session is opened.
          endTime: result && status !== 'awaiting_user' ? (result.timestamp ?? baseTimestamp + index) : undefined,
          visibleInChat,
          alwaysShowFullOutput: tool?.alwaysShowFullOutput ?? false,
          ...(tool?.isTransparentWrapper && { isTransparent: true }),
          ...(tool?.isLinkedPlugin && { isLinkedPlugin: true }),
          ...(tool?.hideToolName && { hideToolName: true }),
          ...(interjections.has(tc.id) ? { interjections: interjections.get(tc.id) } : {}),
          // Add reconstructed tool context fields
          ...(parentId !== undefined && { parentId }),
          ...(thinking !== undefined && { thinking }),
          ...(thinkingStartTime !== undefined && { thinkingStartTime }),
          ...(thinkingEndTime !== undefined && { thinkingEndTime }),
          ...(executionStartTime !== undefined && { executionStartTime }),
          ...(agentModel !== undefined && { agentModel }),
          ...(assistantToolContext?.userCommand && { userCommand: true as const }),
          ...(target !== undefined && { target }),
          ...(display?.task && { task: taskState(display.task, taskEnds.get(tc.id), findTask?.(display.task)) }),
        };

        toolCalls.push(toolCallState);
      });
    }
  });

  return toolCalls;
}

