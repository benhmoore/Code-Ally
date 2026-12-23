/**
 * SessionTitleGenerator - Auto-generates descriptive session titles
 *
 * Uses LLM to generate concise, descriptive titles for conversation sessions
 * based on the recent discussion. Operates in background to avoid blocking.
 */

import { ModelClient } from '../llm/ModelClient.js';
import { Message, BackgroundTask } from '../types/index.js';
import { CancellableService } from '../types/CancellableService.js';
import { sessionDiscussion } from './conversationBounds.js';
import { logger } from './Logger.js';
import { TEXT_LIMITS } from '../config/constants.js';
import type { SessionManager } from './SessionManager.js';
import { truncateAnsiToWidth } from '../utils/terminalText.js';

/**
 * SessionTitleGenerator auto-generates session titles using LLM
 */
export class SessionTitleGenerator implements CancellableService, BackgroundTask {
  private modelClient: ModelClient;
  private readonly background = new Set<Promise<void>>();
  private closed = false;
  private generation = 0;
  private sessionManager: SessionManager;
  private pendingGenerations = new Set<string>();
  private aborts = new Set<AbortController>();
  private isGenerating: boolean = false;

  private enableGeneration: boolean;

  get isActive(): boolean {
    return this.isGenerating;
  }

  constructor(
    modelClient: ModelClient,
    sessionManager: SessionManager,
    enableGeneration: boolean = true
  ) {
    this.modelClient = modelClient;
    this.sessionManager = sessionManager;
    this.enableGeneration = enableGeneration;
  }

  /**
   * Enable or disable LLM-backed title generation at runtime.
   */
  setEnabled(enabled: boolean): void {
    this.enableGeneration = enabled;
  }

  /**
   * Create fallback title from last user message
   * Uses last user message truncated to SESSION_TITLE_MAX
   */
  private createFallbackTitle(messages: Message[]): string {
    // Find last user message (iterate backwards)
    const lastUserMessage = [...messages].reverse().find(msg => msg.role === 'user');

    if (!lastUserMessage) {
      return 'New Session';
    }

    // Normalize whitespace and truncate to SESSION_TITLE_MAX
    const content = lastUserMessage.content.trim();
    const cleanContent = content.replace(/\s+/g, ' ');

    return truncateAnsiToWidth(cleanContent, TEXT_LIMITS.SESSION_TITLE_MAX);
  }

  /**
   * Cancel any ongoing title generation
   *
   * Called before main agent starts processing to avoid resource competition.
   * The service will naturally retry later when a new session is created.
   */
  cancel(): void {
    this.generation++;
    for (const controller of this.aborts) controller.abort();
    // Pending ownership is released by settlement, never by cancellation.
  }

  /**
   * Title a session again from its recent conversation, replacing the title it has
   *
   * @param sessionName - Name of the session
   * @param messages - Full message array from the conversation
   * @param onComplete - Called when the title is done, unless the work was cancelled
   */
  regenerateTitleBackground(
    sessionName: string,
    messages: Message[],
    onComplete?: () => void
  ): void {
    if (this.closed) return;
    // Prevent duplicate regenerations
    if (this.pendingGenerations.has(sessionName)) {
      logger.debug(`[TITLE_GEN] ⏭️  Skipping - already regenerating title for ${sessionName}`);
      return;
    }

    logger.debug(`[TITLE_GEN] 🔄 Starting background title regeneration for session ${sessionName}`);
    this.pendingGenerations.add(sessionName);
    this.isGenerating = true;

    // Run in background
    const generation = this.generation;
    const operation = this.generateAndSaveTitleAsync(sessionName, messages)
      .catch(error => {
        // Ignore abort/interrupt errors (expected when cancelled)
        if (error.name === 'AbortError' || error.message?.includes('abort') || error.message?.includes('interrupt')) {
          logger.debug(`[TITLE_GEN] ⚠️  Regeneration cancelled for ${sessionName}`);
        } else {
          logger.error(`[TITLE_GEN] ❌ Regeneration failed for ${sessionName}:`, error);
        }
      })
      .finally(async () => {
        this.pendingGenerations.delete(sessionName);
        this.isGenerating = this.pendingGenerations.size > 0;
        logger.debug(`[TITLE_GEN] ✅ Regeneration completed for ${sessionName}`);
        if (onComplete && !this.closed && generation === this.generation) {
          await onComplete();
        }
      });
    this.background.add(operation);
    void operation.then(() => this.background.delete(operation), error => {
      this.background.delete(operation);
      logger.warn('[TITLE_GEN] Background completion failed:', error);
    });
  }

  /**
   * Generate and save title asynchronously
   */
  private async generateAndSaveTitleAsync(
    sessionName: string,
    messages: Message[]
  ): Promise<void> {
    const generation = this.generation;
    logger.debug(`[TITLE_GEN] 🔄 Regenerating title from ${messages.length} messages`);
    const title = await this.generateTitle(messages);
    if (this.closed || generation !== this.generation) return;
    logger.debug(`[TITLE_GEN] 📝 Generated title: "${title}"`);

    // Update session metadata using SessionManager's serialized write
    try {
      const success = await this.sessionManager.updateMetadata(sessionName, {
        title,
        lastTitleGeneratedAt: Date.now(),
      });

      if (success) {
        logger.debug(`[TITLE_GEN] 💾 Saved title to session ${sessionName}`);
      } else {
        logger.error(`[TITLE_GEN] ❌ Failed to save title for ${sessionName}: updateMetadata returned false`);
      }
    } catch (error) {
      logger.error(`[TITLE_GEN] ❌ Failed to save title for ${sessionName}:`, error);
      throw error;
    }
  }

  /**
   * Generate a title from the recent conversation
   *
   * @param input - Full conversation messages
   * @returns Generated title, or the last user message when the model gives none
   */
  async generateTitle(input: Message[]): Promise<string> {
    const messages = sessionDiscussion(input);
    // If generation is disabled, use fallback immediately
    if (!this.enableGeneration) {
      return this.createFallbackTitle(messages);
    }

    if (messages.length === 0) {
      return 'New Session';
    }

    const titlePrompt = this.buildTitlePrompt(messages.slice(-10));

    const abort = new AbortController();
    this.aborts.add(abort);
    try {
      const response = await this.modelClient.send(
        [{ role: 'user', content: titlePrompt }],
        {
          stream: false,
          suppressThinking: true, // Don't show thinking for background title generation
          signal: abort.signal,
        }
      );

      // Check if response was interrupted or had an error - don't process it
      if (response.interrupted || response.error) {
        logger.debug('[TITLE_GEN] ⚠️  Response was interrupted/error, skipping title generation');
        throw new Error('Generation interrupted or failed');
      }

      const title = response.content.trim();

      // Clean up title - remove quotes, limit length
      const cleanTitle = truncateAnsiToWidth(title.replace(/^["']|["']$/g, '').trim(), TEXT_LIMITS.SESSION_TITLE_MAX);

      return cleanTitle || 'New Session';
    } catch (error) {
      logger.debug('[TITLE_GEN] ❌ Failed to generate session title:', error);
      return this.createFallbackTitle(messages);
    } finally {
      this.aborts.delete(abort);
    }
  }

  /**
   * Build the prompt for title generation from recent messages
   */
  private buildTitlePrompt(messages: Message[]): string {
    const context = messages
      .map(msg => {
        const preview = msg.content.slice(0, 150).replace(/\s+/g, ' ');
        return `${msg.role}: ${preview}`;
      })
      .join('\n');

    return `Generate a concise, descriptive title (max 8 words) for this conversation based on the recent discussion:

${context}

Reply with ONLY the title, nothing else. No quotes, no punctuation at the end.`;
  }

  /**
   * Cleanup any pending operations
   */
  async cleanup(): Promise<void> {
    this.closed = true;
    this.cancel();
    await Promise.allSettled(this.background);
  }
}
