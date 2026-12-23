/**
 * Where a prompt goes. Every way of sending one ends here, whichever key or
 * conversation it came from, so that all of them do the same with it.
 *
 * | mode           | idle | during a turn                                        |
 * | -------------- | ---- | ---------------------------------------------------- |
 * | command        | runs | runs at once                                         |
 * | shell, memory  | runs | runs at once, next to the turn                       |
 * | chat           | sent | steers the turn; with attachments, queued and says so |
 *
 * With the intent `queue`, all of them wait for the end of the turn.
 */
import type { CommandHandler } from '@agent/CommandHandler.js';
import { confirmationOf } from '@agent/commands/CommandResult.js';
import { redactSensitiveConfigCommand, redactSensitiveConfigCommandsInText } from '@config/configCommandPrivacy.js';
import { PERMISSION_MESSAGES } from '@config/constants.js';
import { grantUserReferencedPaths } from '@security/UserReferencedPaths.js';
import type { CommandHistory } from '@services/CommandHistory.js';
import { confirmActivity } from '@services/confirmActivity.js';
import { isSubmittedPrompt } from '@services/conversationBounds.js';
import type { ConversationRoute } from '@services/ConversationRoute.js';
import { hasImageAttachments, resolveImageAttachments } from '@services/ImageAttachments.js';
import { logger } from '@services/Logger.js';
import { ModelCapabilitiesIndex } from '@services/ModelCapabilitiesIndex.js';
import { saveMemory } from '@services/projectMemory.js';
import type { ServiceRegistry } from '@services/ServiceRegistry.js';
import { UserToolRunner } from '@services/UserToolRunner.js';
import { ActivityEventType, type Message } from '@shared/index.js';
import { formatError } from '@utils/errorUtils.js';
import { generateMessageId } from '@utils/id.js';
import { fileToBase64 } from '@utils/imageUtils.js';
import { resolvePath } from '@utils/pathUtils.js';
import { sendTerminalNotification } from '@utils/terminal.js';
import type { SurfaceRequest } from '../pages/page.js';
import type { Notify } from '../shell/notices.js';
import { parsePrompt, type Mention, type ParsedPrompt } from './parsePrompt.js';

export type SubmitIntent = 'send' | 'queue' | 'background-and-send';

/** What a command result can ask of the terminal. */
export interface CommandTerminal {
  open(surface: SurfaceRequest): void;
  /** Put text in the prompt. */
  insert(text: string): void;
  /** Continue a saved session. Rejects with the reason when that fails. */
  resume(sessionId: string): Promise<void>;
  exit(): void;
}

export interface SubmitterDependencies {
  registry: ServiceRegistry;
  commands: CommandHandler | null;
  history?: CommandHistory;
  terminal: CommandTerminal;
  notify: Notify;
}

export interface Submitter {
  /**
   * Send a prompt to the conversation of `route`, also when the user looks at
   * another one by the time it runs. Undefined when it cannot be sent: the user
   * has been told why, and the prompt should stay where it is.
   */
  submit(intent: SubmitIntent, prompt: ParsedPrompt, route: ConversationRoute): Promise<void> | undefined;
  /** Give an agent an instruction, which is a message whatever it begins with. */
  instruct(text: string, route: ConversationRoute): Promise<void>;
  /** Start a turn the user did not ask for, about work that has finished. */
  wake(text: string, route: ConversationRoute): Promise<void>;
}

export const NO_MODEL = 'Choose a model: /config setup';
const FINISHED = 'This agent has finished: press esc to go back to main';

type Execute = (text: string, signal: AbortSignal) => Promise<void>;

/** What sets a message apart from one that the user wrote as it is. */
interface MessageOrigin {
  taskWake?: boolean;
  /** The command it comes from, which the conversation shows in its place. */
  command?: string;
  allowedTools?: readonly string[];
}

export function createSubmitter({ registry, commands, history, terminal, notify }: SubmitterDependencies): Submitter {
  const show = (route: ConversationRoute, message: Message) => route.agent.getSession().addDisplayMessage(message);
  const showError = (route: ConversationRoute, content: string) =>
    show(route, { role: 'assistant', content, metadata: { isError: true } });

  /** Without a signal it runs at once, and a prompt that it sends has to wait for its turn. */
  async function runCommand(text: string, route: ConversationRoute, signal?: AbortSignal): Promise<void> {
    // A command that answers in the conversation is shown above its answer.
    const answer = (content: string, metadata: Message['metadata']) => {
      show(route, { role: 'user', content: redactSensitiveConfigCommand(text) });
      show(route, { role: 'assistant', content: redactSensitiveConfigCommandsInText(content), metadata });
    };
    try {
      if (!commands) throw new Error('Commands are not ready yet');
      const run = () => commands.handleCommand(text, route);
      const result = await run();
      switch (result.kind) {
        case 'notice': confirmActivity(route.activityStream, result.text); break;
        case 'report': answer(result.markdown, { isCommandResponse: true }); break;
        case 'error': answer([result.message, result.usage && `Usage: ${result.usage}`].filter(Boolean).join('\n'), { isError: true }); break;
        case 'open': terminal.open(result.surface); break;
        case 'confirm': terminal.open({ kind: 'confirm', confirmation: confirmationOf(result, run, 'close') }); break;
        case 'insert': terminal.insert(result.text); break;
        case 'resume': await terminal.resume(result.sessionId); break;
        case 'exit': terminal.exit(); break;
        case 'submit':
          if (!route.agent.getModelClient().modelName) {
            notify(NO_MODEL, { failed: true });
            terminal.insert(text);
          } else if (signal) {
            await converse(result.prompt, [], route, signal, { command: text, allowedTools: result.allowedTools });
          } else {
            await deliver(text, route, false, perform(route));
          }
          break;
      }
    } catch (error) {
      answer(formatError(error), { isError: true });
    }
  }

  function remember(note: string, route: ConversationRoute): void {
    try {
      confirmActivity(route.activityStream, `Memory saved to ${saveMemory(note)}`);
    } catch (error) {
      notify(`Memory not saved: ${formatError(error)}`, { failed: true });
    }
  }

  const runShell = (prompt: ParsedPrompt, route: ConversationRoute, signal: AbortSignal): Promise<void> =>
    new UserToolRunner(route).runCommand(prompt.body, prompt.text.trim(), signal);

  /** Send a message and see its turn through. */
  async function converse(text: string, mentions: readonly Mention[], route: ConversationRoute, signal: AbortSignal,
    { taskWake = false, command, allowedTools }: MessageOrigin = {}): Promise<void> {
    if (signal.aborted) return;
    if (!route.isAvailable()) {
      notify(FINISHED, { failed: true });
      return;
    }
    const { agent } = route;
    const typed = command ?? text;
    if (!taskWake) grantUserReferencedPaths(typed);

    const showUnsent = (reason: string) => {
      show(route, { role: 'user', content: typed });
      showError(route, `Not sent, because ${reason}. Press ↑ to edit the message.`);
    };
    // A model that cannot see an image can still be told about its file.
    const images = await supportsImages(route) ? mentions.filter(({ kind }) => kind === 'image') : [];
    const attached = mentions.filter(mention => !images.includes(mention));
    let encoded: string[] | undefined;
    if (images.length || hasImageAttachments(text)) {
      try {
        // What the text numbers comes first, in the order it is named. A model
        // without vision gets those too: its client has another one describe them.
        encoded = [
          ...await resolveImageAttachments(text),
          ...await Promise.all([...new Set(images.map(({ path }) => resolvePath(path)))].map(path => fileToBase64(path))),
        ];
      } catch (error) {
        showUnsent(`an image could not be read: ${formatError(error)}`);
        return;
      }
    }
    if (signal.aborted) {
      if (!taskWake) showUnsent('it was interrupted');
      return;
    }

    // It would compete with this turn for the model.
    registry.get('session_title_generator')?.cancel();

    // A failed turn records its own explanation, which is not to be repeated.
    // One that an earlier turn recorded explains nothing about this one.
    const previousAudit = agent.getTurnSnapshot().errorAuditId;
    const isExplained = () => {
      const id = agent.getTurnSnapshot().errorAuditId;
      return !!id && id !== previousAudit && agent.getMessages().some(message => message.id === id && message.metadata?.isError === true);
    };
    let returned = false;
    try {
      const runner = new UserToolRunner(route);
      const response = await agent.sendMessage(text, {
        ...(taskWake && { taskWake }),
        ...(command && { submittedContent: command, allowedTools }),
        ...(attached.length && { attach: async () => {
          if (route.kind === 'primary') promoteNextTodo();
          await runner.attach(attached, signal);
        } }),
      }, encoded);
      returned = true;

      // An interruption can carry a reason of its own, such as a watchdog's.
      // Nothing else shows these, and the conversation would just go quiet.
      const { terminationReason, state } = agent.getTurnSnapshot();
      const failed = response === PERMISSION_MESSAGES.USER_FACING_DENIAL || response === PERMISSION_MESSAGES.USER_FACING_INTERRUPTION
        || terminationReason === 'interrupted' || state === 'failed';
      if (failed && !isExplained()) {
        showError(route, response === PERMISSION_MESSAGES.USER_FACING_INTERRUPTION && await hasChangedFiles(route)
          ? 'Interrupted. Tell Ally what to do instead. Use /undo to revert a change or press escape twice to rewind the conversation.'
          : response);
      }

      // What the model still has in view, which after a compaction is less than the transcript.
      const tokens = agent.getTokenManager();
      tokens.updateTokenCount(agent.getContextMessages());
      agent.getSession().setContextUsage(tokens.getContextUsagePercentage());
    } catch (error) {
      if (returned || !isExplained()) showError(route, `Error: ${formatError(error)}`);
    }
    sendTerminalNotification();
  }

  async function supportsImages({ agent }: ConversationRoute): Promise<boolean> {
    try {
      const { modelName, endpoint } = agent.getModelClient();
      const index = ModelCapabilitiesIndex.getInstance();
      await index.load();
      return index.getCapabilities(modelName, endpoint)?.supportsImages ?? true;
    } catch (error) {
      logger.debug('[SUBMIT] Assuming the model takes images:', error);
      return true;
    }
  }

  async function hasChangedFiles({ agent }: ConversationRoute): Promise<boolean> {
    const since = agent.getMessages().findLast(isSubmittedPrompt)?.timestamp;
    const patches = since && await registry.get('patch_manager')?.getPatchesSinceTimestamp(since);
    return !!patches && patches.length > 0;
  }

  /** New files usually belong to the next thing to do, so the list moves along. */
  function promoteNextTodo(): void {
    const todos = registry.get('todo_manager');
    const next = !todos?.getInProgressTodo() && todos?.getNextPendingTodo();
    if (todos && next) todos.setTodos(todos.getTodos().map(todo => todo.id === next.id ? { ...todo, status: 'in_progress' } : todo));
  }

  /** Do what a prompt says, once it is its turn. */
  const perform = (route: ConversationRoute): Execute => async (text, signal) => {
    // The text can have been edited in the queue.
    const prompt = parsePrompt(text);
    switch (prompt.mode) {
      case 'command': return runCommand(prompt.text.trim(), route, signal);
      case 'shell': return runShell(prompt, route, signal);
      case 'memory': return remember(prompt.body, route);
      case 'chat': return converse(prompt.body, prompt.mentions, route, signal);
    }
  };

  /** Hand a message to the turn in progress, or else to the next one. */
  async function deliver(text: string, route: ConversationRoute, steer: boolean, execute: Execute): Promise<void> {
    const { kind } = await route.agent.getSession().submit(text, { mode: steer ? 'auto' : 'follow_up', pausable: true, execute });
    if (kind !== 'steered') return;
    grantUserReferencedPaths(text);
    route.activityStream.emit({
      id: `interjection-${generateMessageId()}`,
      type: ActivityEventType.USER_INTERJECTION,
      timestamp: Date.now(),
      parentId: 'root',
      data: { message: text, targetAgent: route.kind === 'primary' ? 'main' : route.id },
    });
  }

  const report = (work: Promise<void>): Promise<void> =>
    work.catch((error: unknown) => notify(`Not sent: ${formatError(error)}`, { failed: true }));

  return {
    submit(intent, prompt, route) {
      const text = prompt.text.trim();
      if (!prompt.body) return undefined;
      if (!route.isAvailable()) {
        notify(FINISHED, { failed: true });
        return undefined;
      }
      if (prompt.mode === 'chat' && !route.agent.getModelClient().modelName) {
        notify(NO_MODEL, { failed: true });
        return undefined;
      }
      // Its writing to disk is its own affair.
      history?.addCommand(text);
      if (intent === 'background-and-send') registry.get('bash_process_manager')?.backgroundForeground(route.agent.getInstanceId());

      if (intent !== 'queue') {
        if (prompt.mode === 'command') return runCommand(text, route);
        if (prompt.mode === 'memory') return Promise.resolve(remember(prompt.body, route));
        if (prompt.mode === 'shell') return report(route.agent.getSession().runBeside(signal => runShell(prompt, route, signal)));
      }
      // Steering carries text only, so what comes with files waits for a turn of its own.
      const attachments = prompt.mode === 'chat' && (prompt.mentions.length > 0 || hasImageAttachments(text));
      if (attachments && intent !== 'queue' && route.agent.canAcceptSteering()) {
        notify('Queued: a message with files is sent when the turn ends');
      }
      return report(deliver(text, route, intent !== 'queue' && !attachments, perform(route)));
    },
    instruct: (text, route) => report(deliver(text, route, true, (message, signal) => converse(message, [], route, signal))),
    wake: (text, route) => route.agent.getSession().submit(text, {
      mode: 'internal', execute: (message, signal) => converse(message, [], route, signal, { taskWake: true }),
    }).then(() => undefined),
  };
}
