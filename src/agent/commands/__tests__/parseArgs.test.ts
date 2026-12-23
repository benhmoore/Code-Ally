import { describe, expect, it } from 'vitest';
import { done } from '../CommandResult.js';
import { nearest, parseArgs, slotAt, tokenize, usageOf } from '../parseArgs.js';
import { action, type CommandSpec } from '../spec.js';

const run = () => done;
const notes: CommandSpec = {
  name: 'notes',
  description: 'Keep notes',
  category: 'Core',
  scope: 'application',
  actions: [
    action({ args: [{ name: 'id', optional: true }], flags: { effort: { name: 'level' }, reset: true }, run }),
    action({ name: 'add', description: 'Add', args: [{ name: 'text', rest: true }], run }),
    action({ name: 'move', description: 'Move', args: [{ name: 'from' }, { name: 'to' }], flags: { force: true }, run }),
    action({ name: 'list', description: 'List', run }),
  ],
};
const exit: CommandSpec = { ...notes, name: 'exit', actions: [action({ run })] };
const parse = (text: string, command = notes) => {
  const parsed = parseArgs(command, text);
  return 'error' in parsed ? parsed : { action: parsed.action.name, args: parsed.args };
};

describe('parseArgs', () => {
  it('selects the action by its first word, in any case, and otherwise the bare command', () => {
    expect(parse('')).toEqual({ action: undefined, args: {} });
    expect(parse('LIST')).toEqual({ action: 'list', args: {} });
    expect(parse('n1')).toEqual({ action: undefined, args: { id: 'n1' } });
  });

  it('keeps the spaces, quotes and line breaks of free text', () => {
    const text = `Ben's  "big"   plan\n  with a --flag in it`;
    expect(parse(`add ${text}  `)).toEqual({ action: 'add', args: { text } });
    expect(parse('add "quoted"')).toEqual({ action: 'add', args: { text: '"quoted"' } });
  });

  it('takes a quoted word as a whole and an apostrophe as a letter', () => {
    expect(parse(`move "my notes" Ben's`)).toEqual({ action: 'move', args: { from: 'my notes', to: `Ben's` } });
    expect(tokenize(`a "b c" d's`).map(({ value }) => value)).toEqual(['a', 'b c', `d's`]);
  });

  it('reads flags anywhere, with a space or an equals sign', () => {
    expect(parse('n1 --effort high --reset')).toEqual({ action: undefined, args: { id: 'n1', effort: 'high', reset: true } });
    expect(parse('--effort=high n1')).toEqual({ action: undefined, args: { id: 'n1', effort: 'high' } });
  });

  it.each([
    ['--efort high', 'Unknown option --efort. Did you mean --effort?'],
    ['--zzz', 'Unknown option --zzz'],
    ['--constructor', 'Unknown option --constructor'],
    ['--effort', '--effort needs a value'],
    ['--effort --reset', '--effort needs a value'],
    ['--reset=yes', '--reset takes no value'],
    ['move a', 'Missing to'],
    ['add', 'Missing text'],
    ['move a b c', 'Unexpected "c"'],
    ['list all', 'Unexpected "all"'],
  ])('refuses %j and says how it is typed', (text, error) => {
    expect(parse(text)).toEqual({ error, usage: expect.stringMatching(/^\/notes/) });
  });

  it('takes a slip in the name of an action for what it is', () => {
    expect(parse('lsit extra')).toEqual({ error: '/notes has no action "lsit". Did you mean /notes list?', usage: undefined });
  });

  it('explains a command without a bare action, and one without arguments', () => {
    const only = { ...notes, actions: notes.actions.slice(1) };
    expect(parse('', only)).toEqual({ error: 'Say what to do', usage: '/notes add | move | list' });
    expect(parse('what', only)).toEqual({ error: '/notes has no action "what".', usage: '/notes add | move | list' });
    expect(parse('now', exit)).toEqual({ error: '/exit takes no arguments' });
  });

  it('writes the usage from the same description', () => {
    expect(notes.actions.map(action => usageOf(notes, action))).toEqual([
      '/notes [id] [--effort <level>] [--reset]', '/notes add <text>', '/notes move <from> <to> [--force]', '/notes list',
    ]);
  });
});

describe('slotAt', () => {
  const slot = (text: string, command = notes) => slotAt(command, text, text.length);

  it('offers an action or the first argument right after the name', () => {
    expect(slot(' ')).toMatchObject({ action: true, arg: { name: 'id' }, start: 1, end: 1 });
    expect(slot(' li')).toMatchObject({ action: true, start: 1, end: 3 });
  });

  it('goes on to the next argument, the value of a flag, and the flags that are left', () => {
    expect(slot(' move a ')).toMatchObject({ action: false, arg: { name: 'to' } });
    expect(slot(' n1 --effort ')).toMatchObject({ arg: { name: 'level' } });
    expect(slot(' --reset --')).toMatchObject({ action: false, flags: ['effort'] });
    expect(slot(' move a b ').arg).toBeUndefined();
  });

  it('replaces the whole of a free text', () => {
    expect(slot(' add my long')).toMatchObject({ arg: { name: 'text' }, start: 5, end: 12 });
  });
});

describe('nearest', () => {
  it('finds a slip of the finger, and nothing that is only similar', () => {
    const names = ['model', 'memory', 'exit', 'mcp'];
    expect(nearest('moddel', names)).toBe('model');
    expect(nearest('mdoel', names)).toBe('model');
    expect(nearest('EXTI', names)).toBe('exit');
    expect(nearest('mpc', names)).toBe('mcp');
    expect(nearest('todo', names)).toBeUndefined();
    expect(nearest('tmp', names)).toBeUndefined();
  });
});
