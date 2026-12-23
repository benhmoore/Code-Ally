import { BUFFER_SIZES, isAgentDelegationTool } from '@config/constants.js';
import { logger, LogLevel } from '@services/Logger.js';
import { displayPath } from '@utils/pathUtils.js';
import { plural } from '@utils/format.js';
import { writeDebugExport } from '@utils/debugExport.js';
import { ask, failure, notice, open, report, type CommandResult } from './CommandResult.js';
import { describeActivity, describeAgentCalls, describeRequest, describeToolCalls } from './debugReports.js';
import { action, service, type CommandContext, type CommandSpec } from './spec.js';

const AGENT_CALLS = 5;
const COUNT = { name: 'count', optional: true } as const;

/** A whole number from 1, which every report takes to say how much. */
function countOf(typed: string | undefined, usual: number): number {
  if (typed === undefined) return usual;
  if (!/^[1-9]\d*$/.test(typed)) throw new Error(`"${typed}" is not a count. Use a whole number from 1.`);
  return Number(typed);
}

const callsOf = (context: CommandContext) => service(context, 'tool_call_history', 'The record of tool calls').getAll();

const askToSave = (what: string, save: () => CommandResult): CommandResult => ask({
  question: `Save ${what} to a file?`,
  effect: 'Keys and tokens are taken out. It can still include private prompts, code and tool output.',
  verb: 'Save',
  danger: false,
}, async () => save());

const saved = (file: string, contents: string): CommandResult => report(`Saved ${contents} to \`${displayPath(file)}\``);

export const debugCommand: CommandSpec = {
  name: 'debug',
  description: 'Look into what Ally did',
  category: 'Core',
  scope: 'primary-conversation',
  actions: [
    action({ run: () => open({ kind: 'diagnostics' }) }),
    action({
      name: 'calls',
      description: 'Show the last tool calls',
      args: [COUNT],
      run({ count }, context) {
        const calls = callsOf(context).slice(-countOf(count, BUFFER_SIZES.DEBUG_HISTORY_DEFAULT));
        return report(calls.length ? describeToolCalls(calls) : 'No tool calls yet.');
      },
    }),
    action({
      name: 'errors',
      description: 'Show the last tool calls that failed',
      args: [COUNT],
      run({ count }, context) {
        const calls = callsOf(context).filter(({ status }) => status === 'error').slice(-countOf(count, BUFFER_SIZES.DEBUG_HISTORY_DEFAULT));
        return report(calls.length ? describeToolCalls(calls) : 'No tool call has failed.');
      },
    }),
    action({
      name: 'dump',
      description: 'Save recent activity to a file',
      args: [COUNT],
      run({ count }, context) {
        const limit = countOf(count, BUFFER_SIZES.MAX_LOG_BUFFER_SIZE);
        const { agent } = context.route;
        return askToSave('recent activity', () => {
          const { text, entries } = describeActivity(agent, callsOf(context), limit);
          return saved(writeDebugExport('activity', text), plural(entries, 'entry', 'entries'));
        });
      },
    }),
    action({
      name: 'request',
      description: 'Save the last model request to a file',
      run(_, { route }) {
        const preview = route.agent.getLastRequestPreview();
        if (!preview) return failure('No model request was sent in this session yet');
        return askToSave('the last model request', () => {
          const snapshot = describeRequest(preview);
          const { messages, tools, estimatedTokens } = snapshot.metrics;
          return saved(writeDebugExport('request', snapshot),
            `a request with ${plural(messages, 'message')}, ${plural(tools, 'tool')} and about ${plural(estimatedTokens, 'token')}`);
        });
      },
    }),
    action({
      name: 'agent',
      description: 'Save what agents were asked and answered to a file',
      args: [COUNT],
      run({ count }, context) {
        const limit = countOf(count, AGENT_CALLS);
        const calls = callsOf(context).filter(({ toolName }) => isAgentDelegationTool(toolName)).slice(-limit);
        if (!calls.length) return failure('No agent was started in this session yet');
        return askToSave('agent prompts and responses', () =>
          saved(writeDebugExport('agents', describeAgentCalls(calls)), plural(calls.length, 'agent call')));
      },
    }),
    action({
      name: 'enable',
      description: 'Start debug logging',
      run() {
        logger.setLevel(LogLevel.DEBUG);
        return notice('Debug logging started');
      },
    }),
    action({
      name: 'disable',
      description: 'Stop debug logging',
      run() {
        logger.stopDebug();
        return notice('Debug logging stopped');
      },
    }),
  ],
};
