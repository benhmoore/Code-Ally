/**
 * useInputHandlers - Handle user input, interjections, and bash shortcuts
 *
 * This hook consolidates all input handling logic including:
 * - Regular user messages
 * - Slash commands
 * - Bash shortcuts (! prefix)
 * - Memory shortcuts (# prefix) - saves to the project instructions file
 * - File/directory mentions (@ prefix) - attached as context before the message
 * - User interjections (mid-response messages)
 *
 * The hook parses input and routes it; it owns no orchestration of its own.
 * The `!` and `#` shortcuts are executed by UserShortcutService, and `@file` /
 * `@dir` mentions by MentionAttachmentService. Those services own the tool
 * execution, tool-result construction, event emission and history mutation.
 */

import { isSubmittedPrompt } from '@services/conversationBounds.js';
import { confirmActivity } from '@services/confirmActivity.js';
import { useCallback } from 'react';
import { CommandHandler } from '@agent/CommandHandler.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { AppActions } from '../contexts/AppContext.js';
import { ActivityEventType } from '@shared/index.js';
import { logger } from '@services/Logger.js';
import { PERMISSION_MESSAGES } from '@config/constants.js';
import { sendTerminalNotification } from '../../utils/terminal.js';
import { fileToBase64, isImageFile } from '@utils/imageUtils.js';
import { formatError } from '@utils/errorUtils.js';
import { resolvePath } from '@utils/pathUtils.js';
import { hasImageAttachments, resolveImageAttachments } from '@services/ImageAttachments.js';
import { grantUserReferencedPaths } from '@security/UserReferencedPaths.js';
import { ModelCapabilitiesIndex } from '@services/ModelCapabilitiesIndex.js';
import { UserShortcutService } from '@services/UserShortcutService.js';
import { MentionAttachmentService } from '@services/MentionAttachmentService.js';
import { confirmationOf } from '@agent/commands/CommandResult.js';
import type { SurfaceRequest } from '../pages/page.js';
import type { ConversationRoute } from '@services/ConversationRoute.js';
import type { Message } from '@shared/index.js';
import { redactSensitiveConfigCommand, redactSensitiveConfigCommandsInText } from '@config/configCommandPrivacy.js';

/**
 * Input handler functions
 */
export interface InputHandlers {
  /** Handle regular user input (messages, commands, bash shortcuts) */
  handleInput: (input: string, mentions?: { files?: string[]; images?: string[]; directories?: string[] }) => Promise<void>;
  handleTaskWake: (input: string) => Promise<void>;
  /** Handle user interjection (submitting message mid-response) */
  handleInterjection: (message: string) => Promise<void>;
  handleBackgroundAndSubmit: InputHandlers['handleInput'];
  handleFollowUp: (input: string, mentions?: { files?: string[]; images?: string[]; directories?: string[] }) => Promise<void>;
}

/** What a command result can ask of the terminal. */
export interface CommandTerminal {
  open(surface: SurfaceRequest): void;
  /** Put text in the prompt. */
  insert(text: string): void;
  /** Continue a saved session. Rejects with the reason when that fails. */
  resume(sessionId: string): Promise<void>;
}

/**
 * Create input handler functions
 *
 * @param commandHandler - The command handler instance
 * @param route - Immutable target conversation and its scoped activity stream
 * @param actions - App context actions
 * @param terminal - Where command results go that are not messages
 * @returns Input handler functions
 *
 * @example
 * ```tsx
 * const { handleInput, handleInterjection } = useInputHandlers(
 *   commandHandler,
 *   route,
 *   actions,
 *   terminal
 * );
 *
 * <InputPrompt
 *   onSubmit={handleInput}
 *   onInterjection={handleInterjection}
 * />
 * ```
 */
export const useInputHandlers = (
  commandHandler: CommandHandler | null,
  route: ConversationRoute,
  actions: AppActions,
  terminal: CommandTerminal,
): InputHandlers => {
  const ensureRouteAvailable = useCallback(() => {
    if (route.isAvailable()) return true;
    actions.addMessage({
      role: 'assistant',
      content: 'That delegated conversation has already finished. Return to main and resend your message.',
      metadata: { isError: true },
    });
    return false;
  }, [actions, route]);

  const addDisplayMessage = useCallback((message: Message) => {
    if (route.kind === 'primary') {
      actions.addMessage(message);
      return;
    }
    route.activityStream.emit({
      id: `display-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      type: ActivityEventType.CONVERSATION_DISPLAY_MESSAGE,
      timestamp: Date.now(),
      data: { message },
    });
  }, [actions, route]);

  /** False when the input is not a command. */
  const runCommand = useCallback(async (input: string): Promise<boolean> => {
    if (!commandHandler) return false;
    // A command that answers in the conversation is shown above its answer.
    const answer = (content: string, metadata: Message['metadata']) => {
      addDisplayMessage({ role: 'user', content: redactSensitiveConfigCommand(input) });
      addDisplayMessage({ role: 'assistant', content: redactSensitiveConfigCommandsInText(content), metadata });
    };
    try {
      const messages = route.agent.getMessages().filter(message => message.role !== 'system') as Message[];
      const run = () => commandHandler.handleCommand(input, messages, { route });
      const result = await run();
      if (!result) return false;
      switch (result.kind) {
        case 'none': break;
        case 'notice': confirmActivity(route.activityStream, result.text); break;
        case 'report': answer(result.markdown, { isCommandResponse: true }); break;
        case 'error': answer(result.message, { isError: true }); break;
        case 'open': terminal.open(result.surface); break;
        case 'confirm': terminal.open({ kind: 'confirm', confirmation: confirmationOf(result, run, 'close') }); break;
        case 'insert': terminal.insert(result.text); break;
        case 'resume': await terminal.resume(result.sessionId); break;
      }
    } catch (error) {
      answer(formatError(error), { isError: true });
    }
    return true;
  }, [addDisplayMessage, commandHandler, route, terminal]);

  /**
   * Handle user input (messages, commands, bash shortcuts)
   */
  const executeInput = useCallback(async function executeInput(input: string, mentions?: { files?: string[]; images?: string[]; directories?: string[] }, signal?: AbortSignal, { taskWake = false } = {}): Promise<void> {
    if (signal?.aborted) return;
    if (!ensureRouteAvailable()) return;
    const serviceRegistry = ServiceRegistry.getInstance();
    const { agent, activityStream } = route;
    // Views project the Agent transcript, so durable user
    // echoes arrive through CONVERSATION_MESSAGE_ADDED. Presentation-only
    // errors and responses still use the route-local display channel.
    const shortcutMessageSink = (message: Message) => {
      if (message.role === 'user' && trimmed.startsWith('!')) return;
      addDisplayMessage(message);
    };

    logger.debug('[INPUT_HANDLER]', 'Handling input with agent:', agent.getInstanceId());

    const trimmed = input.trim();

    const createMentionService = () =>
      new MentionAttachmentService(
        agent.getToolManager(),
        activityStream,
        route.kind === 'primary' ? serviceRegistry.get('todo_manager') : null,
      );

    // Check for bash shortcuts (! prefix)
    if (trimmed.startsWith('!')) {
      const bashCommand = trimmed.slice(1).trim();

      if (bashCommand) {
        const shortcutService = new UserShortcutService(
          agent.getToolManager(),
          activityStream
        );
        await shortcutService.runBashShortcut(bashCommand, agent, shortcutMessageSink, signal);
        return;
      }
    }

    // Check for memory shortcuts (# prefix) - saves to the project instructions file
    if (trimmed.startsWith('#')) {
      const memoryContent = trimmed.slice(1).trim();

      if (memoryContent) {
        const shortcutService = new UserShortcutService(
          agent.getToolManager(),
          activityStream
        );
        shortcutService.saveMemoryShortcut(memoryContent, shortcutMessageSink);
        return;
      }
    }

    if (trimmed.startsWith('/') && await runCommand(trimmed)) return;

    // Add user message
    if (trimmed) {
      // Files and directories the user names in their message become readable,
      // even outside the project (read-only; see UserReferencedPaths).
      grantUserReferencedPaths(trimmed);

      // Filter mentions to only include files/images/directories still present in the input text
      // This handles cases where user completed a path but then deleted it
      const filteredMentions = {
        ...(mentions?.files && { files: mentions.files.filter(filePath => trimmed.includes(filePath)) }),
        ...(mentions?.images && { images: mentions.images.filter(imagePath => trimmed.includes(imagePath)) }),
        ...(mentions?.directories && { directories: mentions.directories.filter(dirPath => trimmed.includes(dirPath)) }),
      };

      // Check if current model supports images
      let modelSupportsImages = true; // Default to true if we can't determine
      try {
        const modelClient = agent.getModelClient();
        const capabilitiesIndex = ModelCapabilitiesIndex.getInstance();
        await capabilitiesIndex.load();
        const capabilities = capabilitiesIndex.getCapabilities(modelClient.modelName, modelClient.endpoint);
        if (capabilities) modelSupportsImages = capabilities.supportsImages;
      } catch (error) {
        logger.debug('[INPUT] Failed to check model image support, assuming supported:', error);
      }

      // If model doesn't support images, treat image paths as regular files
      if (!modelSupportsImages && filteredMentions?.images && filteredMentions.images.length > 0) {
        // Move images to files array so they're treated as regular file paths
        filteredMentions.files = [...(filteredMentions.files || []), ...filteredMentions.images];
        filteredMentions.images = [];
        logger.debug('[INPUT] Model does not support images, treating image paths as files');
      }

      // Process images if present and model supports them
      let base64Images: string[] | undefined;
      if (hasImageAttachments(trimmed) || filteredMentions.images?.length) {
        try {
          // Convert all image paths to base64
          // [Image #n] attachments come first, in the order the text names them.
          // A text-only model still gets them: the model client routes them to
          // the vision model, or warns that they were left out.
          base64Images = [
            ...await resolveImageAttachments(trimmed),
            ...await Promise.all((filteredMentions.images ?? []).map(imagePath => fileToBase64(resolvePath(imagePath)))),
          ];
        } catch (error) {
          // If image conversion fails, show error but continue
          addDisplayMessage({
            role: 'assistant',
            content: `Error loading image: ${error instanceof Error ? error.message : 'Unknown error'}`,
          });
          return;
        }
      }

      // Handle file mentions - execute read tool before sending user message
      // Filter out image files only if model supports images (they're processed separately above)
      const readableFiles = modelSupportsImages
        ? (filteredMentions?.files?.filter(filePath => !isImageFile(filePath)) || [])
        : (filteredMentions?.files || []);

      if (readableFiles.length > 0) {
        const outcome = await createMentionService().attachFiles(
          readableFiles,
          agent,
          addDisplayMessage,
          signal
        );
        if (outcome === 'aborted') {
          return;
        }
      }

      // Handle directory mentions - execute tree tool before sending user message
      if (filteredMentions?.directories && filteredMentions.directories.length > 0) {
        const outcome = await createMentionService().attachDirectories(
          filteredMentions.directories,
          agent,
          addDisplayMessage,
          signal
        );
        if (outcome === 'aborted') {
          return;
        }
      }

      if (signal?.aborted) return;

      // Cancel any ongoing background LLM tasks (idle messages, title generation)
      // This must be done BEFORE calling agent.sendMessage() to avoid resource competition
      //
      // Retry behavior:
      // - IdleMessageGenerator: Will naturally retry every 60s when idle (StatusIndicator)
      // - SessionTitleGenerator: Will retry when next new session is created (low priority)
      const services = [
        serviceRegistry.get('idle_message_generator'),
        serviceRegistry.get('session_title_generator'),
      ].filter(Boolean);

      for (const service of services) {
        if (typeof (service as any).cancel === 'function') {
          (service as any).cancel();
        }
      }

      // A backend failure audit is canonical transcript content. Only the
      // turn that produced a new audit owns that presentation; preparation
      // errors must not be hidden by an earlier turn's audit.
      const previousAuditId = agent.getTurnSnapshot().errorAuditId;
      const failureAlreadyPresented = () => {
        const id = agent.getTurnSnapshot().errorAuditId;
        return !!id && id !== previousAuditId && agent.getMessages().some(message =>
          message.id === id && message.metadata?.isError === true);
      };

      // Send to agent for processing
      let requestReturned = false;
      try {
        logger.debug('[INPUT_HANDLER]', 'Sending message to agent:', agent.getInstanceId());
        const response = await agent.sendMessage(trimmed, taskWake ? { taskWake: true } : undefined, base64Images);
        requestReturned = true;
        logger.debug('[INPUT_HANDLER]', 'Received response (length:', response?.length || 0, ')');

        // Check if response is an error message that should be styled in red
        // Some internal interruptions carry a specific reason (for example an
        // activity-watchdog timeout) instead of the generic interruption text.
        // They are not emitted as normal assistant message events, so filtering
        // them here leaves the conversation visibly idle with no explanation.
        const turnWasInterrupted = agent.getTurnSnapshot().terminationReason === 'interrupted';
        const isError = response === PERMISSION_MESSAGES.USER_FACING_DENIAL ||
                       response === PERMISSION_MESSAGES.USER_FACING_INTERRUPTION ||
                       turnWasInterrupted ||
                       agent.getTurnSnapshot().state === 'failed';

        // Add assistant response for error messages only
        // Normal responses are added via ASSISTANT_MESSAGE_COMPLETE event for proper interleaving
        if (isError && !failureAlreadyPresented()) {
          let messageContent: string = response;

          // For interruptions, check if there are file changes and provide helpful guidance
          if (response === PERMISSION_MESSAGES.USER_FACING_INTERRUPTION) {
            const patchManager = serviceRegistry.get('patch_manager');

            if (patchManager) {
              const lastUserMessage = agent.getMessages().findLast(isSubmittedPrompt);
              if (lastUserMessage?.timestamp) {
                // Check if there are any patches since the last user message
                const patches = await (patchManager as any).getPatchesSinceTimestamp(lastUserMessage.timestamp);

                if (patches && patches.length > 0) {
                  messageContent = 'Interrupted. Tell Ally what to do instead. Use /undo to revert a change or press escape twice to rewind the conversation.';
                }
              }
            }
          }

          addDisplayMessage({
            role: 'assistant',
            content: messageContent,
            metadata: { isError: true },
          });
        } else if (response && response.trim().length > 0) {
          // Normal responses are already rendered by ASSISTANT_MESSAGE_COMPLETE.
          // Record the handoff without implying that user-visible content was
          // discarded; adding it here would duplicate the rendered message.
          logger.debug('[UI_INPUT_HANDLER] Response already rendered by activity stream. Length:', response.length, 'Preview:', response.substring(0, 100));
        }

        // Update TokenManager and context usage
        const tokenManager = agent.getTokenManager();
        // Recalculate from the model's compacted window. The complete
        // transcript is UI history and must not re-inflate context usage.
        const agentMessages = agent.getContextMessages();
        tokenManager.updateTokenCount(agentMessages);
        if (route.kind === 'primary') {
          actions.setContextUsage(tokenManager.getContextUsagePercentage());
        }

        // Send terminal bell/badge notification
        sendTerminalNotification();
      } catch (error) {
        if (requestReturned || !failureAlreadyPresented()) {
          addDisplayMessage({
            role: 'assistant',
            content: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
            metadata: { isError: true },
          });
        }

        // Send terminal bell/badge notification
        sendTerminalNotification();
      }
    }
  }, [addDisplayMessage, ensureRouteAvailable, runCommand, route, actions]);

  const handleTaskWake = useCallback((input: string) => {
    return route.agent.getSession().submit(input, {
      mode: 'internal',
      execute: (text, signal) => executeInput(text, undefined, signal, { taskWake: true }),
    }).then(() => undefined);
  }, [route, executeInput]);

  const handleFollowUp = useCallback((input: string, mentions?: { files?: string[]; images?: string[]; directories?: string[] }) => {
    if (!ensureRouteAvailable()) return Promise.resolve();
    return route.agent.getSession().submit(input, { mode: 'follow_up', execute: (text, signal) => executeInput(text, mentions, signal) }).then(() => undefined);
  }, [ensureRouteAvailable, route, executeInput]);

  const handleInput = useCallback((input: string, mentions?: { files?: string[]; images?: string[]; directories?: string[] }) => {
    return input.trim().startsWith('/') ? executeInput(input, mentions) : handleFollowUp(input, mentions);
  }, [executeInput, handleFollowUp]);

  /**
   * Handle user interjection (submitting message mid-response)
   */
  const handleInterjection = useCallback(async (message: string) => {
    if (!ensureRouteAvailable()) return;
    const { agent, activityStream } = route;

    // Steering carries text only, so a message with images waits its turn.
    if (agent.canAcceptSteering?.() === false || hasImageAttachments(message)) {
      await handleFollowUp(message);
      return;
    }

    logger.debug('[APP] Handling interjection:', redactSensitiveConfigCommand(message));

    logger.debug('[APP] Routing interjection to selected conversation:', route.id);
    const admission = await agent.getSession().submit(message);
    if (admission.kind !== 'steered') return;

    const parentId = 'root';
    const targetAgent = route.kind === 'primary' ? 'main' : route.id;

    // Emit event for UI
    activityStream.emit({
      id: `interjection-${Date.now()}`,
      type: ActivityEventType.USER_INTERJECTION,
      timestamp: Date.now(),
      parentId: parentId,
      data: {
        message,
        targetAgent,
      },
    });
  }, [ensureRouteAvailable, route, handleFollowUp]);

  const handleBackgroundAndSubmit = useCallback((input: string, mentions?: { files?: string[]; images?: string[]; directories?: string[] }) => {
    if (!ensureRouteAvailable()) return Promise.resolve();
    ServiceRegistry.getInstance().get('bash_process_manager')?.backgroundForeground(route.agent.getInstanceId());
    return handleInput(input, mentions);
  }, [ensureRouteAvailable, route, handleInput]);

  return {
    handleInput,
    handleTaskWake,
    handleBackgroundAndSubmit,
    handleInterjection,
    handleFollowUp,
  };
};
