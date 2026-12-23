/** Turns what was typed after a command into the arguments its spec asks for, or into what is wrong with it. */
import type { ActionSpec, ArgSpec, CommandSpec, ParsedArgs } from './spec.js';

export type ParsedCommand =
  | { action: ActionSpec; args: ParsedArgs }
  | { error: string; usage?: string };

export interface Token {
  value: string;
  start: number;
  end: number;
}

/** Words, with a quoted one taken as a whole. A quote inside a word is part of it, as in `Ben's`. */
export const tokenize = (text: string): Token[] =>
  [...text.matchAll(/(["'])(.*?)\1(?=\s|$)|\S+/gs)].map(match => ({
    value: match[2] ?? match[0], start: match.index, end: match.index + match[0].length,
  }));

/** A path can be given with quotes around it, which are not part of its name. */
export const unquote = (text: string): string => /^(["'])(.+)\1$/s.exec(text)?.[2] ?? text;

const argUsage = ({ name, optional }: ArgSpec): string => optional ? `[${name}]` : `<${name}>`;

/** How an action is typed, such as `/memory show <name>`. */
export function usageOf(command: CommandSpec, { name, args = [], flags = {} }: ActionSpec): string {
  return [
    `/${command.name}`,
    name,
    ...args.map(argUsage),
    ...Object.entries(flags).map(([flag, spec]) => `[--${flag}${spec === true ? '' : ` ${argUsage(spec)}`}]`),
  ].filter(Boolean).join(' ');
}

/** The action a word selects. Without one it is an argument of the bare command. */
export const actionNamed = (command: CommandSpec, word: string): ActionSpec | undefined =>
  command.actions.find(({ name }) => name === word.toLowerCase());

export const bareAction = (command: CommandSpec): ActionSpec | undefined =>
  command.actions.find(({ name }) => name === undefined);

export function parseArgs(command: CommandSpec, text: string): ParsedCommand {
  const tokens = tokenize(text);
  const first = tokens[0]?.value;
  const named = first === undefined ? undefined : actionNamed(command, first);
  const action = named ?? bareAction(command);
  const names = command.actions.flatMap(({ name }) => name ?? []);
  const unknown = (word: string): ParsedCommand => {
    const suggestion = nearest(word, names);
    return {
      error: `/${command.name} has no action "${word}".${suggestion ? ` Did you mean /${command.name} ${suggestion}?` : ''}`,
      usage: suggestion ? undefined : `/${command.name} ${names.join(' | ')}`,
    };
  };
  if (!action) return first === undefined ? { error: 'Say what to do', usage: `/${command.name} ${names.join(' | ')}` } : unknown(first);

  const usage = usageOf(command, action);
  const specs = action.args ?? [];
  if (!named && first !== undefined && !specs.length && !first.startsWith('--')) {
    return names.length ? unknown(first) : { error: `/${command.name} takes no arguments` };
  }

  const args: Record<string, string | true> = {};
  let position = 0;
  let at = named ? 1 : 0;
  while (at < tokens.length) {
    const token = tokens[at++]!;
    const spec = specs[position];
    if (spec?.rest) {
      args[spec.name] = text.slice(tokens[at - 1]!.start).trimEnd();
      position++;
      break;
    }
    if (token.value.startsWith('--') && text[token.start] === '-') {
      const [, flag = '', value] = /^--([^=]*)(?:=(.*))?$/s.exec(token.value)!;
      const flags = action.flags ?? {};
      const flagSpec = Object.hasOwn(flags, flag) ? flags[flag] : undefined;
      if (!flagSpec) {
        const suggestion = nearest(flag, Object.keys(flags));
        return { error: `Unknown option --${flag}${suggestion ? `. Did you mean --${suggestion}?` : ''}`, usage };
      }
      if (flagSpec === true) {
        if (value !== undefined) return { error: `--${flag} takes no value`, usage };
        args[flag] = true;
        continue;
      }
      const given = value ?? tokens[at]?.value;
      if (!given || (value === undefined && given.startsWith('--'))) return { error: `--${flag} needs a value`, usage };
      if (value === undefined) at++;
      args[flag] = given;
      continue;
    }
    if (!spec) {
      // `/prompt remvoe notes`: the first word was meant as an action.
      const meant = !named && first !== undefined && nearest(first, names);
      return meant ? unknown(first) : { error: `Unexpected "${token.value}"`, usage };
    }
    args[spec.name] = token.value;
    position++;
  }
  const missing = specs.slice(position).find(({ optional }) => !optional);
  return missing ? { error: `Missing ${missing.name}`, usage } : { action, args };
}

/** What belongs where the cursor is, after the name of a command. */
export interface Slot {
  /** Where it starts and ends in the text. */
  start: number;
  end: number;
  /** An action can be named here. */
  action: boolean;
  arg?: ArgSpec;
  /** Options that were not given yet, once one is begun. */
  flags: string[];
}

/** The place of the cursor, read with the same rules as the whole. */
export function slotAt(command: CommandSpec, text: string, cursor: number): Slot {
  const tokens = tokenize(text);
  const current = tokens.find(({ start, end }) => start <= cursor && cursor <= end);
  const before = tokens.filter(({ end }) => end < cursor && end !== current?.end);
  const { start, end } = current ?? { start: cursor, end: cursor };
  const named = before[0] && actionNamed(command, before[0].value);
  const action = named ?? bareAction(command);
  const slot: Slot = { start, end, action: !before.length, flags: [] };
  const { args = [], flags = {} } = action ?? {};
  const given = new Set<string>();
  let position = 0;
  let expected: ArgSpec | undefined;
  for (const { value, start: at } of named ? before.slice(1) : before) {
    if (expected) {
      expected = undefined;
    } else if (args[position]?.rest) {
      return { ...slot, start: at, end: text.trimEnd().length > cursor ? text.trimEnd().length : cursor, arg: args[position] };
    } else if (value.startsWith('--')) {
      const flag = value.slice(2);
      given.add(flag);
      const spec = Object.hasOwn(flags, flag) ? flags[flag] : undefined;
      if (spec && spec !== true) expected = spec;
    } else {
      position++;
    }
  }
  if (expected) return { ...slot, arg: expected };
  const arg = args[position];
  if (current?.value.startsWith('--') && !arg?.rest) {
    return { ...slot, action: false, flags: Object.keys(flags).filter(flag => !given.has(flag)) };
  }
  return { ...slot, arg, ...(arg?.rest && { end: Math.max(cursor, text.trimEnd().length) }) };
}

/** What was probably meant, if anything is close enough to be a slip of the finger. */
export function nearest(word: string, names: readonly string[]): string | undefined {
  const typed = word.toLowerCase();
  const [best] = names
    .map(name => ({ name, distance: editDistance(typed, name) }))
    .filter(({ name, distance }) => distance <= 2 && distance < name.length / 2)
    .sort((a, b) => a.distance - b.distance);
  return best?.name;
}

/** Characters to add, drop, replace or swap with their neighbour. */
function editDistance(from: string, to: string): number {
  const rows: number[][] = Array.from({ length: from.length + 1 }, (_, row) => [row]);
  for (let column = 1; column <= to.length; column++) rows[0]![column] = column;
  for (let row = 1; row <= from.length; row++) {
    for (let column = 1; column <= to.length; column++) {
      const same = from[row - 1] === to[column - 1];
      let cost = Math.min(rows[row - 1]![column]! + 1, rows[row]![column - 1]! + 1, rows[row - 1]![column - 1]! + (same ? 0 : 1));
      if (row > 1 && column > 1 && from[row - 1] === to[column - 2] && from[row - 2] === to[column - 1]) {
        cost = Math.min(cost, rows[row - 2]![column - 2]! + 1);
      }
      rows[row]![column] = cost;
    }
  }
  return rows[from.length]![to.length]!;
}
