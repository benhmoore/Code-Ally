import { BaseTool } from './BaseTool.js';
import { ToolCapability } from './ToolCapability.js';
import type { FunctionDefinition, ToolExecutionContext, ToolResult } from '../types/index.js';
import { isMarkRecord } from '../utils/conversationMarks.js';

interface HistoryArgs {
  session_id?: string;
  before?: number;
  message_id?: string;
  offset?: number;
  role?: 'user' | 'assistant' | 'tool' | 'all' | 'image';
  image_index?: number;
}

/** Bounded access to the root conversation's existing canonical archive. */
export class ReadHistoryTool extends BaseTool {
  readonly name = 'read-history';
  readonly description = 'Retrieve original messages from this session, including before compaction. Defaults to user requests, newest first. Use role image to recover one original attachment at a time. Follow returned cursors to recover complete earlier requirements; newer requests supersede conflicting older ones.';
  readonly capabilities = [ToolCapability.FsRead] as const;
  readonly mainAgentOnly = true;
  readonly isExploratoryTool = true;

  getFunctionDefinition(): FunctionDefinition {
    return { type: 'function', function: {
      name: this.name, description: this.description,
      parameters: { type: 'object', properties: {
        session_id: { type: 'string', description: 'Identity returned by the first page; required for continuation.' },
        before: { type: 'integer', description: 'Exclusive transcript index. Use next_before from the previous response.' },
        message_id: { type: 'string', description: 'Message identity returned with a partial message; required when offset is nonzero.' },
        offset: { type: 'integer', description: 'Unicode character offset; use next_offset when continuing a partial message.' },
        image_index: { type: 'integer', description: 'For role image only. One-based index in the selected message, default 1. Use its image_before as before, with session_id and message_id to select another.' },
        role: { type: 'string', enum: ['user', 'assistant', 'tool', 'all', 'image'], description: 'Message role filter; default user. Keep unchanged while paging.' },
      } },
    } };
  }

  protected async executeImpl(
    args: HistoryArgs, _callId?: string, _userInitiated?: boolean, _contextFile?: boolean,
    executionContext?: ToolExecutionContext,
  ): Promise<ToolResult> {
    const offset = args.offset ?? 0;
    const role = args.role ?? 'user';
    const imageIndex = args.image_index ?? 1;
    if (!['user', 'assistant', 'tool', 'all', 'image'].includes(role)
      || (args.image_index !== undefined && (role !== 'image' || !Number.isSafeInteger(imageIndex) || imageIndex < 1))
      || (role === 'image' && offset !== 0)
      || !Number.isSafeInteger(offset) || offset < 0
      || (args.before !== undefined && (!Number.isSafeInteger(args.before) || args.before < 0 || !args.session_id))
      || (offset > 0 && (!args.message_id || args.before === undefined || !args.session_id))) {
      return this.formatErrorResponse('Invalid history cursor.', 'validation_error', 'Use the cursor and identities returned by the previous page.');
    }
    const sessions = this.getExecutionRegistry(executionContext).get('session_manager');
    const sessionId = sessions?.getCurrentSession();
    if (!sessions || !sessionId) return this.formatErrorResponse('No persisted session is available.', 'validation_error');
    if (args.session_id && args.session_id !== sessionId) {
      return this.formatErrorResponse('The active session changed. Restart history retrieval.', 'validation_error');
    }
    const page = await sessions.getTranscriptPage(sessionId, args.before, 100, 128 * 1024);
    if (sessions.getCurrentSession() !== sessionId) {
      return this.formatErrorResponse('The active session changed. Restart history retrieval.', 'validation_error');
    }
    const start = page.nextCursor ?? 0;
    const budget = this.getOutputTokenAllowance(1024, executionContext);
    const index = page.messages.findLastIndex(message =>
      !isMarkRecord(message) && (role === 'image'
        ? Boolean(message.images?.length) && !(message.role === 'tool' && message.name === this.name)
        : role === 'all' || message.role === role));
    if (index < 0) {
      if (offset > 0 || args.message_id) return this.formatErrorResponse('The history message changed. Restart retrieval.', 'validation_error');
      const result = this.formatSuccessResponse({ session_id: sessionId, content: '', next_before: page.nextCursor, next_offset: null });
      return this.admitCompleteResult(result, budget)
        ?? this.formatErrorResponse('Insufficient output budget for a history cursor.', 'validation_error');
    }
    const message = page.messages[index]!;
    if (args.message_id && args.message_id !== message.id) {
      return this.formatErrorResponse('The history message changed. Restart retrieval.', 'validation_error');
    }
    if (role === 'image') {
      const image = message.images?.[imageIndex - 1];
      if (!image) return this.formatErrorResponse('No such image in this message.', 'validation_error');
      // Keep image bytes on the attachment channel and text pagination independent.
      const result = this.formatSuccessResponse({
        session_id: sessionId, message_id: message.id, role: message.role,
        image_count: message.images?.length, image_index: imageIndex, image_before: start + index + 1,
        images: [image], content: message.content.slice(0, 240),
        next_before: start + index || null, next_offset: null,
      });
      return this.admitCompleteResult(result, budget)
        ?? this.formatErrorResponse('Insufficient output budget for an image receipt.', 'validation_error');
    }
    const characters = Array.from(message.content);
    if (offset > characters.length) return this.formatErrorResponse('Offset exceeds message length.', 'validation_error');
    let count = Math.min(2000, characters.length - offset);
    while (true) {
      const end = offset + count;
      const partial = end < characters.length;
      const result = this.formatSuccessResponse({
        session_id: sessionId, message_id: message.id, role: message.role,
        content: characters.slice(offset, end).join(''), offset,
        total_characters: characters.length,
        next_before: partial ? start + index + 1 : (start + index || null),
        next_offset: partial ? end : null,
      });
      const admitted = this.admitCompleteResult(result, budget);
      if (admitted) return admitted;
      if (count <= 1) return this.formatErrorResponse('Insufficient output budget for a history page.', 'validation_error', 'Read history separately from other tool calls.');
      count = Math.floor(count / 2);
    }
  }
}
