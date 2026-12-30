/**
 * Tells one agent when a file it read or edited changed on disk by other means:
 * the user, another Ally session, another agent or a shell command.
 *
 * Ally sessions record their edits in the project's session folder, so a change
 * made by one of them can be named. Anything else is reported without a guess.
 */
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Message } from '../types/index.js';
import { createSystemReminder } from '../utils/messageUtils.js';
import { resolvePath, displayPath } from '../utils/pathUtils.js';
import { findRecordedEditors, type RecordedEditor } from './recordedEdits.js';

const MAX_TRACKED_FILES = 300;
const MAX_LISTED_FILES = 12;
/** Larger files are compared by size and modification time only. */
const MAX_HASHED_BYTES = 5 * 1024 * 1024;
const MAX_COMMAND_LABEL = 60;

interface Version {
  mtimeMs: number;
  size: number;
  hash?: string;
}

interface Tracked {
  version: Version | null;
  /** When this agent last knew the content. Later recorded edits are someone else's. */
  at: number;
}

const EDITOR_LABELS: Record<RecordedEditor, string> = {
  'this-session': ' (edited by another agent in this session)',
  'other-session': ' (edited by another Ally session)',
};

export class WorkingFileTracker {
  private readonly files = new Map<string, Tracked>();
  private readonly undone = new Set<string>();
  /** Files that changed while a command ran, with the version it left. */
  private readonly duringCommands = new Map<string, { command: string; version: Version | null }>();

  constructor(private readonly currentSession: () => string | null = () => null) {}

  /** The user reverted edits to these files, so their next change has a known author. */
  noteUndone(filePaths: readonly string[]): void {
    for (const value of filePaths) this.undone.add(path.normalize(resolvePath(value)));
  }

  /** Record the content this agent just saw or wrote. */
  /**
   * Run a shell command and remember which tracked files changed meanwhile, so
   * their notice can name it. A file that had changed before is not credited to it.
   */
  async duringCommand<T>(command: string, run: () => Promise<T>): Promise<T> {
    const untouched: Array<[string, Tracked, Version | null]> = [];
    await Promise.all([...this.files].map(async ([file, tracked]) => {
      const version = await readVersion(file, tracked.version);
      if (isSameContent(tracked.version, version)) untouched.push([file, tracked, version]);
    }));
    try {
      return await run();
    } finally {
      await Promise.all(untouched.map(async ([file, tracked, before]) => {
        const version = await readVersion(file, before);
        // Observed again meanwhile: this agent has seen the newer content.
        if (this.files.get(file) === tracked && !isSameContent(before, version)) {
          this.duringCommands.set(file, { command: commandLabel(command), version });
        }
      }));
    }
  }

  async observe(filePaths: readonly string[]): Promise<void> {
    await Promise.all(filePaths.map(async value => {
      const file = path.normalize(resolvePath(value));
      const version = await readVersion(file);
      this.files.delete(file);
      this.duringCommands.delete(file);
      this.files.set(file, { version, at: Date.now() });
    }));
    for (const oldest of this.files.keys()) {
      if (this.files.size <= MAX_TRACKED_FILES) break;
      this.files.delete(oldest);
    }
  }

  /** Files changed since they were last observed or announced, each reported once. */
  async poll(): Promise<Message | undefined> {
    const changed = new Map<string, { since: number; deleted: boolean; command?: string }>();
    await Promise.all([...this.files].map(async ([file, tracked]) => {
      const version = await readVersion(file, tracked.version);
      // An observation during the check is newer than what this compared.
      if (this.files.get(file) !== tracked || version === tracked.version) return;
      this.files.set(file, { version, at: Date.now() });
      const during = this.duringCommands.get(file);
      this.duringCommands.delete(file);
      if (isSameContent(tracked.version, version)) return;
      // Changed again since the command ended: its author is unknown.
      const command = during && isSameContent(during.version, version) ? during.command : undefined;
      changed.set(file, { since: tracked.at, deleted: !version, command });
    }));
    if (!changed.size) return undefined;

    const editors = await findRecordedEditors(
      new Map([...changed].map(([file, { since }]) => [file, since])), this.currentSession());
    const names = [...changed.keys()].sort();
    const listed = names.slice(0, MAX_LISTED_FILES).map(file => {
      const editor = editors.get(file);
      const { deleted, command } = changed.get(file)!;
      return `- ${plain(displayPath(file))}${deleted ? ' (no longer exists)' : ''}`
        + (this.undone.has(file) ? ' (the user undid an edit)' : editor ? EDITOR_LABELS[editor]
          : command ? ` (changed while your command \`${command}\` ran)` : '');
    });
    const unrecorded = names.filter(file => !this.undone.has(file) && !editors.has(file));
    const unattributed = unrecorded.some(file => !changed.get(file)!.command);
    const commanded = unrecorded.some(file => changed.get(file)!.command);
    for (const file of names) this.undone.delete(file);
    const reminder = createSystemReminder([
      'Files you read or edited have since changed on disk, other than through your own edit tools:',
      ...listed,
      ...(names.length > MAX_LISTED_FILES ? [`- …and ${names.length - MAX_LISTED_FILES} more`] : []),
      ...(unattributed ? ['Where no editor is named, it may have been the user or a shell command, including yours.'] : []),
      ...(commanded ? ['A change made while your command ran is most likely the command\'s own work.'] : []),
      'Read the parts you need again before relying on them. Keep changes that are not yours, and leave them out of your commits.',
    ].join('\n'), true);
    reminder.metadata = { ...reminder.metadata, promptContextUpdate: true };
    return reminder;
  }
}

/** Returns `previous` itself when the file was not touched, which avoids reading it. */
async function readVersion(file: string, previous?: Version | null): Promise<Version | null> {
  try {
    const { mtimeMs, size } = await stat(file);
    if (previous && previous.mtimeMs === mtimeMs && previous.size === size) return previous;
    const hash = size <= MAX_HASHED_BYTES ? createHash('sha256').update(await readFile(file)).digest('hex') : undefined;
    return { mtimeMs, size, hash };
  } catch {
    return null;
  }
}

function isSameContent(left: Version | null, right: Version | null): boolean {
  if (!left || !right) return left === right;
  return left.hash !== undefined && left.hash === right.hash;
}

/** File names are untrusted text inside a system reminder. */
function plain(text: string): string {
  return text.replace(/[\p{Cc}<>]/gu, '');
}

function commandLabel(command: string): string {
  const text = plain(command.replace(/\s+/g, ' ').replace(/`/g, '\'')).trim();
  return text.length > MAX_COMMAND_LABEL ? `${text.slice(0, MAX_COMMAND_LABEL - 1)}…` : text;
}
