/** What `/debug` tells about a session, as text to read or to save. */
import { createHash } from 'node:crypto';
import { arch, platform } from 'node:os';
import type { ModelRequestPreview } from '@llm/ModelClient.js';
import type { Agent } from '@agent/Agent.js';
import { LogLevel, logger, type LogEntry } from '@services/Logger.js';
import { tokenCounter } from '@services/TokenCounter.js';
import type { Message, ToolCallState } from '@shared/index.js';
import { plural } from '@utils/format.js';
import { toolStatusWord } from '@utils/toolStatus.js';
import { formatDuration, formatRelativeTime } from '@utils/time.js';
import { getToolCallTiming } from '@utils/toolTiming.js';

const ARGUMENT_CHARS = 500;
const OUTPUT_CHARS = 1000;
const HEAVY = '='.repeat(80);
const LIGHT = '-'.repeat(80);

const clip = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length)}… (${text.length} characters)` : text;
const asJson = (value: unknown) => JSON.stringify(value, null, 2) ?? 'undefined';
const section = (title: string, body: string) => [LIGHT, title, LIGHT, body, ''].join('\n');

const statusOf = (call: ToolCallState): string =>
  call.status === 'error' ? `failed${call.error_type ? ` (${call.error_type})` : ''}` : toolStatusWord(call.status, call.error_type) ?? call.status;

function timingOf(call: ToolCallState): string {
  if (!call.endTime) return 'running';
  const { executionMs, preExecutionMs } = getToolCallTiming(call);
  return `took ${formatDuration(executionMs)}${preExecutionMs > 0 ? ` after waiting ${formatDuration(preExecutionMs)}` : ''}`;
}

const fence = (label: string, text: string) => `${label}\n\n\`\`\`\n${text}\n\`\`\``;

/** For the conversation, newest first. */
export const describeToolCalls = (calls: readonly ToolCallState[]): string => calls.toReversed().map(call => [
  `**${call.toolName}** ${statusOf(call)} · ${timingOf(call)} · ${formatRelativeTime(call.endTime || call.startTime)}`,
  fence('Arguments', clip(asJson(call.arguments), ARGUMENT_CHARS)),
  call.error && fence('Error', call.result?.error || call.error),
  call.output && fence('Output', clip(call.output, OUTPUT_CHARS)),
  call.result?.logs && fence('Logs', clip(call.result.logs, ARGUMENT_CHARS)),
].filter(Boolean).join('\n\n')).join('\n\n');

/** The JSON of the last request exactly as it was sent, and what it comes to. */
export function describeRequest({ provider, url, payload }: ModelRequestPreview) {
  const { messages, input, tools } = payload as { messages?: unknown; input?: unknown; tools?: unknown };
  const lengthOf = (list: unknown) => Array.isArray(list) ? list.length : 0;
  const body = JSON.stringify(payload);
  return {
    capturedAt: new Date().toISOString(),
    provider,
    url,
    metrics: {
      payloadSha256: createHash('sha256').update(body).digest('hex'),
      payloadCharacters: body.length,
      estimatedTokens: tokenCounter.count(body),
      messages: lengthOf(messages ?? input),
      tools: lengthOf(tools),
    },
    payload,
  };
}

/** What agents were asked and what they answered, in full. */
export const describeAgentCalls = (calls: readonly ToolCallState[]): string => calls.toReversed().map(call => {
  const { task_prompt, prompt, context_files } = call.arguments ?? {};
  return [
    HEAVY,
    `${call.toolName} · ${statusOf(call)} · ${timingOf(call)} · ${new Date(call.startTime).toISOString()}`,
    HEAVY,
    call.agentModel && `Model: ${call.agentModel}\n`,
    Array.isArray(context_files) && context_files.length > 0 && section('CONTEXT FILES', context_files.join('\n')),
    call.thinking && section('THINKING', call.thinking),
    section('PROMPT', task_prompt || prompt || asJson(call.arguments)),
    section('ANSWER', call.output || (call.error ? `Error: ${call.error}` : 'None')),
    call.result?.logs && section('LOGS', call.result.logs),
  ].filter(Boolean).join('\n');
}).join('\n');

interface Entry {
  timestamp: number;
  title: string;
  body?: string;
}

const messageEntry = (message: Message & { timestamp: number }): Entry => ({
  timestamp: message.timestamp,
  title: `MESSAGE ${message.role}${message.name ? ` from ${message.name}` : ''}`,
  body: [
    message.metadata?.ephemeral && '[ephemeral]',
    message.metadata?.isCommandResponse && '[command response]',
    message.metadata?.finishReason && message.metadata.finishReason !== 'stop' && `[ended early: ${message.metadata.finishReason}]`,
    message.tool_call_id && `Tool call ID: ${message.tool_call_id}`,
    message.thinking && `Thinking: ${message.thinking}`,
    message.content,
    ...(message.tool_calls ?? []).map(call => `Tool call: ${call.function.name}(${clip(asJson(call.function.arguments), ARGUMENT_CHARS)})`),
  ].filter(Boolean).join('\n'),
});

const logEntry = ({ timestamp, level, message }: LogEntry): Entry => ({ timestamp, title: `${LogLevel[level]} ${message}` });

const callEntry = (call: ToolCallState): Entry => ({
  timestamp: call.startTime,
  title: `TOOL ${call.toolName} · ${statusOf(call)} · ${timingOf(call)}`,
  body: [
    `Arguments: ${clip(asJson(call.arguments), ARGUMENT_CHARS)}`,
    call.error && `Error: ${call.error}`,
    call.output && `Output: ${call.output}`,
    call.result?.logs && `Logs: ${call.result.logs}`,
  ].filter(Boolean).join('\n'),
});

const countBy = <T>(items: readonly T[], keyOf: (item: T) => string): string => {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(keyOf(item), (counts.get(keyOf(item)) ?? 0) + 1);
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => `  ${key}: ${count}`).join('\n');
};

/** Logs, messages and tool calls in the order they happened, with the state the agent is in now. */
export function describeActivity(agent: Agent, calls: readonly ToolCallState[], limit: number): { text: string; entries: number } {
  const logs = logger.getAllLogs();
  const messages = agent.getMessages();
  const timed = messages.filter((message): message is Message & { timestamp: number } => !!message.timestamp);
  const timeline = [...logs.map(logEntry), ...timed.map(messageEntry), ...calls.map(callEntry)]
    .sort((a, b) => a.timestamp - b.timestamp);
  const shown = timeline.slice(-limit);
  const untimed = messages.length - timed.length;
  const text = [
    HEAVY, 'Ally activity', new Date().toISOString(), HEAVY, '',
    section('SYSTEM', [
      `Platform: ${platform()} ${arch()}`,
      `Node: ${process.version}`,
      `Memory: ${asJson(process.memoryUsage())}`,
      `Log level: ${LogLevel[logger.getLevel()]}`,
    ].join('\n')),
    // A transcript alone cannot explain a stall between a tool and the next message.
    section('AGENT', asJson(agent.getDebugState())),
    section('SUMMARY', [
      `Messages: ${messages.length}`, countBy(messages, ({ role }) => role),
      `Logs: ${logs.length}`, countBy(logs, ({ level }) => LogLevel[level] ?? String(level)),
      `Tool calls: ${calls.length}`, countBy(calls, call => `${call.toolName}, ${statusOf(call)}`),
    ].filter(Boolean).join('\n')),
    section('TIMELINE', [
      shown.length < timeline.length ? `The last ${shown.length} of ${plural(timeline.length, 'entry', 'entries')}` : '',
      untimed ? `${plural(untimed, 'message')} without a time left out` : '',
    ].filter(Boolean).join('\n')),
    ...shown.map(({ timestamp, title, body }) =>
      `[${new Date(timestamp).toISOString()}] ${title}${body ? `\n${body.replace(/^/gm, '    ')}` : ''}`),
  ].join('\n');
  return { text, entries: shown.length };
}
