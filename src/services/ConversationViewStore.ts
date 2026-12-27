import { GenerationRate } from './GenerationRate.js';
import { ThinkingClock } from './ThinkingClock.js';
import { ActivityEventType, type ActivityEvent, type CallTask, type Message, type NoticeSeverity, type ToolCallState } from '../types/index.js';
import type { ActivityStream } from './ActivityStream.js';
import { boundVisibleMessages, boundToolCalls, isModelOnlyMessage } from './conversationBounds.js';
import { PERMISSION_INTERRUPTED } from '../security/PathSecurity.js';
import { resolveDisplayContent } from '../utils/toolResultContent.js';
import { generateMessageId } from '../utils/id.js';
import { isFinishedToolStatus, toolEndStatus } from '../utils/toolStatus.js';
import { isMarkRecord, mergeMarks, placedMarks, type PlacedMark } from '../utils/conversationMarks.js';
import { mergeToolAnnotations, taskEndsIn, withTaskEnd } from './conversationTools.js';
import { confirmActivity } from './confirmActivity.js';

export interface ConversationViewSnapshot {
  messages: Message[];
  activeToolCalls: ToolCallState[];
  streamingContent?: string;
  /** Identifies the reply being streamed. */
  streamingKey?: string;
  /** When its text began, which is the time its message will have. */
  streamingSince?: number;
  /** Recorded message ID to the key its text was streamed under, so a reader's place survives completion. */
  streamedKeys?: ReadonlyMap<string, string>;
  isThinking: boolean;
  /** When the work going on began, however late someone looks at it. */
  workingSince?: number;
  /** Set while output is owed: from the start of a turn or a request to the end of the request. */
  request?: { answered: boolean; quietSince: number };
  isCompacting: boolean;
  contextUsage: number;
  generationRate?: number;
  progress?: { kind: 'retry' | 'vision'; message: string; until?: number };
  fallback?: { connection: string; model: string };
  statusMessages: Array<{ id: string; timestamp: number; message: string; severity?: NoticeSeverity }>;
  /** What happened besides the messages, from the transcript. */
  marks: readonly PlacedMark[];
}

/** A thought is shown when it ends, and by the reply that led from it once that is recorded. */
function withoutRecordedThoughts(messages: Message[], recorded: readonly Message[]): Message[] {
  const ends = new Set(recorded.map(message => message.thinkingEndTime).filter(end => end !== undefined));
  return ends.size ? messages.filter(message => message.content || !ends.has(message.thinkingEndTime!)) : messages;
}

/** The recorded receipt still says that a call waits for approval after it has been answered. */
const isAnswered = ({ status }: ToolCallState): boolean =>
  status === 'scheduled' || status === 'executing' || isFinishedToolStatus(status);

/** A turn waits for its approvals, so one that ended without an answer was interrupted. */
const UNANSWERED = { status: 'cancelled', error: PERMISSION_INTERRUPTED, error_type: 'interrupted' } as const;

/** A conversation's live projection survives UI subscriptions and foreground changes. */
export class ConversationViewStore {
  private snapshot: ConversationViewSnapshot = {
    messages: [], activeToolCalls: [], isThinking: false, isCompacting: false, contextUsage: 0, statusMessages: [], marks: [],
  };
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribe: () => void;
  private displayMessages: Message[] = [];
  private readonly messageIds = new Set<string>();
  private streamCount = 0;
  private notificationTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private readonly generationRate = new GenerationRate();
  private readonly thinkingClock = new ThinkingClock();

  constructor(
    private readonly stream: ActivityStream,
    private readonly readMessages: () => readonly Message[],
    private readonly reconstruct: (messages: Message[]) => ToolCallState[],
    private readonly ownerId?: string,
  ) {
    this.unsubscribe = stream.subscribe('*', event => this.onEvent(event));
    this.refresh();
  }

  getSnapshot = (): ConversationViewSnapshot => this.snapshot;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private publish(update: Partial<ConversationViewSnapshot>, streamed = false): void {
    const { isThinking = this.snapshot.isThinking } = update;
    this.snapshot = { ...this.snapshot, ...update, workingSince: isThinking ? this.snapshot.workingSince ?? Date.now() : undefined };
    if (streamed) {
      this.notificationTimer ??= setTimeout(() => {
        this.notificationTimer = undefined;
        this.notify();
      }, 50);
    } else {
      if (this.notificationTimer) clearTimeout(this.notificationTimer);
      this.notificationTimer = undefined;
      this.notify();
    }
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  addDisplayMessage = (message: Message): void => {
    const next = { ...message, id: message.id || generateMessageId(), timestamp: message.timestamp ?? Date.now() };
    if (this.displayMessages.some(item => item.id === next.id)) return;
    this.displayMessages = boundVisibleMessages([...this.displayMessages, next]);
    this.refresh();
  };

  /** Publish token accounting from preparation or restored conversation state. */
  setContextUsage = (contextUsage: number): void => {
    if (!this.closed && contextUsage !== this.snapshot.contextUsage) this.publish({ contextUsage });
  };

  /** Persist the user's expansion choice in the owner projection across mounts. */
  toggleToolCallExpanded = (id: string): void => {
    const call = this.snapshot.activeToolCalls.find(candidate => candidate.id === id);
    if (this.closed || !call) return;
    this.updateTool(id, { expanded: !call.expanded });
  };

  /** Replace views only when history changes; compaction retains the visible transcript. */
  refresh = (replace = false): void => {
    if (this.closed) return;
    if (replace) { this.displayMessages = []; this.generationRate.clear(); }
    const transcript = [...this.readMessages()];
    this.messageIds.clear();
    for (const message of transcript) {
      if (message.id) this.messageIds.add(message.id);
    }
    const recordedIds = new Set(transcript.filter(m => m.role === 'tool').map(m => m.tool_call_id));
    const calls = new Map((replace ? [] : this.snapshot.activeToolCalls).map(call => [call.id, call]));
    for (const entry of this.reconstruct(transcript)) {
      const recorded = entry.parentId === this.stream.getParentId() ? { ...entry, parentId: undefined } : entry;
      const live = calls.get(recorded.id);
      // A parked receipt can outlive its prompt in the transcript. Never
      // rewind an approved or completed call, or revive a prompt on resume.
      if (recorded.status === 'awaiting_user') {
        if (live && isAnswered(live)) continue;
        if (!live && !this.snapshot.isThinking) {
          calls.set(recorded.id, { ...recorded, ...UNANSWERED });
          continue;
        }
      }
      // Preserve live-only display flags and diffs.
      calls.set(recorded.id, recordedIds.has(recorded.id)
        ? { ...live, ...recorded, interjections: mergeToolAnnotations(live?.interjections, recorded.interjections),
          ...(recorded.task?.status === 'running' && live?.task && { task: live.task }) }
        : live ? { ...live, interjections: mergeToolAnnotations(live.interjections, recorded.interjections) } : recorded);
    }
    const ids = new Set(transcript.map(message => message.id).filter(Boolean));
    this.displayMessages = withoutRecordedThoughts(this.displayMessages, transcript);
    const messages = [...transcript, ...this.displayMessages.filter(message => !ids.has(message.id))]
      .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
    this.publish({ messages: boundVisibleMessages(messages), activeToolCalls: boundToolCalls([...calls.values()]), marks: placedMarks(transcript),
      ...(replace ? { progress: undefined, fallback: undefined, generationRate: undefined, request: undefined, streamingContent: undefined, streamedKeys: undefined, isCompacting: false, statusMessages: [] } : {}) });
  };

  private appendMessage(message: Message): void {
    if (message.id && this.messageIds.has(message.id)) return;
    if (message.id) this.messageIds.add(message.id);
    for (const [callId, end] of taskEndsIn([message])) {
      this.publish({ activeToolCalls: boundToolCalls(withTaskEnd(this.snapshot.activeToolCalls, callId, end)) });
    }
    const marks = placedMarks([message]);
    if (marks.length) this.publish({ marks: mergeMarks(this.snapshot.marks, marks).slice(-500) });
    if (isMarkRecord(message)) return;
    let entries: ToolCallState[] = [];
    if (message.role === 'assistant' && message.tool_calls?.length) {
      entries = this.reconstruct([message]);
    } else if (message.role === 'tool' || message.metadata?.backgroundTaskResult) {
      const ids = message.tool_call_id ? [message.tool_call_id] : Object.keys(message.metadata?.tool_result ?? {});
      for (const id of ids) {
        const live = this.snapshot.activeToolCalls.find(call => call.id === id);
        const source: Message | undefined = live ? {
          role: 'assistant', content: '', timestamp: live.startTime,
          tool_calls: [{ id, type: 'function', function: { name: live.toolName, arguments: live.arguments } }],
        } : this.readMessages().find(candidate => candidate.tool_calls?.some(call => call.id === id));
        if (source) entries.push(...this.reconstruct([source, message]).filter(call => call.id === id));
      }
    }
    const calls = new Map(this.snapshot.activeToolCalls.map(call => [call.id, call]));
    let annotationsChanged = false;
    if (message.role === 'user' && !isModelOnlyMessage(message) && message.metadata?.isInterjection && message.metadata.parentId) {
      const call = calls.get(message.metadata.parentId);
      if (call) {
        const interjections = mergeToolAnnotations(call.interjections, [{
          id: message.id, message: message.metadata.submittedContent ?? message.content, timestamp: message.timestamp ?? 0,
        }]);
        if (interjections.length !== (call.interjections?.length ?? 0)) {
          calls.set(call.id, { ...call, interjections });
          annotationsChanged = true;
        }
      }
    }
    for (const entry of entries) {
      const existing = calls.get(entry.id);
      if (entry.status === 'awaiting_user' && existing && isAnswered(existing)) continue;
      // Live previews precede the tool result. Reconstructing a write from
      // already bounded arguments could turn an omission marker into a diff.
      calls.set(entry.id, message.role !== 'assistant' ? {
        ...existing, ...entry,
        ...(entry.status === 'success' && existing?.diffPreview && { diffPreview: existing.diffPreview }),
        ...(existing?.result && existing.status === entry.status && { result: existing.result }),
        ...(existing?.task && { task: existing.task }),
      } : existing ?? entry);
    }
    const activeToolCalls = entries.length || annotationsChanged ? boundToolCalls([...calls.values()]) : this.snapshot.activeToolCalls;
    this.displayMessages = withoutRecordedThoughts(this.displayMessages, [message]);
    const shown = withoutRecordedThoughts(this.snapshot.messages, [message]);
    // What was on display before it was recorded keeps its place.
    const displayed = shown.findIndex(({ id }) => id !== undefined && id === message.id);
    const messages = boundVisibleMessages(displayed < 0 ? [...shown, message] : shown.with(displayed, message));
    this.messageIds.clear();
    for (const retainedMessage of messages) if (retainedMessage.id) this.messageIds.add(retainedMessage.id);
    // Replace the streamed text with its recorded message in one update; showing
    // both, or neither, would move the transcript.
    const { streamingContent, streamingKey } = this.snapshot;
    if (message.role === 'assistant' && message.content && message.id && streamingContent !== undefined && streamingKey) {
      const streamedKeys = new Map([...this.snapshot.streamedKeys ?? []].filter(([id]) => this.messageIds.has(id)));
      this.publish({ messages, activeToolCalls, streamingContent: undefined, streamedKeys: streamedKeys.set(message.id, streamingKey) });
      return;
    }
    this.publish({ messages, activeToolCalls });
  }

  /** Whether this is the conversation that made the call. Another may have taken its place since. */
  hasCall = (callId: string): boolean => this.snapshot.activeToolCalls.some(call => call.id === callId);

  private updateTool(id: string, update: Partial<ToolCallState>, streamed = false): void {
    if (!this.hasCall(id)) return;
    this.publish({ activeToolCalls: boundToolCalls(this.snapshot.activeToolCalls.map(call =>
      call.id === id ? { ...call, ...update } : call)) }, streamed);
  }

  private updateTask(callId: string, update: Partial<CallTask>): void {
    const task = this.snapshot.activeToolCalls.find(call => call.id === callId)?.task;
    if (task) this.updateTool(callId, { task: { ...task, ...update } });
  }

  /** The work a call left running asks the user something, or no longer does. */
  setTaskWaiting = (callId: string, awaitingUser: boolean): void => {
    const task = this.snapshot.activeToolCalls.find(call => call.id === callId)?.task;
    if (!this.closed && task?.status === 'running' && !!task.awaitingUser !== awaitingUser) this.updateTask(callId, { awaitingUser });
  };

  /** Nothing has come yet, and it has been quiet for as long as it already was. */
  private unanswered({ timestamp }: ActivityEvent): ConversationViewSnapshot['request'] {
    return { answered: false, quietSince: this.snapshot.request?.quietSince ?? timestamp };
  }

  private onEvent(event: ActivityEvent): void {
    const data = event.data;
    const own = !event.parentId || event.parentId === this.stream.getParentId();
    const ownLifecycle = this.ownerId ? data.instanceId === this.ownerId
      : own && (!data.isDelegatedAgent || !!this.stream.getParentId());
    switch (event.type) {
      case ActivityEventType.USER_INTERJECTION:
      case ActivityEventType.INTERJECTION_ACKNOWLEDGMENT: {
        const call = this.snapshot.activeToolCalls.find(item => item.id === event.parentId);
        const message = event.type === ActivityEventType.USER_INTERJECTION ? data.message : data.acknowledgment;
        if (!call || typeof message !== 'string' || !message.trim()) break;
        const key = event.type === ActivityEventType.USER_INTERJECTION ? 'interjections' : 'acknowledgments';
        const annotations = mergeToolAnnotations(call[key], [{ id: event.id, message, timestamp: event.timestamp }]);
        if (annotations.length !== (call[key]?.length ?? 0)) this.updateTool(call.id, { [key]: annotations });
        break;
      }
      case ActivityEventType.CONVERSATION_MESSAGE_ADDED:
        if (data.message) this.appendMessage(data.message);
        break;
      case ActivityEventType.CONVERSATION_DISPLAY_MESSAGE:
        if (data.message) this.addDisplayMessage(data.message);
        break;
      case ActivityEventType.CONVERSATION_CLEAR:
        this.displayMessages = [];
        this.messageIds.clear();
        this.generationRate.clear();
        this.publish({ progress: undefined, fallback: undefined, messages: [], activeToolCalls: [], streamingContent: undefined, streamedKeys: undefined, isThinking: false, isCompacting: false, statusMessages: [], marks: [], contextUsage: 0, generationRate: undefined, request: undefined });
        break;
      case ActivityEventType.THOUGHT_CHUNK: {
        const key = event.parentId || 'root';
        if (data.thinking === true) this.thinkingClock.markRequestSent(key, event.timestamp);
        else if (data.chunk) {
          this.thinkingClock.markReasoningToken(key, event.timestamp);
          if (own) this.publish({
            progress: undefined,
            generationRate: this.generationRate.add(data.chunk, event.timestamp),
            request: { answered: true, quietSince: event.timestamp },
          }, true);
        }
        break;
      }
      case ActivityEventType.THOUGHT_COMPLETE: {
        const key = event.parentId || 'root';
        const thinking: string | undefined = data.thinking;
        if (thinking) {
          if (own) this.addDisplayMessage({
            id: event.id, role: 'assistant', content: '', timestamp: event.timestamp,
            thinking, thinkingStartTime: this.thinkingClock.resolveStart(key), thinkingEndTime: event.timestamp,
          });
          else if (event.parentId) this.updateTool(event.parentId, { thinking });
        }
        this.thinkingClock.clear(key);
        break;
      }
      case ActivityEventType.MODEL_REQUEST_START:
        if (own) {
          this.generationRate.start();
          this.publish({ progress: undefined, isThinking: true, request: this.unanswered(event) });
        }
        break;
      case ActivityEventType.MODEL_REQUEST_END:
        if (own) {
          this.generationRate.stop();
          this.publish({ progress: undefined, request: undefined });
        }
        break;
      case ActivityEventType.ASSISTANT_CHUNK:
        if (own && data.chunk) this.publish({
          progress: undefined,
          generationRate: this.generationRate.add(data.chunk, event.timestamp),
          request: { answered: true, quietSince: event.timestamp },
          ...(this.snapshot.streamingContent === undefined && { streamingKey: `reply-${++this.streamCount}`, streamingSince: event.timestamp }),
          streamingContent: ((this.snapshot.streamingContent ?? '') + data.chunk).slice(-4 * 1024 * 1024),
          isThinking: true,
        }, true);
        break;
      case ActivityEventType.MODEL_STREAM_RESET:
        this.thinkingClock.clear(event.parentId || 'root');
        if (own) {
          this.generationRate.clear();
          this.generationRate.start();
          this.publish({ streamingContent: undefined, generationRate: undefined, request: this.unanswered(event) });
        }
        break;
      case ActivityEventType.ASSISTANT_MESSAGE_DISCARDED:
      case ActivityEventType.ASSISTANT_MESSAGE_COMPLETE:
        if (own) {
          this.publish({ streamingContent: undefined });
        }
        break;
      case ActivityEventType.AGENT_START:
        if (ownLifecycle) {
          // Preparing the request is part of the wait for its answer.
          this.publish({ isThinking: true, streamingContent: undefined, progress: undefined, request: this.unanswered(event) });
        }
        if (data.model) this.updateTool(event.id, { agentModel: data.model });
        break;
      case ActivityEventType.AGENT_END:
        if (ownLifecycle) {
          this.generationRate.stop();
          this.publish({ fallback: undefined, progress: undefined, request: undefined, isThinking: false, isCompacting: false, streamingContent: undefined,
            activeToolCalls: this.snapshot.activeToolCalls.map(call =>
              // The user's own command goes on without the turn.
              isFinishedToolStatus(call.status) || call.userCommand ? call : call.status === 'awaiting_user' ? {
                ...call, ...UNANSWERED, endTime: event.timestamp,
              } : {
                ...call, status: data.interrupted ? 'cancelled' : 'error', endTime: event.timestamp,
                error: call.error ?? 'Tool did not report completion',
              }),
          });
        }
        this.updateTool(event.id, {
          ...(typeof data.contextUsage === 'number' ? { contextUsage: data.contextUsage } : {}),
          ...(typeof data.toolUseCount === 'number' ? { toolUseCount: data.toolUseCount } : {}),
        });
        break;
      case ActivityEventType.STATUS_MESSAGE:
        if (!own || !data.message) break;
        if (data.route) {
          const { connection, model, fallback } = data.route;
          const current = this.snapshot.fallback;
          if (fallback ? current?.connection !== connection || current?.model !== model : !!current) {
            this.publish({ fallback: fallback ? { connection, model } : undefined, progress: undefined });
            confirmActivity(this.stream, data.message);
          }
          break;
        }
        if (data.transient === 'retry' || data.transient === 'vision') {
          if (this.snapshot.isThinking) this.publish({ progress: { kind: data.transient, message: data.message, until: data.until } });
          break;
        }
        // Confirmations are the footer's; they leave no trace in the conversation.
        if (data.transient === true) break;
        this.publish({ statusMessages: [
          ...this.snapshot.statusMessages.filter(message => message.id !== event.id),
          { id: event.id, timestamp: event.timestamp, message: data.message, severity: data.severity },
        ].slice(-50) });
        break;
      case ActivityEventType.COMPACTION_START:
      case ActivityEventType.COMPACTION_COMPLETE:
        if (own) this.publish({ isCompacting: event.type === ActivityEventType.COMPACTION_START });
        if (data.parentId) this.updateTool(data.parentId, { isCompacting: event.type === ActivityEventType.COMPACTION_START });
        if (own && typeof data.newContextUsage === 'number') this.publish({ contextUsage: data.newContextUsage });
        break;
      case ActivityEventType.CONTEXT_USAGE_UPDATE:
        if (own && typeof data.contextUsage === 'number') this.publish({ contextUsage: data.contextUsage });
        if (data.parentCallId) this.updateTool(data.parentCallId, { contextUsage: data.contextUsage });
        break;
      case ActivityEventType.TOOL_CALL_START: {
        if (data.groupExecution || !data.toolName) break;
        const existing = this.snapshot.activeToolCalls.find(call => call.id === event.id);
        const call: ToolCallState = {
          ...data, id: event.id, toolName: data.toolName, arguments: data.arguments ?? {},
          // A call belongs where its request put it, which is also where a resumed session has it.
          startTime: existing?.startTime ?? event.timestamp, status: 'pending', parentId: own ? undefined : event.parentId,
          interjections: existing?.interjections, acknowledgments: existing?.acknowledgments, expanded: existing?.expanded,
        };
        this.publish({ activeToolCalls: boundToolCalls(existing
          ? this.snapshot.activeToolCalls.map(item => item === existing ? call : item)
          : [...this.snapshot.activeToolCalls, call]) });
        break;
      }
      case ActivityEventType.TOOL_EXECUTION_START:
        this.updateTool(event.id, { status: 'executing', executionStartTime: event.timestamp, endTime: undefined, error: undefined, error_type: undefined });
        break;
      case ActivityEventType.TOOL_AWAITING_USER: {
        const call = this.snapshot.activeToolCalls.find(item => item.id === event.id);
        if (!call || isFinishedToolStatus(call.status)) break;
        if (data.awaiting) this.updateTool(event.id, { status: 'awaiting_user' });
        else if (call.status === 'awaiting_user') this.updateTool(event.id, { status: call.executionStartTime ? 'executing' : 'pending' });
        break;
      }
      case ActivityEventType.TOOL_OUTPUT_CHUNK: {
        const call = this.snapshot.activeToolCalls.find(item => item.id === event.id);
        if (call && data.chunk) this.updateTool(event.id, {
          output: ((call.output ?? '') + data.chunk).slice(-256 * 1024),
        }, true);
        break;
      }
      case ActivityEventType.TOOL_APPROVED:
        this.updateTool(event.id, { status: 'scheduled', approvedByUser: true, error_type: undefined });
        break;
      case ActivityEventType.TOOL_PERMISSION_DECISION:
        this.updateTool(event.id, { permissionDecision: data.decision });
        break;
      case ActivityEventType.TOOL_CALL_END: {
        if (data.groupExecution) break;
        const call = this.snapshot.activeToolCalls.find(item => item.id === event.id);
        const { images, ...imageless } = data.result ?? {};
        this.updateTool(event.id, {
          status: toolEndStatus(data.success, data.result?.error_type),
          endTime: data.result?.error_type === 'permission_pending' ? undefined : event.timestamp,
          executionStartTime: data.executionStartTime ?? call?.executionStartTime,
          result: images ? imageless : data.result,
          ...(images?.length && { images }),
          ...(data.result?._mcp
            ? { mcp: data.result._mcp, output: data.result.content }
            : { output: resolveDisplayContent(data.result) || data.output || call?.output }),
          // Work can end before the call that started it has.
          ...(data.result?._task && { task: { id: data.result._task, status: 'running', ...taskEndsIn(this.readMessages()).get(event.id) } }),
          error: data.result?.error_type === 'permission_pending' ? undefined : data.error, error_type: data.result?.error_type, agentId: data.result?.agent_id,
          ...(data.success ? {} : { diffPreview: undefined }),
          ...((data.shouldCollapse || call?.shouldCollapse)
            ? { collapsed: true } : data.collapsed !== undefined ? { collapsed: data.collapsed } : {}),
        });
        break;
      }
      case ActivityEventType.DIFF_PREVIEW:
        this.updateTool(event.id, { diffPreview: {
          oldContent: data.oldContent ?? '', newContent: data.newContent ?? '',
          filePath: data.filePath, operationType: data.operationType, editsCount: data.editsCount,
          ...(data.patch && { patch: data.patch }),
          ...(data.fileCount > 1 && { fileCount: data.fileCount }),
        } });
        break;
      case ActivityEventType.ERROR:
        if (!data.groupExecution) this.updateTool(event.id, {
          status: 'error', error: data.error || data.message, endTime: event.timestamp, diffPreview: undefined,
        });
        break;
    }
  }

  /** Retain the final snapshot for inspection; release event and timer ownership. */
  close(): void {
    this.snapshot = { ...this.snapshot, progress: undefined, fallback: undefined };
    this.closed = true;
    this.unsubscribe();
    if (this.notificationTimer) clearTimeout(this.notificationTimer);
    this.notificationTimer = undefined;
    this.notify();
    this.listeners.clear();
  }
}
