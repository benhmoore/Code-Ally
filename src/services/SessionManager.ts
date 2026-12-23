/**
 * SessionManager - Manages conversation session persistence
 *
 * Handles creating, loading, saving, and cleaning up conversation sessions.
 * Sessions are stored as JSON files under ~/.ally/projects/<key>/sessions/, keyed by project path.
 *
 * Features:
 * - Session CRUD operations
 * - Auto-cleanup of old sessions
 * - Session info retrieval with display names
 * - Current session tracking
 */

import { UserError } from '../utils/UserError.js';
import { promises as fs } from 'fs';
import { join } from 'path';
import { createHash } from 'crypto';
import { getProjectSessionsDir } from '../config/paths.js';
import { Session, SessionInfo, Message, IService, type StartedWork, type TaskEnd, type TranscriptPage } from '../types/index.js';
import { generateShortId } from '../utils/id.js';
import type { TodoItem } from './TodoManager.js';
import { sessionDiscussion } from './conversationBounds.js';
import { logger } from './Logger.js';
import { TEXT_LIMITS, BUFFER_SIZES } from '../config/constants.js';
import { atomicWriteFile } from '../utils/atomicFile.js';
import { formatError } from '../utils/errorUtils.js';
import { JsonFile } from '../utils/jsonFile.js';
import { ProcessLock } from '../utils/ProcessLock.js';
import { markRecord, marksOf } from '../utils/conversationMarks.js';
import { migrateRecord, stampVersion } from '../utils/versionedStore.js';
import { SESSION_SCHEMA } from '../config/schemas.js';
import type { ConversationCheckpointV1, ProviderCheckpointState } from '../agent/compaction/types.js';
import { checkpointSourceDigest } from '../agent/compaction/CheckpointReducer.js';
import { isPersistentMessage, persistentMessages } from '../utils/messagePersistence.js';
import { SessionUsageLedger, normalizeUsage, trackModelUsage, type SessionUsageTotals } from './SessionUsage.js';
import type { ActivityStream } from './ActivityStream.js';
import { truncateAnsiToWidth } from '../utils/terminalText.js';

/**
 * Configuration for SessionManager
 */
export interface SessionManagerConfig {
  /** Maximum number of sessions to keep before auto-cleanup */
  maxSessions?: number;
  /** Override the sessions storage directory (primarily for tests) */
  sessionsDir?: string;
  /** False leaves a conversation unsaved until it is given a session. */
  createsSessions?: boolean;
}

/**
 * SessionManager handles all session persistence operations
 */
interface AutoSaveSnapshot {
  sessionName: string;
  updates: Partial<Session>;
  failed?: boolean;
  readMessages?: () => readonly Message[];
}

/** The start of a message, on one line. */
const previewOf = ({ content }: Message): string => truncateAnsiToWidth(content.trim().replace(/\s+/g, ' '), 60);

export class SessionManager implements IService {
  private static readonly TRANSCRIPT_SEGMENT_MESSAGES = 64;
  private currentSession: string | null = null;
  // In-flight implicit session creation, so concurrent auto-saves share one session
  private sessionCreationInFlight: Promise<string> | null = null;
  private sessionsDir: string;
  private maxSessions: number;
  readonly createsSessions: boolean;

  // Write queue to serialize file operations and prevent race conditions
  // Uses pure promise chaining - each new write waits for the previous one to complete
  // This creates a serial queue without explicit locks or busy-wait loops
  private writeQueue: Map<string, Promise<void>> = new Map();
  /** The queue orders what this process writes. Another one can have the same session open. */
  private readonly processLock = new ProcessLock(() => join(this.sessionsDir, '.lock'));
  /** Ends of work on their way into sessions that are not open. */
  private readonly taskEnds = new Set<Promise<void>>();

  // Debouncing for auto-save - reduces I/O by batching rapid saves
  private debounceTimer: NodeJS.Timeout | null = null;
  private pendingAutoSave: AutoSaveSnapshot | null = null;
  /** Owned writes outlive the debounce slot; failed writes remain visible to barriers. */
  private autoSaveOperations = new Map<Promise<void>, AutoSaveSnapshot>();
  private readonly DEBOUNCE_DELAY_MS = 2000; // 2 seconds
  private isShuttingDown: boolean = false;

  // Session cache to avoid redundant disk reads
  // Maps session name -> { session data, timestamp when loaded }
  // Cache is invalidated after CACHE_TTL_MS or on operations that might change the file
  /** Billed usage per session; the display and persistence both read this. */
  readonly usage = new SessionUsageLedger();
  private sessionCache: Map<string, { session: Session; loadedAt: number }> = new Map();
  private readonly CACHE_TTL_MS = 1000; // 1 second - cache is fresh for this duration
  private readonly MAX_CACHE_ENTRIES = 4; // Hydrated sessions are potentially huge; keep only a tiny hot set.

  constructor(config: SessionManagerConfig = {}) {
    // Sessions are stored globally under ~/.ally/projects/<key>/sessions, keyed
    // by project path, so conversation history stays out of the working tree.
    this.sessionsDir = config.sessionsDir ?? getProjectSessionsDir();
    this.maxSessions = config.maxSessions ?? BUFFER_SIZES.MAX_SESSIONS_DEFAULT;
    this.createsSessions = config.createsSessions ?? true;
  }

  /**
   * Evict the oldest cache entry if the cache exceeds MAX_CACHE_ENTRIES.
   *
   * Note: This implements FIFO (First In, First Out) eviction, not LRU.
   * JavaScript Map preserves insertion order, but Map.set() on an existing key
   * does NOT move it to the end—it stays in its original position. True LRU
   * would require delete+re-insert on every access.
   *
   * FIFO is acceptable here because the cache has a short TTL (1 second),
   * so access patterns matter less than preventing unbounded growth.
   */
  private evictOldestCacheEntryIfNeeded(): void {
    if (this.sessionCache.size > this.MAX_CACHE_ENTRIES) {
      const oldestKey = this.sessionCache.keys().next().value;
      if (oldestKey) {
        this.sessionCache.delete(oldestKey);
        logger.debug(`[SESSION] Evicted oldest cache entry: ${oldestKey}`);
      }
    }
  }

  /**
   * Initialize the session manager (creates sessions directory)
   */
  async initialize(): Promise<void> {
    await fs.mkdir(this.sessionsDir, { recursive: true });
    await fs.mkdir(join(this.sessionsDir, '.quarantine'), { recursive: true });

    // Clean up any stale temporary files from previous crashes, but not what another process is writing
    await this.processLock.run(() => this.cleanupTempFiles());

    // Clean up orphaned patch directories from deleted sessions
    await this.cleanupOrphanedPatchDirectories();
  }

  /**
   * Clean up stale temporary files left over from crashes
   */
  private async cleanupTempFiles(): Promise<void> {
    try {
      const files = await fs.readdir(this.sessionsDir);
      const tempFiles = files.filter(file => file.includes('.tmp.'));

      for (const tempFile of tempFiles) {
        try {
          const tempPath = join(this.sessionsDir, tempFile);
          await fs.unlink(tempPath);
          logger.debug(`[SESSION] Cleaned up stale temp file: ${tempFile}`);
        } catch (error) {
          logger.debug(`[SESSION] Failed to clean up temp file ${tempFile}:`, error);
        }
      }

      if (tempFiles.length > 0) {
        logger.info(`[SESSION] Cleaned up ${tempFiles.length} stale temporary file(s)`);
      }
    } catch (error) {
      // Ignore errors during cleanup
      logger.debug('[SESSION] Error during temp file cleanup:', error);
    }
  }

  /**
   * Clean up orphaned patch directories from deleted sessions
   *
   * Scans the sessions directory for patch directories that don't have a corresponding
   * session JSON file. This handles cases where:
   * - Session JSON was deleted but patches directory remained
   * - Session creation failed after creating patches directory
   * - Manual file system operations left orphaned directories
   */
  private async cleanupOrphanedPatchDirectories(): Promise<void> {
    try {
      const entries = await fs.readdir(this.sessionsDir, { withFileTypes: true });
      const orphanedDirs: string[] = [];

      // Iterate through all entries in the sessions directory
      for (const entry of entries) {
        // Skip files, .quarantine, and other non-session directories
        if (!entry.isDirectory() || entry.name.startsWith('.')) {
          continue;
        }

        // Check if this is a session directory (has a corresponding .json file)
        // Format: session_<timestamp>_<id>/ should have session_<timestamp>_<id>.json
        const sessionJsonPath = join(this.sessionsDir, `${entry.name}.json`);

        try {
          await fs.access(sessionJsonPath);
          // Session JSON exists, this directory is not orphaned
        } catch (error) {
          // Session JSON does not exist - this is an orphaned directory
          const dirPath = join(this.sessionsDir, entry.name);

          // Verify it has a patches subdirectory before marking as orphaned
          // This prevents false positives from other directories
          try {
            const patchesPath = join(dirPath, 'patches');
            const patchesStat = await fs.stat(patchesPath);

            if (patchesStat.isDirectory()) {
              orphanedDirs.push(entry.name);
              logger.debug(`[SESSION] Found orphaned patch directory: ${entry.name}`);
            }
          } catch {
            // No patches subdirectory, not an orphaned session directory
            // Could be some other directory structure
          }
        }
      }

      // Delete orphaned directories
      for (const dirName of orphanedDirs) {
        try {
          const dirPath = join(this.sessionsDir, dirName);
          await fs.rm(dirPath, { recursive: true, force: true });
          logger.debug(`[SESSION] Deleted orphaned patch directory: ${dirName}`);
        } catch (error) {
          logger.error(`[SESSION] Failed to delete orphaned directory ${dirName}:`, error);
          // Continue with other directories even if one fails
        }
      }

      if (orphanedDirs.length > 0) {
        logger.debug(`[SESSION] Cleaned up ${orphanedDirs.length} orphaned patch director${orphanedDirs.length === 1 ? 'y' : 'ies'}`);
      }
    } catch (error) {
      // Ignore errors during cleanup - don't fail startup
      logger.debug('[SESSION] Error during orphaned patch directory cleanup:', error);
    }
  }

  /**
   * Cleanup resources
   */
  async cleanup(): Promise<void> {
    // Prevent new auto-saves during shutdown
    this.isShuttingDown = true;

    // Retry owned failures and flush admitted state before releasing storage.
    await this.forceSave();
  }

  /**
   * Generate a unique session name with timestamp and short UUID
   */
  generateSessionName(): string {
    const timestamp = new Date().toISOString().replace(/[-:]/g, '').split('.')[0];
    const shortUuid = generateShortId();
    return `session_${timestamp}_${shortUuid}`;
  }

  /**
   * Get the file path for a session
   */
  private getSessionPath(sessionName: string): string {
    return `${this.getSessionDirectory(sessionName)}.json`;
  }

  /** Session identities are single path components, never caller-supplied paths. */
  private getSessionDirectory(sessionName: string): string {
    if (!sessionName || sessionName.toLowerCase() === 'history' || sessionName === '.' || sessionName === '..' || /[/\\\0]/.test(sessionName)) {
      throw new UserError(`"${sessionName}" cannot be the name of a session`);
    }
    return join(this.sessionsDir, sessionName);
  }

  private transcriptHash(messages: readonly Message[]): string {
    return createHash('sha256').update(JSON.stringify(messages)).digest('hex');
  }

  private async readTranscriptSegment(
    sessionName: string,
    ref: { hash: string; message_count: number },
  ): Promise<Message[]> {
    if (!/^[a-f0-9]{64}$/.test(ref.hash) || !Number.isSafeInteger(ref.message_count) || ref.message_count < 1) {
      throw new Error('Invalid transcript segment reference');
    }
    const raw = await fs.readFile(join(this.getSessionDirectory(sessionName), 'transcript-segments', `${ref.hash}.json`), 'utf8');
    const parsed = JSON.parse(raw) as { hash?: string; messages?: Message[] };
    if (parsed.hash !== ref.hash || !Array.isArray(parsed.messages)
      || parsed.messages.length !== ref.message_count || this.transcriptHash(parsed.messages) !== ref.hash) {
      throw new Error(`Transcript segment failed integrity validation: ${ref.hash}`);
    }
    return parsed.messages;
  }

  /** Reuse only verified content; unrelated I/O failures never authorize replacement. */
  private async storeTranscriptSegment(
    sessionName: string,
    messages: readonly Message[],
  ): Promise<{ hash: string; message_count: number }> {
    const snapshot = structuredClone(messages);
    const ref = { hash: this.transcriptHash(snapshot), message_count: snapshot.length };
    try {
      await this.readTranscriptSegment(sessionName, ref);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const segmentDir = join(this.getSessionDirectory(sessionName), 'transcript-segments');
      await fs.mkdir(segmentDir, { recursive: true });
      try {
        await atomicWriteFile(join(segmentDir, `${ref.hash}.json`),
          JSON.stringify({ schema_version: 1, hash: ref.hash, messages: snapshot }), { overwrite: false });
      } catch (publicationError) {
        if ((publicationError as NodeJS.ErrnoException).code !== 'EEXIST') throw publicationError;
        // Another creator may have published after our read. Reuse only after
        // verifying its bytes; never overwrite a racing or damaged publication.
        await this.readTranscriptSegment(sessionName, ref);
      }
    }
    return ref;
  }

  private async hydrateTranscript(sessionName: string, session: Session): Promise<Session> {
    const refs = session.transcript_segments ?? [];
    if (refs.length === 0) {
      if (!session.transcript && session.transcript_tail) {
        session.transcript = structuredClone(session.transcript_tail);
      }
      return session;
    }

    const chunks = await Promise.all(refs.map(ref => this.readTranscriptSegment(sessionName, ref)));
    session.transcript = [
      ...chunks.flat(),
      ...structuredClone(session.transcript_tail ?? []),
    ];
    return session;
  }

  /** Write immutable full chunks before the manifest that references them. */
  private async externalizeTranscript(sessionName: string, session: Session): Promise<Session> {
    const transcript = session.transcript ?? session.messages;
    const chunkSize = SessionManager.TRANSCRIPT_SEGMENT_MESSAGES;
    const fullChunkCount = Math.floor(transcript.length / chunkSize);
    const refs: NonNullable<Session['transcript_segments']> = [];
    for (let index = 0; index < fullChunkCount; index++) {
      const messages = transcript.slice(index * chunkSize, (index + 1) * chunkSize);
      refs.push(await this.storeTranscriptSegment(sessionName, messages));
    }

    const { transcript: _transcript, ...manifest } = session;
    return {
      ...manifest,
      transcript_segments: refs,
      transcript_tail: structuredClone(transcript.slice(fullChunkCount * chunkSize)),
    };
  }

  private async pruneTranscriptSegments(
    sessionName: string,
    refs: readonly { hash: string }[],
  ): Promise<void> {
    const segmentDir = join(this.getSessionDirectory(sessionName), 'transcript-segments');
    let files: string[];
    try {
      files = await fs.readdir(segmentDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const retained = new Set(refs.map(ref => `${ref.hash}.json`));
    await Promise.all(files
      .filter(file => file.endsWith('.json') && !retained.has(file))
      .map(file => fs.unlink(join(segmentDir, file))));
  }

  /**
   * Filter messages for persistence:
   * - Remove request-only context, preserving durable system events
   * - Preserve prepared tool-call messages so crash recovery can reconcile them
   */
  private filterMessagesForPersistence(messages: readonly Message[]): Message[] {
    return persistentMessages(messages);
  }

  /**
   * Create a new session
   *
   * @param sessionName - Optional session name. If omitted, auto-generates one
   * @returns The session name (provided or generated)
   */
  async createSession(sessionName?: string): Promise<string> {
    const name = sessionName ?? this.generateSessionName();

    const session: Session = {
      id: name,
      name,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      working_dir: process.cwd(),
      messages: [],
      transcript: [],
      metadata: {},
      active_plugins: [], // Initialize with empty array
    };

    await this.enqueueSessionOperation(name, () => this.writeSessionFile(name, session, false));

    // Set as current session BEFORE cleanup to protect it from deletion
    // This prevents a race condition where cleanup could delete the newly created session
    // if maxSessions limit is reached during the save->cleanup window
    this.currentSession = name;
    // Spend recorded before the lazily created session existed belongs to it.
    this.usage.select(name, true);

    await this.cleanupOldSessions();

    return name;
  }

  /**
   * Return the current session, creating one only if there is none.
   *
   * Auto-save runs fire-and-forget from several places at once (every appended
   * message, plus the awaited turn-start commit), so a plain
   * `getCurrentSession() ?? createSession()` lets two callers in the same tick
   * both observe null and each mint a session. The loser is orphaned on disk
   * holding just the opening prompt, which is what filled the resume list with
   * duplicates of the first message. Creation is single-flighted here so every
   * concurrent caller lands on the same session.
   *
   * `created` is true only for the caller that actually performed the creation,
   * so one-shot follow-up work (patch-manager rebinding) does not run per caller.
   */
  async ensureCurrentSession(): Promise<{ sessionName: string; created: boolean }> {
    if (this.currentSession) {
      return { sessionName: this.currentSession, created: false };
    }

    if (this.sessionCreationInFlight) {
      return { sessionName: await this.sessionCreationInFlight, created: false };
    }

    const inFlight = this.createSession().finally(() => {
      this.sessionCreationInFlight = null;
    });
    this.sessionCreationInFlight = inFlight;

    return { sessionName: await inFlight, created: true };
  }

  /**
   * Load an existing session
   *
   * Uses in-memory cache to avoid redundant disk reads when called multiple times
   * in quick succession (within CACHE_TTL_MS). Cache is invalidated on writes.
   *
   * @param sessionName - Name of the session to load
   * @returns Session data or null if not found
   */
  async loadSession(sessionName: string): Promise<Session | null> {
    this.getSessionDirectory(sessionName);
    // Check cache first
    const cached = this.sessionCache.get(sessionName);
    if (cached) {
      const age = Date.now() - cached.loadedAt;
      if (age < this.CACHE_TTL_MS) {
        logger.debug(`[SESSION] Cache hit for ${sessionName} (age: ${age}ms)`);
        // Return a deep copy to prevent external modifications from affecting cache
        return structuredClone(cached.session);
      } else {
        // Cache expired, remove it
        this.sessionCache.delete(sessionName);
        logger.debug(`[SESSION] Cache expired for ${sessionName} (age: ${age}ms)`);
      }
    }

    // Only a missing manifest means absence. Preserve corrupt/unreadable files
    // and propagate failure so callers cannot mistake them for a new session.
    const manifest = await this.loadSessionManifest(sessionName);
    if (!manifest) return null;
    const session = await this.hydrateTranscript(sessionName, manifest);
    this.sessionCache.set(sessionName, {
      session: structuredClone(session),
      loadedAt: Date.now(),
    });
    this.evictOldestCacheEntryIfNeeded();
    return session;
  }

  /** Read a manifest without hydrating immutable transcript segments. */
  private async loadSessionManifest(sessionName: string): Promise<Session | null> {
    return await new JsonFile(this.getSessionPath(sessionName), contents => migrateRecord<Session>(contents, SESSION_SCHEMA)).read() ?? null;
  }

  /**
   * Load an older transcript page without hydrating the complete conversation.
   * Cursor is an exclusive absolute index; omitted means "from the end".
   */
  async getTranscriptPage(
    sessionName: string,
    beforeCursor?: number,
    count: number = 200,
    byteBudget: number = 1024 * 1024,
  ): Promise<TranscriptPage> {
    const manifest = await this.loadSessionManifest(sessionName);
    if (!manifest) return { messages: [], nextCursor: null, totalMessages: 0 };
    const refs = manifest.transcript_segments ?? [];
    const tail = manifest.transcript_tail ?? manifest.transcript ?? manifest.messages ?? [];
    const segmentCount = refs.reduce((sum, ref) => sum + ref.message_count, 0);
    const totalMessages = segmentCount + tail.length;
    const end = Math.max(0, Math.min(beforeCursor ?? totalMessages, totalMessages));
    const start = Math.max(0, end - Math.max(1, count));
    const selected: Array<{ index: number; message: Message }> = [];
    let usedBytes = 0;
    let limitReached = false;

    // Traverse newest-to-oldest so a byte ceiling never skips unseen newer
    // messages. Reverse once at the end for chronological rendering.
    if (end > segmentCount) {
      const from = Math.max(0, start - segmentCount);
      const to = Math.min(tail.length, end - segmentCount);
      for (let i = to - 1; i >= from; i -= 1) {
        const message = tail[i]!;
        const bytes = Buffer.byteLength(JSON.stringify(message));
        if (selected.length > 0 && usedBytes + bytes > byteBudget) {
          limitReached = true;
          break;
        }
        selected.push({ index: segmentCount + i, message: structuredClone(message) });
        usedBytes += bytes;
      }
    }

    const offsets: number[] = [];
    let offset = 0;
    for (const ref of refs) {
      offsets.push(offset);
      offset += ref.message_count;
    }
    for (let refIndex = refs.length - 1; refIndex >= 0 && usedBytes < byteBudget && !limitReached; refIndex -= 1) {
      const ref = refs[refIndex]!;
      const segmentStart = offsets[refIndex]!;
      const segmentEnd = segmentStart + ref.message_count;
      if (segmentEnd <= start || segmentStart >= end) continue;
      const messages = await this.readTranscriptSegment(sessionName, ref);
      const from = Math.max(0, start - segmentStart);
      const to = Math.min(ref.message_count, end - segmentStart);
      for (let i = to - 1; i >= from; i -= 1) {
        const message = messages[i]!;
        const bytes = Buffer.byteLength(JSON.stringify(message));
        if (selected.length > 0 && usedBytes + bytes > byteBudget) {
          limitReached = true;
          break;
        }
        selected.push({ index: segmentStart + i, message });
        usedBytes += bytes;
      }
    }

    selected.reverse();
    const messages = selected.map(({ message }) => message);
    const earliestIndex = selected[0]?.index ?? end;

    return {
      messages,
      nextCursor: earliestIndex > 0 ? earliestIndex : null,
      totalMessages,
    };
  }

  private async validateCheckpointSource(
    sessionName: string,
    checkpoint: ConversationCheckpointV1,
  ): Promise<boolean> {
    const found = await this.findTranscriptMessagesById(sessionName, checkpoint.source.messageIds);
    const source = checkpoint.source.messageIds
      .map((id) => found.get(id))
      .filter((message): message is Message => Boolean(message));
    return source.length === checkpoint.source.messageIds.length
      && checkpointSourceDigest(source) === checkpoint.source.digest;
  }

  /** Locate selected canonical transcript records without hydrating full history. */
  private async findTranscriptMessagesById(
    sessionName: string,
    messageIds: readonly string[],
    initialMessages: readonly Message[] = [],
    beforeCursor?: number | null,
  ): Promise<Map<string, Message>> {
    const wanted = new Set(messageIds);
    const found = new Map<string, Message>();
    for (const message of initialMessages) {
      if (message.id && wanted.has(message.id)) found.set(message.id, message);
    }
    let cursor: number | null | undefined = beforeCursor;
    do {
      if (found.size === wanted.size || cursor === null) break;
      const page = await this.getTranscriptPage(sessionName, cursor ?? undefined, 200, 2 * 1024 * 1024);
      for (const message of page.messages) {
        if (message.id && wanted.has(message.id)) found.set(message.id, message);
      }
      cursor = page.nextCursor ?? undefined;
      if (page.nextCursor === null) break;
    } while (true);
    return found;
  }

  /** Own submitted values before draining saves and serializing the mutation. */
  private async mutateSession<T>(
    sessionName: string,
    input: T,
    update: (session: Session, snapshot: T) => void,
    beforeCommit?: (manifest: Session) => Promise<void>,
  ): Promise<boolean> {
    const snapshot = structuredClone(input);
    await this.flushPendingAutoSave(sessionName);
    return this.enqueueSessionOperation(sessionName, async () => {
      const manifest = await this.loadSessionManifest(sessionName);
      if (!manifest) throw new Error(`Session ${sessionName} does not exist`);
      const session = { ...manifest };

      update(session, snapshot);
      // Replacing history must not silently overwrite a damaged archive. Pure
      // manifest updates leave that archive untouched and need no segment reads.
      if (session.transcript !== undefined) {
        for (const ref of manifest.transcript_segments ?? []) {
          await this.readTranscriptSegment(sessionName, ref);
        }
      }
      await beforeCommit?.(manifest);
      session.updated_at = new Date().toISOString();
      await this.writeSessionFile(sessionName, session);
      return true;
    });
  }

  /** Update a manifest and append a bounded live tail without hydrating history. */
  private async mutateSessionIncremental(
    sessionName: string,
    updates: Partial<Session>,
    transcriptTail: readonly Message[],
  ): Promise<boolean> {
    return this.enqueueSessionOperation(sessionName, async () => {
      const manifest = await this.loadSessionManifest(sessionName);
      if (!manifest) throw new Error(`Session ${sessionName} does not exist`);
      const { transcript: _ignoredTranscript, transcript_segments: _ignoredSegments,
        transcript_tail: _ignoredTail, ...safeUpdates } = updates;
      Object.assign(manifest, safeUpdates, { updated_at: new Date().toISOString() });
      await this.appendTranscript(sessionName, manifest, transcriptTail);
      return true;
    });
  }

  /** Write a manifest with what its transcript does not have yet, leaving full segments as they are. */
  private async appendTranscript(sessionName: string, session: Session, transcriptTail: readonly Message[]): Promise<void> {
    const manifest = session.transcript && !session.transcript_segments
      ? await this.externalizeTranscript(sessionName, session) : session;
    const incoming = this.filterMessagesForPersistence(transcriptTail);
    const existingTail = structuredClone(manifest.transcript_tail ?? []);
    let recent = existingTail;
    const refs = [...(manifest.transcript_segments ?? [])];
    if (refs.length > 0) {
      const last = refs[refs.length - 1]!;
      recent = [...await this.readTranscriptSegment(sessionName, last), ...existingTail];
    }
    const recentIds = new Set(recent.map((message) => message.id).filter(Boolean));
    let overlap = -1;
    for (let index = incoming.length - 1; index >= 0; index -= 1) {
      const id = incoming[index]?.id;
      if (id && recentIds.has(id)) {
        overlap = index;
        break;
      }
    }
    const combinedTail = [...existingTail, ...incoming.slice(overlap + 1)];
    const chunkSize = SessionManager.TRANSCRIPT_SEGMENT_MESSAGES;
    while (combinedTail.length >= chunkSize) {
      const messages = combinedTail.splice(0, chunkSize);
      refs.push(await this.storeTranscriptSegment(sessionName, messages));
    }

    const { transcript: _legacy, ...withoutTranscript } = manifest;
    const next = stampVersion({ ...withoutTranscript, transcript_segments: refs, transcript_tail: combinedTail }, SESSION_SCHEMA);
    await atomicWriteFile(this.getSessionPath(sessionName), JSON.stringify(next, null, 2));
    this.sessionCache.delete(sessionName);
  }

  private async enqueueSessionOperation<T>(
    sessionName: string,
    operation: () => Promise<T>
  ): Promise<T> {
    const previous = this.writeQueue.get(sessionName);
    let resolveResult!: (value: T) => void;
    let rejectResult!: (reason?: unknown) => void;
    const result = new Promise<T>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });

    const queued = (async () => {
      await previous?.catch(() => undefined);
      try {
        resolveResult(await this.processLock.run(operation));
      } catch (error) {
        rejectResult(error);
        throw error;
      }
    })();

    // The queue tracks a non-rejecting tail so one failed write cannot create an
    // unhandled rejection or prevent later writes from running.
    const tail = queued.catch(() => undefined);
    this.writeQueue.set(sessionName, tail);
    try {
      return await result;
    } finally {
      if (this.writeQueue.get(sessionName) === tail) {
        this.writeQueue.delete(sessionName);
      }
    }
  }

  private async writeSessionFile(sessionName: string, session: Session, overwrite = true): Promise<void> {
    const sessionPath = this.getSessionPath(sessionName);
    // A supplied transcript replaces history. A manifest-only mutation retains
    // immutable archive references without loading or re-encoding their contents.
    const replacesHistory = session.transcript !== undefined || session.transcript_segments === undefined;
    const manifest = replacesHistory ? await this.externalizeTranscript(sessionName, session) : session;
    const versionedManifest = stampVersion(manifest, SESSION_SCHEMA);
    await atomicWriteFile(sessionPath, JSON.stringify(versionedManifest, null, 2), { overwrite });
    // Only collect old chunks after the new manifest is durable.
    if (replacesHistory) {
      try {
        await this.pruneTranscriptSegments(sessionName, manifest.transcript_segments ?? []);
      } catch (error) {
        // Garbage collection is never part of the commit's success condition.
        logger.warn(`[SESSION] Could not prune old transcript segments for ${sessionName}:`, error);
      }
    }
    // Callers always see the hydrated shape, regardless of cache vs disk path.
    if (replacesHistory) {
      const versioned = stampVersion({
        ...manifest,
        transcript: structuredClone(session.transcript ?? session.messages),
      }, SESSION_SCHEMA);
      this.sessionCache.set(sessionName, {
        session: structuredClone(versioned),
        loadedAt: Date.now(),
      });
      this.evictOldestCacheEntryIfNeeded();
    } else {
      this.sessionCache.delete(sessionName);
    }
    logger.debug(`[SESSION] Saved session ${sessionName} atomically`);
  }

  /**
   * Save messages to a session
   *
   * @param sessionName - Name of the session
   * @param messages - Messages to save
   * @returns True if saved successfully
   */
  async saveSession(
    sessionName: string,
    messages: readonly Message[],
    transcript: readonly Message[] = messages,
    checkpoint?: ConversationCheckpointV1,
  ): Promise<boolean> {
    try {
      await this.mutateSession(sessionName, { messages, transcript, checkpoint }, (session, snapshot) => {
        session.messages = this.filterMessagesForPersistence(snapshot.messages);
        session.transcript = this.filterMessagesForPersistence(snapshot.transcript);
        if (snapshot.checkpoint) session.conversation_checkpoint = snapshot.checkpoint;
      });
      await this.cleanupOldSessions();

      return true;
    } catch (error) {
      logger.error(`Failed to save session ${sessionName}:`, error);
      return false;
    }
  }

  /**
   * Check if a session exists
   *
   * @param sessionName - Name of the session to check
   * @returns True if session exists
   */
  async sessionExists(sessionName: string): Promise<boolean> {
    const sessionPath = this.getSessionPath(sessionName);
    try {
      await fs.access(sessionPath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * List all available session names
   *
   * @returns Array of session names (without .json extension)
   */
  async listSessions(): Promise<string[]> {
    try {
      const files = await fs.readdir(this.sessionsDir);
      return files
        // CommandHistory shares this directory; its array is not a session manifest.
        .filter(file => file.endsWith('.json') && file.toLowerCase() !== 'history.json')
        .map(file => file.slice(0, -5)) // Remove .json extension
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }
  }

  /**
   * Delete a session
   *
   * @param sessionName - Name of the session to delete
   * @returns True if deleted successfully
   */
  async deleteSession(sessionName: string): Promise<boolean> {
    this.getSessionDirectory(sessionName);
    await this.flushPendingAutoSave(sessionName);
    return this.enqueueSessionOperation(sessionName, () => this.deleteSessionFiles(sessionName));
  }

  private async deleteSessionFiles(sessionName: string): Promise<boolean> {
    const sessionPath = this.getSessionPath(sessionName);
    const sessionDir = this.getSessionDirectory(sessionName);

    try {
      // Delete session file
      await fs.unlink(sessionPath);

      // Invalidate cache
      this.sessionCache.delete(sessionName);

      // Delete session directory (if it exists) - includes patches and other session data
      try {
        await fs.rm(sessionDir, { recursive: true, force: true });
        logger.info(`Deleted session directory: ${sessionDir}`);
      } catch (dirError) {
        // Directory might not exist, that's okay
        logger.debug(`No session directory to delete: ${sessionDir}`);
      }

      if (this.currentSession === sessionName) {
        this.currentSession = null;
      }

      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return false; // Already deleted
      }
      logger.error(`Failed to delete session ${sessionName}:`, error);
      return false;
    }
  }

  /**
   * Get the current active session name
   *
   * @returns Current session name or null
   */
  getCurrentSession(): string | null {
    return this.currentSession;
  }

  /**
   * Set the current active session
   *
   * @param sessionName - Session name or null to clear
   */
  setCurrentSession(sessionName: string | null): void {
    if (sessionName !== null) this.getSessionDirectory(sessionName);
    this.currentSession = sessionName;
    this.usage.select(sessionName);
  }

  /** Count every billed request from this stream tree (root and delegated agents) against the current session. */
  trackUsage(stream: ActivityStream): () => void {
    return trackModelUsage(stream, data => {
      this.usage.record(data);
      this.queueUsageSave();
    });
  }

  /** Replace the current session's totals with those persisted for it. */
  restoreUsage(totals: SessionUsageTotals | undefined): void {
    this.usage.restoreCurrent(totals);
  }

  /** Persisted totals of a session, or undefined for sessions saved before usage tracking. */
  async readSessionUsage(sessionName: string): Promise<SessionUsageTotals | undefined> {
    return normalizeUsage((await this.loadSessionManifest(sessionName))?.usage);
  }

  /** Usage-only changes ride the same debounced write as conversation autosave. */
  private queueUsageSave(): void {
    const name = this.currentSession;
    if (!name || this.isShuttingDown) return;
    if (this.pendingAutoSave && this.pendingAutoSave.sessionName !== name) this.startPendingAutoSave();
    this.pendingAutoSave ??= { sessionName: name, updates: {} };
    this.armDebounce(name);
  }

  private armDebounce(name: string): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(async () => {
      this.debounceTimer = null;
      try {
        await this.flushPendingAutoSave(name);
        logger.debug('[SESSION] Debounced save completed');
      } catch (error) {
        logger.error(`[SESSION] Failed to save debounced session ${name}:`, error);
      }
    }, this.DEBOUNCE_DELAY_MS);
  }

  /**
   * Get messages from a session
   *
   * @param sessionName - Name of the session
   * @returns Array of messages or empty array if not found
   */
  async getSessionMessages(sessionName: string): Promise<Message[]> {
    const session = await this.loadSessionManifest(sessionName);
    return session?.messages ?? [];
  }

  /**
   * Get all session data in a single read (optimized for session resume)
   *
   * This method loads the session file once and returns all commonly needed data,
   * avoiding multiple file reads during session resume.
   *
   * @param sessionName - Name of the session
   * @returns Object containing messages, todos, project context, and additional directories
   */
  async getSessionData(sessionName: string): Promise<{
    messages: Message[];
    transcript: Message[];
    canonicalMessages: Message[];
    checkpoint: ConversationCheckpointV1 | null;
    providerState: ProviderCheckpointState;
    todos: TodoItem[];
    projectContext: Session['project_context'] | null;
    metadata: Session['metadata'] | null;
    additional_directories: string[];
    usage?: SessionUsageTotals;
  }> {
    const session = await this.loadSessionManifest(sessionName);

    if (!session) throw new Error(`Session not found: ${sessionName}`);

    const recent = await this.getTranscriptPage(sessionName, undefined, 500, 4 * 1024 * 1024);
    const activeCanonicalIds = (session.messages ?? [])
      .filter(message => isPersistentMessage(message)
        && !message.metadata?.isConversationCheckpoint)
      .map(message => message.id)
      .filter((id): id is string => Boolean(id));
    const canonicalById = await this.findTranscriptMessagesById(
      sessionName,
      activeCanonicalIds,
      recent.messages,
      recent.nextCursor,
    );
    let checkpoint = session.conversation_checkpoint ?? null;
    if (checkpoint && !(await this.validateCheckpointSource(sessionName, checkpoint))) {
      logger.error(`[SESSION] Checkpoint ${checkpoint.id} failed source integrity validation; falling back to portable active messages`);
      checkpoint = null;
    }
    return {
      messages: session.messages ?? [],
      transcript: recent.messages,
      canonicalMessages: activeCanonicalIds
        .map(id => canonicalById.get(id))
        .filter((message): message is Message => Boolean(message)),
      checkpoint,
      providerState: checkpoint
        ? session.provider_state ?? checkpoint.providerState
        : { kind: 'chat' },
      todos: session.todos ?? [],
      projectContext: session.project_context ?? null,
      metadata: session.metadata ?? null,
      additional_directories: session.additional_directories ?? [],
      usage: normalizeUsage(session.usage),
    };
  }

  /**
   * Get information about all sessions for display
   *
   * @returns Array of SessionInfo objects sorted by modification time (newest first)
   */
  async getSessionsInfo(): Promise<SessionInfo[]> {
    const sessionNames = await this.listSessions();

    // Read only manifests plus a bounded recent page. Session selection must
    // not hydrate every immutable transcript segment in every session.
    const sessions = await Promise.all(
      // One that is damaged or of a newer version is named as such, and does not keep the others from being listed.
      sessionNames.map(async name => {
        try {
          const session = await this.loadSessionManifest(name);
          const recent = session ? await this.getTranscriptPage(name, undefined, 20, 64 * 1024) : null;
          return session ? { session, recent } : null;
        } catch (error) {
          logger.warn(`[SESSION] Could not read ${name}:`, error);
          return { name, unreadable: formatError(error) };
        }
      })
    );

    // Filter out null results and process sessions
    const infos: Array<SessionInfo & { timestamp: number }> = [];

    for (const entry of sessions) {
      if (!entry) continue;
      if (entry.unreadable !== undefined) {
        const { name, unreadable } = entry;
        infos.push({ session_id: name, display_name: name, last_modified_timestamp: 0, message_count: 0, working_dir: '', timestamp: 0, unreadable });
        continue;
      }
      const { session, recent } = entry;

      // Session lists describe what the user sees, not the compacted wire window.
      const messages = recent?.messages ?? session.transcript_tail ?? session.messages ?? [];

      const discussion = sessionDiscussion(messages);
      const lastMessage = discussion.findLast(({ role }) => role === 'user');
      const lastUserMessage = lastMessage && previewOf(lastMessage);

      // Determine display name - prefer title, fallback to first message snippet
      let displayName = session.metadata?.title;
      if (!displayName) {
        const firstUserMessage = discussion.find(msg => msg.role === 'user');
        if (firstUserMessage) {
          const content = firstUserMessage.content.trim();
          const cleanContent = content.replace(/\s+/g, ' ');
          displayName = truncateAnsiToWidth(cleanContent, TEXT_LIMITS.COMMAND_DISPLAY_MAX);
        } else {
          displayName = recent?.totalMessages ? '(conversation)' : '(no messages)';
        }
      }

      const updatedAt = new Date(session.updated_at);

      infos.push({
        session_id: session.id,
        display_name: displayName,
        last_modified_timestamp: updatedAt.getTime(),
        message_count: recent?.totalMessages ?? messages.length,
        working_dir: session.working_dir,
        lastUserMessage,
        timestamp: updatedAt.getTime(),
      });
    }

    // Sort by actual timestamp (newest first)
    infos.sort((a, b) => b.timestamp - a.timestamp);

    // Remove internal sorting timestamp from final result
    return infos.map(({ timestamp, ...info }) => info);
  }

  /**
   * Get information about the sessions of a working directory that there is something to go back to in:
   * those with messages, the open one, and those that cannot be read, whose directory nobody knows.
   *
   * @param workingDir - The working directory to filter by (defaults to current directory)
   * @returns Array of SessionInfo objects for sessions in the specified directory, sorted by modification time (newest first)
   */
  async getSessionsInfoByDirectory(workingDir?: string): Promise<SessionInfo[]> {
    const targetDir = workingDir ?? process.cwd();
    const allSessions = await this.getSessionsInfo();
    return allSessions.filter(session => session.unreadable || (session.working_dir === targetDir
      && (session.message_count > 0 || session.session_id === this.currentSession)));
  }

  /**
   * Clean up old sessions beyond the maximum limit
   *
   * Keeps only the most recently modified sessions up to maxSessions count.
   *
   * The current session is protected and consumes one retention slot when present.
   * Without a current session, all maxSessions slots remain available.
   *
   * Example: maxSessions=3
   *   - Have 5 total sessions: [current, s1, s2, s3, s4]
   *   - Eligible for cleanup: [s1, s2, s3, s4] (4 sessions)
   *   - Keep newest (maxSessions - 1) = 2: [s1, s2]
   *   - Delete: [s3, s4]
   *   - Result: 3 total sessions (1 current + 2 eligible)
   */
  private async cleanupOldSessions(): Promise<void> {
    try {
      const files = await fs.readdir(this.sessionsDir);
      const jsonFiles = files.filter(file => file.endsWith('.json'));

      // Early return if we haven't exceeded the limit yet
      // Note: This check uses total count, but deletion logic accounts for currentSession exclusion
      if (jsonFiles.length <= this.maxSessions) {
        return;
      }

      // Get file stats with modification times
      const fileStats = await Promise.all(
        jsonFiles.map(async file => {
          const filePath = join(this.sessionsDir, file);
          const stats = await fs.stat(filePath);
          // Extract session name (without .json extension) for comparison
          const sessionName = file.slice(0, -5);
          return { name: sessionName, file, mtime: stats.mtime.getTime(), path: filePath };
        })
      );

      // Exclude current session to prevent deletion if multiple instances hit the limit simultaneously
      const eligibleForCleanup = fileStats.filter(f => f.name !== this.currentSession);

      // Sort by modification time (newest first)
      eligibleForCleanup.sort((a, b) => b.mtime - a.mtime);

      // Reserve a slot only when the active session actually exists on disk.
      const protectedCount = fileStats.some(file => file.name === this.currentSession) ? 1 : 0;
      const toDelete = eligibleForCleanup.slice(Math.max(0, this.maxSessions - protectedCount));
      for (const { name } of toDelete) {
        // Retention is a normal deletion: drain admitted saves, serialize with
        // writes, invalidate hydrated cache entries, and remove archive data.
        await this.flushPendingAutoSave(name);
        await this.enqueueSessionOperation(name, async () => {
          // A session may have become active while waiting for its writes.
          if (name !== this.currentSession) await this.deleteSessionFiles(name);
        });
      }
    } catch (error) {
      logger.error('Failed to cleanup old sessions:', error);
    }
  }

  /**
   * Update session metadata
   *
   * @param sessionName - Name of the session
   * @param metadata - Partial metadata to merge
   * @returns True if updated successfully
   */
  async updateMetadata(
    sessionName: string,
    metadata: Partial<Session['metadata']>
  ): Promise<boolean> {
    try {
      return await this.mutateSession(sessionName, metadata, (session, snapshot) => {
        session.metadata = { ...session.metadata, ...snapshot };
      });
    } catch (error) {
      logger.error(`Failed to update metadata for ${sessionName}:`, error);
      return false;
    }
  }

  /**
   * Update session fields
   *
   * Allows updating arbitrary session fields while maintaining atomic writes.
   * Use this for updating session properties like active_plugins, todos, etc.
   *
   * @param sessionName - Name of the session to update
   * @param updates - Partial session object with fields to update
   * @returns True if update succeeded, false otherwise
   */
  async updateSession(
    sessionName: string,
    updates: Partial<Omit<Session, 'id' | 'name' | 'created_at'>>
  ): Promise<boolean> {
    try {
      return await this.mutateSession(sessionName, updates, (session, snapshot) => {
        Object.assign(session, snapshot);
      });
    } catch (error) {
      logger.error(`Failed to update session ${sessionName}:`, error);
      return false;
    }
  }

  /**
   * Get todos from a session
   *
   * @param sessionName - Name of the session (defaults to current session)
   * @returns Array of todos or empty array if not found
   */
  async getTodos(sessionName?: string): Promise<TodoItem[]> {
    const name = sessionName ?? this.currentSession;
    if (!name) return [];

    const session = await this.loadSessionManifest(name);
    return session?.todos ?? [];
  }

  /**
   * Get project context from a session
   *
   * @param sessionName - Name of the session (defaults to current session)
   * @returns Project context or null if not found
   */
  async getProjectContext(sessionName?: string): Promise<Session['project_context'] | null> {
    const name = sessionName ?? this.currentSession;
    if (!name) return null;

    const session = await this.loadSessionManifest(name);
    return session?.project_context ?? null;
  }

  /**
   * Save todos to a session
   *
   * @param todos - Array of todos to save
   * @param sessionName - Name of the session (defaults to current session)
   * @returns True if saved successfully
   */
  async setTodos(
    todos: TodoItem[],
    sessionName?: string
  ): Promise<boolean> {
    const name = sessionName ?? this.currentSession;
    if (!name) return false;

    try {
      return await this.mutateSession(name, todos, (session, snapshot) => {
        session.todos = snapshot;
      });
    } catch (error) {
      logger.error(`Failed to save todos for ${name}:`, error);
      return false;
    }
  }

  /** Freeze the pending owner window before its conversation branch changes. */
  capturePendingContext(): void {
    const pending = this.pendingAutoSave;
    if (!pending?.readMessages) return;
    pending.updates.messages = structuredClone(this.filterMessagesForPersistence(pending.readMessages()));
    pending.readMessages = undefined;
  }

  private async retryFailedAutoSaves(sessionName?: string): Promise<void> {
    for (const [operation, snapshot] of [...this.autoSaveOperations]) {
      if (!snapshot.failed || (sessionName && snapshot.sessionName !== sessionName)) continue;
      try {
        await this.mutateSessionIncremental(snapshot.sessionName, snapshot.updates, snapshot.updates.transcript ?? []);
        this.autoSaveOperations.delete(operation);
      } catch (error) {
        throw new AggregateError([error], 'Session autosave persistence failed', { cause: error });
      }
    }
  }

  /** Transfer the debounce slot to an owned write without yielding admission. */
  private startPendingAutoSave(sessionName?: string): void {
    const pending = this.pendingAutoSave;
    if (pending && (!sessionName || pending.sessionName === sessionName)) {
      this.capturePendingContext();
      this.pendingAutoSave = null;
      const usage = this.usage.get(pending.sessionName);
      if (usage.requests > 0) pending.updates.usage = usage;
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = null;
      }
      logger.debug('[SESSION] Flushing pending debounced save');
      // Install ownership before entering the asynchronous storage operation.
      const prior = [...this.autoSaveOperations].filter(([, snapshot]) => snapshot.sessionName === pending.sessionName).map(([operation]) => operation);
      const operation = Promise.resolve().then(async () => {
        await Promise.allSettled(prior);
        await this.retryFailedAutoSaves(pending.sessionName);
        const transcript = pending.updates.transcript ?? pending.updates.messages ?? [];
        await this.mutateSessionIncremental(
          pending.sessionName,
          { ...pending.updates, active_plugins: pending.updates.active_plugins ?? [] },
          transcript,
        );
      });
      this.autoSaveOperations.set(operation, pending);
      // Observe rejection but retain its authoritative promise. A later barrier
      // must not report success merely because a timer already logged failure.
      void operation.then(() => this.autoSaveOperations.delete(operation), () => { pending.failed = true; });
    }
  }

  /** Flush the pending message snapshot and await every owned write in scope. */
  private async flushPendingAutoSave(sessionName?: string): Promise<void> {
    this.startPendingAutoSave(sessionName);
    const operations = [...this.autoSaveOperations]
      .filter(([, snapshot]) => !sessionName || snapshot.sessionName === sessionName)
      .map(([operation]) => operation);
    const settled = await Promise.allSettled(operations);
    const failures = settled.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, 'Session autosave persistence failed');
  }

  /**
   * Force immediate save of current session, bypassing debounce
   * Use for critical operations that require guaranteed persistence
   *
   * @returns True if saved successfully
   */
  async forceSave(): Promise<boolean> {
    await Promise.all(this.taskEnds);
    this.startPendingAutoSave();
    await Promise.allSettled([...this.autoSaveOperations.keys()]);
    await this.retryFailedAutoSaves();
    await this.flushPendingAutoSave();
    return true;
  }

  /**
   * Durably replace conversation history, including with an empty transcript.
   *
   * Ordinary auto-save is append-oriented and deliberately ignores an empty
   * conversation. History rewrites such as rewind need different semantics:
   * stale transcript segments and compaction state must be replaced atomically
   * so a later resume cannot resurrect discarded messages.
   */
  private async retainConversationBranch(sourceName: string, source: Session, branchPointId: string): Promise<void> {
    const name = this.generateSessionName();
    // Copy verified immutable chunks one at a time, without hydrating long history.
    for (const ref of source.transcript_segments ?? []) {
      await this.storeTranscriptSegment(name, await this.readTranscriptSegment(sourceName, ref));
    }
    const now = new Date().toISOString();
    const last = sessionDiscussion((await this.getTranscriptPage(sourceName, undefined, 20, 64 * 1024)).messages)
      .findLast(({ role }) => role === 'user');
    // One rewind after another would otherwise pile the prefix up.
    const subject = (source.metadata?.title ?? (last ? previewOf(last) : sourceName)).replace(/^(Before rewind: )+/, '');
    const title = `Before rewind: ${subject}`;
    const branch: Session = {
      ...structuredClone(source), id: name, name, title, created_at: now, updated_at: now,
      metadata: { ...source.metadata, title, userSetTitle: true, branchParent: sourceName, branchPointMessageId: branchPointId },
    };
    await this.writeSessionFile(name, branch, false);
  }

  async replaceConversation(
    messages: readonly Message[],
    transcript: readonly Message[] = messages,
    providerState: ProviderCheckpointState = { kind: 'chat' },
    retainBranchAt?: string,
  ): Promise<boolean> {
    const name = this.currentSession;
    if (!name || this.isShuttingDown) return false;

    try {
      return await this.mutateSession(name, { messages, transcript, providerState }, (session, snapshot) => {
        session.messages = this.filterMessagesForPersistence(snapshot.messages);
        session.transcript = this.filterMessagesForPersistence(snapshot.transcript);
        session.provider_state = snapshot.providerState;
        delete session.conversation_checkpoint;
        delete session.transcript_segments;
        delete session.transcript_tail;
      }, retainBranchAt ? manifest => this.retainConversationBranch(name, manifest, retainBranchAt) : undefined);
    } catch (error) {
      logger.error(`[SESSION] Failed to replace conversation for ${name}:`, error);
      return false;
    }
  }

  /**
   * Durably commit a new model window and its checkpoint before the agent
   * installs either in memory. Unlike ordinary autosave this is never debounced.
   */
  async commitConversationCheckpoint(
    messages: readonly Message[],
    transcript: readonly Message[],
    checkpoint: ConversationCheckpointV1,
  ): Promise<boolean> {
    const name = this.currentSession;
    if (!name || this.isShuttingDown) return false;

    try {
      const snapshot = structuredClone({ messages, transcript, checkpoint });
      await this.flushPendingAutoSave(name);
      return await this.mutateSessionIncremental(name, {
        messages: this.filterMessagesForPersistence(snapshot.messages),
        conversation_checkpoint: snapshot.checkpoint,
        provider_state: snapshot.checkpoint.providerState,
      }, snapshot.transcript);
    } catch (error) {
      logger.error(`[SESSION] Failed to commit conversation checkpoint ${checkpoint.id}:`, error);
      return false;
    }
  }

  /**
   * Note how work ended in every saved conversation with the call that started
   * it: the one it was started in, and what a rewind kept of that one. The open
   * conversation can have noted it already, and then its session is left alone.
   */
  recordTaskEnd(work: StartedWork, end: TaskEnd, notedIn?: string | null): void {
    // Work that is stopped by the shutdown was interrupted, which needs no note.
    if (this.isShuttingDown) return;
    const writing = this.writeTaskEnd(work, end, notedIn).finally(() => this.taskEnds.delete(writing));
    this.taskEnds.add(writing);
  }

  private async writeTaskEnd(work: StartedWork, end: TaskEnd, notedIn?: string | null): Promise<void> {
    for (const name of await this.listSessions()) {
      if (name === notedIn) continue;
      try {
        // Whatever has the call was written after it had started the work.
        if ((await fs.stat(this.getSessionPath(name))).mtimeMs < work.startTime) continue;
        await this.flushPendingAutoSave(name);
        await this.enqueueSessionOperation(name, async () => {
          const manifest = await this.loadSessionManifest(name);
          if (!manifest || !await this.isEndUnknown(name, manifest, work)) return;
          // Nobody used the session, so it keeps its place in the list.
          await this.appendTranscript(name, manifest, [markRecord({ kind: 'task', callId: work.callId, ...end })]);
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; // deleted meanwhile
        logger.error(`[SESSION] Could not note in ${name} how ${work.id} ended:`, error);
      }
    }
  }

  /** Whether a saved conversation started this work and does not say how it ended. */
  private async isEndUnknown(sessionName: string, manifest: Session, { id, callId }: StartedWork): Promise<boolean> {
    const refs = [...manifest.transcript_segments ?? []];
    let messages = manifest.transcript_tail ?? manifest.transcript ?? manifest.messages;
    while (true) {
      if (messages.some(message => marksOf(message).some(mark => mark.kind === 'task' && mark.callId === callId))) return false;
      if (messages.some(({ metadata }) => metadata?.tool_result?.[callId]?.task === id)) return true;
      const ref = refs.pop();
      if (!ref) return false;
      messages = await this.readTranscriptSegment(sessionName, ref);
    }
  }

  /** Queue owner-held context; capture its current payload only at write transfer.
   * Transcript records are already detached immutable outbox snapshots.
   */
  async autoSaveFromOwner(
    readMessages: () => readonly Message[],
    todos?: TodoItem[],
    projectContext?: Session['project_context'],
    additionalDirectories?: string[],
    transcript: readonly Message[] = [],
    checkpoint?: ConversationCheckpointV1,
    providerState?: ProviderCheckpointState,
  ): Promise<boolean> {
    return this.autoSave([], todos, projectContext, additionalDirectories,
      transcript, checkpoint, providerState, readMessages);
  }

  /**
   * Auto-save current session (messages and todos)
   *
   * Now debounced to reduce I/O - batches rapid saves with 2-second delay.
   * Saves are cached in memory and written after debounce window.
   * On cleanup/shutdown, pending saves are flushed immediately.
   *
   * @param messages - Current conversation messages
   * @param todos - Current todos
   * @param projectContext - Project context
   * @param additionalDirectories - Additional directories added to accessible scope
   * @returns True if save was queued/completed successfully
   */
  async autoSave(
    messages: readonly Message[],
    todos?: TodoItem[],
    projectContext?: Session['project_context'],
    additionalDirectories?: string[],
    transcript: readonly Message[] = messages,
    checkpoint?: ConversationCheckpointV1,
    providerState?: ProviderCheckpointState,
    readMessages?: () => readonly Message[],
  ): Promise<boolean> {
    const name = this.currentSession;
    if (!name || this.isShuttingDown) {
      return false;
    }

    const filteredMessages = this.filterMessagesForPersistence(messages);

    if (!readMessages && filteredMessages.length === 0 && (!todos || todos.length === 0)) {
      return false; // Nothing to save
    }

    try {
      const updates: Partial<Session> = {
        messages: filteredMessages,
        transcript: this.filterMessagesForPersistence(transcript),
      };
      if (checkpoint !== undefined) {
        updates.conversation_checkpoint = checkpoint;
      }
      if (providerState !== undefined) {
        updates.provider_state = providerState;
      }
      if (todos !== undefined) {
        updates.todos = todos;
      }
      if (projectContext !== undefined) {
        updates.project_context = projectContext;
      }
      if (additionalDirectories !== undefined) {
        updates.additional_directories = additionalDirectories;
      }
      // Capture caller-owned state before any await. The debounce slot owns a
      // snapshot, not live message/metadata objects that can change afterward.
      const snapshot = readMessages
        ? { ...structuredClone({ ...updates, messages: undefined, transcript: undefined }), transcript: [...transcript] }
        : structuredClone(updates);
      // Transfer the previous slot synchronously. Waiting here would allow a
      // concurrent admission to occupy the slot and then be overwritten below.
      if (this.pendingAutoSave && this.pendingAutoSave.sessionName !== name) {
        this.startPendingAutoSave();
      }
      const waiting = this.pendingAutoSave?.sessionName === name ? this.pendingAutoSave.updates.transcript ?? [] : [];
      snapshot.transcript = joinTranscripts(waiting, snapshot.transcript ?? []);
      this.pendingAutoSave = {
        sessionName: name,
        readMessages,
        updates: {
          ...(this.pendingAutoSave?.sessionName === name ? this.pendingAutoSave.updates : {}),
          ...snapshot,
        },
      };

      this.armDebounce(name);

      logger.debug('[SESSION] Auto-save debounced (will save in 2s)');
      return true;
    } catch (error) {
      logger.error(`Failed to prepare auto-save for session ${name}:`, error);
      return false;
    }
  }
}

/**
 * Join records waiting to be written with a later view of the same transcript:
 * the records since, or everything still in memory. The order must hold, because
 * the writer takes whatever precedes a record it has saved as saved too.
 */
function joinTranscripts(waiting: readonly Message[], later: readonly Message[]): Message[] {
  const waitingIds = new Set(waiting.map(message => message.id).filter(Boolean));
  const isWaiting = (message: Message) => !!message.id && waitingIds.has(message.id);
  const shared = later.findIndex(isWaiting);
  return [...later.slice(0, Math.max(0, shared)), ...waiting,
    ...later.slice(Math.max(0, shared)).filter(message => !isWaiting(message))];
}
