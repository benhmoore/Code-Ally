/**
 * ActivityStream - Event-driven activity stream for tool calls, agents, and thoughts
 *
 * This is the core event system that enables React components to subscribe to
 * tool execution events without tight coupling. Inspired by Gemini-CLI's approach.
 */

import { ActivityEvent, ActivityEventType, ActivityCallback } from '../types/index.js';
import { logger } from './Logger.js';

interface ActivityStreamState {
  sequence: number;
  recentEvents: ActivityEvent[];
  recentEventBytes: number;
  /** Shared by a root stream and all of its scoped descendants. */
  treeObservers: Set<ActivityCallback>;
}

export class ActivityStream {
  private listeners: Map<ActivityEventType | string, Set<ActivityCallback>>;
  private parentId?: string;
  private readonly state: ActivityStreamState;

  /**
   * Maximum listeners allowed per event type before warning about potential memory leak
   * This threshold helps detect scenarios where listeners accumulate without cleanup
   */
  private readonly MAX_LISTENERS_PER_TYPE = 50;
  private readonly MAX_RECENT_EVENTS = 500;
  private readonly MAX_RECENT_EVENT_BYTES = 4 * 1024 * 1024;
  private readonly MAX_RETAINED_EVENT_BYTES = 256 * 1024;

  constructor(
    parentId?: string,
    state?: ActivityStreamState
  ) {
    this.listeners = new Map();
    this.parentId = parentId;
    this.state = state ?? { sequence: 0, recentEvents: [], recentEventBytes: 0, treeObservers: new Set() };
  }

  /**
   * Emit an event to all registered listeners
   *
   * Optimized for performance:
   * - Single-pass iteration combining type-specific and wildcard listeners
   * - Cached listener lookups to avoid repeated Map access
   * - Centralized error handling
   */
  emit<T extends ActivityEventType>(event: ActivityEvent<T>): void {
    // Debug logging for ASSISTANT_MESSAGE_COMPLETE events
    if (event.type === ActivityEventType.ASSISTANT_MESSAGE_COMPLETE) {
      logger.debug('[ACTIVITY_STREAM]', 'emit() called for', event.type);
      logger.debug('[ACTIVITY_STREAM]', 'Parent ID:', this.parentId || 'none');
    }

    // If this is a scoped stream, ensure the event has the parent ID
    if (this.parentId && !event.parentId) {
      event.parentId = this.parentId;
    }

    if (event.sequence === undefined) {
      event.sequence = ++this.state.sequence;
    } else {
      this.state.sequence = Math.max(this.state.sequence, event.sequence);
    }
    const serialized = JSON.stringify(event);
    const eventBytes = Buffer.byteLength(serialized);
    const retainedEvent = eventBytes <= this.MAX_RETAINED_EVENT_BYTES
      ? event as unknown as ActivityEvent
      : {
          id: event.id,
          type: event.type,
          timestamp: event.timestamp,
          sequence: event.sequence,
          parentId: event.parentId,
          data: { retentionOmitted: true, originalBytes: eventBytes },
        } as ActivityEvent;
    const retainedBytes = eventBytes <= this.MAX_RETAINED_EVENT_BYTES
      ? eventBytes
      : Buffer.byteLength(JSON.stringify(retainedEvent));
    this.state.recentEvents.push(retainedEvent);
    this.state.recentEventBytes += retainedBytes;
    while (this.state.recentEvents.length > this.MAX_RECENT_EVENTS
      || this.state.recentEventBytes > this.MAX_RECENT_EVENT_BYTES) {
      const removed = this.state.recentEvents.shift();
      if (!removed) break;
      this.state.recentEventBytes = Math.max(
        0,
        this.state.recentEventBytes - Buffer.byteLength(JSON.stringify(removed))
      );
    }

    // Single-pass iteration: collect both type-specific and wildcard listeners
    // This reduces iteration overhead and Map lookups from 2 to 1
    const typeListeners = this.listeners.get(event.type);
    const wildcardListeners = this.listeners.get('*');

    // Debug logging for ASSISTANT_MESSAGE_COMPLETE events
    if (event.type === ActivityEventType.ASSISTANT_MESSAGE_COMPLETE) {
      logger.debug('[ACTIVITY_STREAM]', 'Type listeners:', typeListeners?.size || 0);
      logger.debug('[ACTIVITY_STREAM]', 'Wildcard listeners:', wildcardListeners?.size || 0);
    }

    // Call type-specific listeners first to maintain semantic order
    if (typeListeners) {
      for (const callback of typeListeners) {
        try {
          callback(event as unknown as ActivityEvent);
        } catch (error) {
          logger.error(`Error in activity stream listener:`, error);
        }
      }
    }

    // Then call wildcard listeners
    if (wildcardListeners) {
      for (const callback of wildcardListeners) {
        try {
          callback(event as unknown as ActivityEvent);
        } catch (error) {
          logger.error(`Error in activity stream listener:`, error);
        }
      }
    }

    for (const callback of [...this.state.treeObservers]) {
      try {
        callback(event as unknown as ActivityEvent);
      } catch (error) {
        logger.error(`Error in activity stream tree observer:`, error);
      }
    }
  }

  /**
   * Observe every event emitted on this stream or any stream scoped from the
   * same root, exactly once per emit. Scoped streams keep their own listeners
   * (a delegate's events do not reach the parent's subscribers); this is the
   * tap for cross-cutting accounting such as session cost.
   */
  observeTree(callback: ActivityCallback): () => void {
    this.state.treeObservers.add(callback);
    return () => { this.state.treeObservers.delete(callback); };
  }

  /**
   * Subscribe to a specific event type
   *
   * IMPORTANT: Always call the returned unsubscribe function when done listening!
   * Failure to unsubscribe will cause memory leaks in long-running sessions.
   *
   * React components should use useActivityEvent hook which handles cleanup automatically.
   * For other contexts, ensure you call unsubscribe in cleanup/destructor methods.
   *
   * @param eventType - The event type to listen for, or '*' for all events
   * @param callback - The callback to invoke when the event is emitted
   * @returns Unsubscribe function - MUST be called to prevent memory leaks
   *
   * @example
   * ```typescript
   * const unsubscribe = stream.subscribe(ActivityEventType.TOOL_CALL_START, (event) => {
   *   console.log('Tool started:', event);
   * });
   *
   * // Later, when done listening:
   * unsubscribe();
   * ```
   */
  subscribe<T extends ActivityEventType>(
    eventType: T,
    callback: ActivityCallback<T>
  ): () => void;
  subscribe(eventType: '*', callback: ActivityCallback): () => void;
  subscribe(
    eventType: ActivityEventType | '*',
    callback: ActivityCallback
  ): () => void {
    if (!this.listeners.has(eventType)) {
      this.listeners.set(eventType, new Set());
    }

    const callbacks = this.listeners.get(eventType)!;
    callbacks.add(callback);

    // Warn if listener count exceeds threshold (potential memory leak)
    if (callbacks.size > this.MAX_LISTENERS_PER_TYPE) {
      logger.warn(
        `[ACTIVITY_STREAM] High listener count (${callbacks.size}) for event type '${String(eventType)}'. ` +
        `This may indicate a memory leak. Ensure all subscribers call unsubscribe() when done.`
      );
    }

    // Return unsubscribe function
    return () => {
      callbacks.delete(callback);
      if (callbacks.size === 0) {
        this.listeners.delete(eventType);
      }
    };
  }

  /**
   * Create a scoped activity stream for nested contexts (e.g., sub-agents)
   *
   * Events emitted from the scoped stream will automatically include the parent ID,
   * allowing parent components to filter events from specific child contexts.
   *
   * @param parentId - The parent context identifier
   * @returns A new scoped ActivityStream
   */
  createScoped(parentId: string): ActivityStream {
    return new ActivityStream(parentId, this.state);
  }

  /** Return a snapshot of the newest events, optionally filtered by type. */
  getRecentEvents(limit = 100, eventType?: ActivityEventType): ActivityEvent[] {
    const safeLimit = Math.max(0, Math.min(limit, this.MAX_RECENT_EVENTS));
    const events = eventType
      ? this.state.recentEvents.filter((event) => event.type === eventType)
      : this.state.recentEvents;
    return events.slice(-safeLimit);
  }

  /**
   * Get the parent ID for this scoped stream
   */
  getParentId(): string | undefined {
    return this.parentId;
  }

  /**
   * Clean up all event listeners and release resources
   *
   * This method should be called when:
   * - An Agent is destroyed (in Agent.cleanup())
   * - A scoped ActivityStream is no longer needed
   * - The application is shutting down
   *
   * IMPORTANT: After calling cleanup(), this ActivityStream should not be used again.
   * Create a new instance if you need to listen to events after cleanup.
   */
  cleanup(): void {
    const totalListeners = Array.from(this.listeners.values())
      .reduce((sum, set) => sum + set.size, 0);

    if (totalListeners > 0) {
      logger.debug(
        `[ACTIVITY_STREAM] Cleaning up ActivityStream` +
        (this.parentId ? ` (scoped: ${this.parentId})` : ' (root)') +
        ` - removing ${totalListeners} listeners across ${this.listeners.size} event types`
      );
    }

    this.listeners.clear();
  }

  /**
   * Get the total number of active listeners across all event types
   */
  getListenerCount(): number {
    let count = 0;
    this.listeners.forEach(callbacks => {
      count += callbacks.size;
    });
    return count;
  }

  /**
   * Get detailed listener statistics for monitoring and debugging
   *
   * Useful for:
   * - Detecting memory leaks (high listener counts)
   * - Monitoring event system health
   * - Debugging event subscription issues
   *
   * @returns Array of event types with their listener counts, sorted by count (descending)
   */
  getListenerStats(): Array<{ eventType: string; count: number }> {
    return Array.from(this.listeners.entries())
      .map(([eventType, callbacks]) => ({
        eventType: String(eventType),
        count: callbacks.size,
      }))
      .sort((a, b) => b.count - a.count); // Sort by count descending
  }
}

/**
 * Global activity stream instance
 *
 * This can be used as a default stream, but in most cases you should
 * pass the stream through React context to enable proper scoping.
 */
export const globalActivityStream = new ActivityStream();
