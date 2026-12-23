/**
 * UserReferencedPaths - read access to paths the user names in their own message
 *
 * The filesystem boundary (see `isPathWithinAllowedDirectories`) keeps the model
 * inside the project. When the user pastes or drags in a path outside it - a
 * screenshot on the Desktop, a log in Downloads - they have asked the agent to
 * look at it, so refusing the read only gets in the way.
 *
 * The grant is deliberately narrow:
 * - It comes only from text the user submitted, never from model output, tool
 *   results or files the agent read, so the model cannot widen its own scope.
 * - It is read-only: `BaseTool` honours it only for invocations whose sole
 *   capability is `FsRead`. Writes still need the project or `/dirs add`.
 * - A file grants that file; a directory grants what is inside it.
 * - Only paths that exist when the message is submitted are granted.
 * - It lasts as long as the message is part of the conversation.
 */

import path from 'node:path';
import os from 'node:os';
import { realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

interface Grant {
  path: string;
  directory: boolean;
}

const grants = new Map<string, Grant>();

/** Longest run of whitespace-separated words joined back into one unescaped path. */
const MAX_JOINED_WORDS = 8;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>'"`]+$/;

/** Split text into shell-like words, honouring backslash escapes and quotes. */
function splitWords(text: string): string[] {
  const words: string[] = [];
  let current = '';
  let quote: string | null = null;
  let inWord = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < text.length && /[ \t\r\n'"\\()&;[\]{}$`!#*?|<>]/.test(text[i + 1]!)) {
      current += text[++i];
      inWord = true;
      continue;
    }
    if ((ch === '"' || ch === "'") && !inWord) {
      quote = ch;
      inWord = true;
      continue;
    }
    // ASCII whitespace only: macOS screenshot names contain U+202F before AM/PM.
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (inWord) words.push(current);
      current = '';
      inWord = false;
      continue;
    }
    current += ch;
    inWord = true;
  }
  if (inWord) words.push(current);
  return words;
}

function looksLikePath(word: string): boolean {
  return word.startsWith('/') || word.startsWith('~/') || word.startsWith('file://') || word.startsWith('@/') || word.startsWith('@~/');
}

function toAbsolute(word: string): string | null {
  let value = word.startsWith('@') ? word.slice(1) : word;
  if (value.startsWith('file://')) {
    try {
      value = fileURLToPath(value);
    } catch {
      return null;
    }
  }
  if (value.startsWith('~/')) value = path.join(os.homedir(), value.slice(2));
  return path.isAbsolute(value) ? path.normalize(value) : null;
}

function existing(candidate: string): { path: string; directory: boolean } | null {
  const trimmed = candidate.replace(TRAILING_PUNCTUATION, '');
  // macOS screenshot names put a narrow no-break space before AM/PM; accept a
  // typed regular space there too.
  const narrow = (value: string) => value.replace(/ (AM|PM)\b/g, ' $1');
  for (const variant of [candidate, trimmed, narrow(candidate), narrow(trimmed)]) {
    const absolute = toAbsolute(variant);
    if (!absolute || absolute === path.parse(absolute).root) continue;
    try {
      const canonical = realpathSync(absolute);
      return { path: canonical, directory: statSync(canonical).isDirectory() };
    } catch {
      // Not there; try the next variant.
    }
  }
  return null;
}

interface PathScan {
  paths: Array<{ path: string; directory: boolean }>;
  /** Whether any of the text was something other than an existing path. */
  hasOtherText: boolean;
}

/**
 * Find existing absolute paths in user-written text.
 *
 * Handles shell-escaped paths (`Screenshot\ 1.png`, as macOS inserts on drag
 * and drop), quoted paths, `file://` URLs, `~/` and `@` mentions. An unescaped
 * path containing spaces is recovered by joining following words while the
 * result exists on disk.
 */
export function extractReferencedPaths(text: string): Array<{ path: string; directory: boolean }> {
  return scanPaths(text).paths;
}

/**
 * Files named by text that is nothing but paths, as a terminal inserts when
 * files are dropped on it. Returns null when there is any other text or a
 * directory.
 */
export function parseDroppedPaths(text: string): string[] | null {
  const { paths, hasOtherText } = scanPaths(text);
  if (hasOtherText || paths.length === 0 || paths.some(ref => ref.directory)) return null;
  return paths.map(ref => ref.path);
}

function scanPaths(text: string): PathScan {
  const words = splitWords(text);
  const found = new Map<string, { path: string; directory: boolean }>();
  let hasOtherText = false;

  for (let i = 0; i < words.length; i++) {
    if (!looksLikePath(words[i]!)) {
      hasOtherText = true;
      continue;
    }
    let match: { path: string; directory: boolean } | null = null;
    let consumed = i;
    let joined = words[i]!;
    for (let j = i; j < Math.min(words.length, i + MAX_JOINED_WORDS); j++) {
      if (j > i) joined += ' ' + words[j];
      const hit = existing(joined);
      if (hit) {
        match = hit;
        consumed = j;
      }
    }
    if (match) {
      found.set(match.path, match);
      i = consumed;
    } else {
      hasOtherText = true;
    }
  }
  return { paths: [...found.values()], hasOtherText };
}

/** Grant read access to every existing path referenced in user-submitted text. */
export function grantUserReferencedPaths(text: string): string[] {
  const granted: string[] = [];
  for (const ref of extractReferencedPaths(text)) {
    // The filesystem root or the home directory itself is too broad to grant
    // from a passing mention.
    if (ref.directory && (ref.path === path.parse(ref.path).root || ref.path === safeRealpath(os.homedir()))) {
      continue;
    }
    grants.set(ref.path, ref);
    granted.push(ref.path);
  }
  return granted;
}

function safeRealpath(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

/** Whether a canonical path falls under a user-referenced file or directory. */
export function isUserReferencedPath(canonicalPath: string): boolean {
  for (const grant of grants.values()) {
    if (canonicalPath === grant.path) return true;
    if (grant.directory && canonicalPath.startsWith(grant.path + path.sep)) return true;
  }
  return false;
}

/**
 * Start over with what these messages name. A grant belongs to the conversation
 * in which the user gave it, so another conversation, or what is left of this
 * one, has no more than its own.
 */
export function resetUserReferencedPaths(messages: Iterable<string> = []): void {
  grants.clear();
  for (const text of messages) grantUserReferencedPaths(text);
}
