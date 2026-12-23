/**
 * Runs the tools a person uses without asking the model: the command after `!`,
 * and the reads that attach what a message mentions with `@`.
 *
 * Each run is shown as it happens and recorded as a call with its result, so
 * the model and a resumed session see it as they would see the model's own.
 */
import type { Agent } from '../agent/Agent.js';
import { createToolResultMessage } from '../llm/FunctionCalling.js';
import type { Mention } from '../ui/prompt/parsePrompt.js';
import { ActivityEventType, type ActivityEventData, type Message, type ToolResult } from '../types/index.js';
import { createStructuredError, formatError } from '../utils/errorUtils.js';
import { generateMessageId } from '../utils/id.js';
import type { ActivityStream } from './ActivityStream.js';

export interface UserToolTarget {
  agent: Pick<Agent, 'addMessage' | 'recordTogether' | 'getSession' | 'getToolManager' | 'getAgentName' | 'getInstanceId' | 'getScopedRegistry'>;
  activityStream: ActivityStream;
}

interface UserCall {
  toolName: string;
  args: Record<string, unknown>;
  /** Said to the tool only: the call shows what was typed. */
  description: string;
  userCommand?: true;
}

export class UserToolRunner {
  constructor(private readonly target: UserToolTarget) {}

  /** Run a command next to whatever the agent is doing. `text` is what was typed for it. */
  async runCommand(command: string, text: string, signal: AbortSignal): Promise<void> {
    const { agent } = this.target;
    const typed: Message = { id: generateMessageId(), role: 'user', content: text, timestamp: Date.now() };
    // It is on screen from the start, and part of the conversation once it cannot split a call from its result.
    agent.getSession().addDisplayMessage(typed);
    const call = await this.run({
      toolName: 'bash', args: { command }, description: 'Execute user command', userCommand: true,
    }, signal);
    await agent.recordTogether([typed, ...call]);
  }

  /** Read what a message mentions, for the model to find below it. */
  async attach(mentions: readonly Mention[], signal: AbortSignal): Promise<void> {
    const paths = (wanted: 'file' | 'directory') =>
      [...new Set(mentions.filter(({ kind }) => (kind === 'directory') === (wanted === 'directory')).map(({ path }) => path))];
    const directories = paths('directory');
    const calls: UserCall[] = [
      ...paths('file').map(path => ({ toolName: 'read', args: { file_path: path }, description: 'Read mentioned file' })),
      ...(directories.length ? [{ toolName: 'tree', args: { paths: directories }, description: 'Show directory structure' }] : []),
    ];
    for (const call of calls) {
      if (signal.aborted) return;
      (await this.run(call, signal)).forEach(message => this.target.agent.addMessage(message));
    }
  }

  /** Run one tool in view. Returns the call and its result, also when it failed. */
  private async run({ toolName, args, description, userCommand }: UserCall, signal: AbortSignal): Promise<Message[]> {
    const { agent } = this.target;
    const tools = agent.getToolManager();
    const tool = tools.getTool(toolName);
    const id = `${toolName}-${generateMessageId()}`;
    const startTime = Date.now();
    const shown = { visibleInChat: tool?.visibleInChat ?? true, isTransparent: tool?.isTransparentWrapper ?? false };

    this.emit(id, ActivityEventType.TOOL_CALL_START, {
      toolName, arguments: args, ...shown, hideOutput: tool?.hideOutput ?? false, ...(userCommand && { userCommand }),
    });
    this.emit(id, ActivityEventType.TOOL_EXECUTION_START, {});
    let result: ToolResult;
    try {
      const agentName = agent.getAgentName();
      result = await tools.executeTool(toolName, { ...args, description }, id, false, signal, true, false, agentName, {
        registryScope: agent.getScopedRegistry(), agentId: agent.getInstanceId(), agentName,
      });
    } catch (error) {
      result = createStructuredError(formatError(error), 'system_error', toolName, args);
    }
    this.emit(id, ActivityEventType.TOOL_CALL_END, {
      toolName, result, success: result.success, executionStartTime: startTime,
      error: result.success ? undefined : result.error, ...shown, collapsed: tool?.shouldCollapse ?? false,
    });

    const { success, content, display_content, error, error_type } = result;
    return [{
      role: 'assistant', content: '', timestamp: startTime,
      tool_calls: [{ id, type: 'function', function: { name: toolName, arguments: args } }],
      ...(userCommand && { metadata: { tool_context: { [id]: { userCommand } } } }),
    }, {
      ...createToolResultMessage(id, toolName, result, !success, success ? undefined : error_type),
      images: result.images,
      timestamp: Date.now(),
      metadata: {
        tool_status: { [id]: success ? 'success' : 'error' },
        tool_result: { [id]: { content, ...(display_content !== undefined && { display_content }), ...(error && { error }), ...(error_type && { error_type }) } },
        tool_context: { [id]: { executionStartTime: startTime } },
      },
    }];
  }

  private emit<T extends ActivityEventType>(id: string, type: T, data: ActivityEventData<T>): void {
    this.target.activityStream.emit({ id, type, timestamp: Date.now(), data });
  }
}
