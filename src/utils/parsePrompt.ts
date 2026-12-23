/** What a prompt means. Everything that shows, completes or sends one asks here, so that they agree. */
import { classifyPath, type PathKind } from '@utils/pathUtils.js';

export type PromptMode = 'chat' | 'command' | 'shell' | 'memory';

/** An existing path the message names with `@`. */
export interface Mention {
  path: string;
  kind: PathKind;
  /** Where it stands in the text, from the `@` on. */
  start: number;
  end: number;
}

export interface ParsedPrompt {
  /** As it was typed. */
  text: string;
  mode: PromptMode;
  /** Characters before the body: what selects the mode, and the space around it. */
  prefix: number;
  /** What the mode is about: the command to run, the note to save, the message. */
  body: string;
  mentions: readonly Mention[];
}

const MARKS: Readonly<Record<string, PromptMode>> = { '!': 'shell', '#': 'memory' };
/** A slash and a name. A path such as `/etc/hosts is empty` begins a message. */
const COMMAND = /^\/[^\s/]*(?=\s|$)/;
/** Not inside a word, as in an address. */
const MENTION = /(?<![\w@])@(?:"([^"\n]+)"|(\S+))/g;
const CLOSING = /[.,;:!?)\]}>'"`]+$/;

export function parsePrompt(text: string): ParsedPrompt {
  const start = text.length - text.trimStart().length;
  const mark = MARKS[text[start] ?? ''];
  if (mark) {
    const rest = text.slice(start + 1);
    return { text, mode: mark, prefix: text.length - rest.trimStart().length, body: rest.trim(), mentions: [] };
  }
  const body = text.trim();
  if (COMMAND.test(body)) return { text, mode: 'command', prefix: start + 1, body: body.slice(1), mentions: [] };
  return { text, mode: 'chat', prefix: start, body, mentions: mentionsIn(text) };
}

function mentionsIn(text: string): Mention[] {
  return [...text.matchAll(MENTION)].flatMap((match): Mention[] => {
    const start = match.index;
    if (match[1] !== undefined) {
      const kind = classifyPath(match[1]);
      return kind ? [{ path: match[1], kind, start, end: start + match[0].length }] : [];
    }
    // The end of a sentence is not part of a path, unless a file is called that.
    for (const path of new Set([match[2]!, match[2]!.replace(CLOSING, '')])) {
      const kind = path && classifyPath(path);
      if (kind) return [{ path, kind, start, end: start + 1 + path.length }];
    }
    return [];
  });
}
