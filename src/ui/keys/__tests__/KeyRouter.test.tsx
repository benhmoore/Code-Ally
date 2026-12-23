import React, { useState } from 'react';
import { Text } from 'ink';
import { describe, expect, it, vi } from 'vitest';
import { KEY, mount, Owner } from '../../components/__tests__/helpers/keys.js';
import { TextInput } from '../../components/TextInput.js';
import { KeyScope, useKeyGuard, useKeyObserver, useKeyOwner, useKeys, useSendKey } from '../KeyRouter.js';
import { chord, SCOPES, type KeyPress, type Scope } from '../keymap.js';

/** Records what reaches a scope as `scope:action`, or the typed text without an action. */
function Listener({ scope, log, handles = true, active }: {
  scope: Scope; log: string[]; handles?: boolean; active?: boolean;
}) {
  useKeys(scope, (action, { input }) => {
    log.push(`${scope}:${action ?? input}`);
    return handles;
  }, active);
  return null;
}

describe('scopes', () => {
  it('gives a key to the first scope in order that handles it, whatever the render order', async () => {
    const log: string[] = [];
    const press = mount(<>
      <Listener scope="app" log={log}/>
      <Listener scope="composer" log={log}/>
      <Listener scope="completion" log={log} handles={false}/>
      <Listener scope="fleet" log={log} active={false}/>
    </>);
    await press(KEY.escape);
    expect(log).toEqual(['completion:dismiss', 'composer:interrupt']);
  });

  it.each(['request', 'surface'] as const)('keeps what a %s does not handle from everything but the transcript and app', async modal => {
    const log: string[] = [];
    const press = mount(SCOPES.map(scope => (
      <Listener key={scope} scope={scope} log={log} handles={scope === 'app'} active={scope === modal || !['request', 'surface'].includes(scope)}/>
    )));
    await press('z');
    expect(log).toEqual([`${modal}:z`, 'transcript:z', 'app:z']);
  });

  it('puts a request in front of the surface it covers', async () => {
    const log: string[] = [];
    const press = mount(<><Listener scope="surface" log={log}/><Listener scope="request" log={log} handles={false}/></>);
    await press(KEY.escape);
    expect(log).toEqual(['request:cancel']);
  });

  it('asks guards from the outside in, then handlers from the inside out', async () => {
    const log: string[] = [];
    function Level({ name, children }: { name: string; children?: React.ReactNode }) {
      useKeyGuard('surface', () => { log.push(`guard ${name}`); return false; });
      useKeys('surface', () => { log.push(name); return false; });
      return <KeyScope>{children}</KeyScope>;
    }
    const press = mount(<Level name="outer"><Level name="inner"/></Level>);
    await press('z');
    expect(log).toEqual(['guard outer', 'guard inner', 'inner', 'outer']);
  });

  it('silences everything inside an inactive scope', async () => {
    const log: string[] = [];
    const press = mount(<>
      <KeyScope scope="request" active={false}><Listener scope="request" log={log}/></KeyScope>
      <Listener scope="composer" log={log}/>
    </>);
    await press('z');
    expect(log).toEqual(['composer:z']);
  });

  it('gives a text field the scope it is shown in', async () => {
    function Field() {
      const [value, setValue] = useState('');
      const [cursor, setCursor] = useState(0);
      return <TextInput value={value} onValueChange={setValue} cursorPosition={cursor} onCursorChange={setCursor} onSubmit={() => {}}/>;
    }
    const press = mount(<>
      <Owner scope="surface"/>
      <Text>composer</Text><Field/>
      <Text>surface</Text><KeyScope scope="surface"><Field/></KeyScope>
    </>);
    await press('typed');
    expect(press.frame().indexOf('typed')).toBeGreaterThan(press.frame().indexOf('surface'));
    expect(press.frame().split('typed')).toHaveLength(2);
  });
});

describe('presses', () => {
  it('drops releases, once and for everyone', async () => {
    const log: string[] = [];
    const seen = vi.fn();
    function Observer() {
      useKeyObserver(seen);
      return null;
    }
    const press = mount(<><Listener scope="composer" log={log}/><Observer/></>);
    await press('\x1b[97;1:1u', '\x1b[97;1:3u');
    expect(log).toEqual(['composer:a']);
    expect(seen).toHaveBeenCalledOnce();
  });

  it('delivers a paste as text that is never a shortcut', async () => {
    const presses: Array<[string | undefined, string]> = [];
    function Paste() {
      useKeys('surface', (action, { input }) => { presses.push([action, input]); return true; });
      return null;
    }
    const press = mount(<Paste/>);
    await press(KEY.paste('r'), 'r');
    expect(presses).toEqual([[undefined, 'r'], ['retry', 'r']]);
  });

  it('renders each key before the next, however many arrive in one chunk', async () => {
    const opened: number[] = [];
    function Rows() {
      const [selected, select] = useState(0);
      useKeys('surface', action => {
        if (action === 'down') select(selected + 1);
        if (action === 'select') opened.push(selected);
        return true;
      });
      return null;
    }
    const press = mount(<Rows/>);
    await press(KEY.down + KEY.down + KEY.enter);
    expect(opened).toEqual([2]);
    await press(KEY.down.repeat(200) + KEY.enter);
    await vi.waitFor(() => expect(opened).toEqual([2, 202]));
  });

  it('gives a key to what the key before it opened', async () => {
    const log: string[] = [];
    function Opener() {
      const [open, setOpen] = useState(false);
      useKeys('composer', () => { log.push('composer'); setOpen(true); return true; });
      return open && <Listener scope="surface" log={log}/>;
    }
    const press = mount(<Opener/>);
    await press(KEY.enter + KEY.up);
    expect(log).toEqual(['composer', 'surface:up']);
  });

  it('separates control keys that arrive in one chunk', async () => {
    const log: string[] = [];
    const press = mount(<Listener scope="app" log={log}/>);
    await press('\x03\x03\x0f');
    expect(log).toEqual(['app:interrupt', 'app:interrupt', 'app:details']);
  });

  it('takes Enter and Tab for keys too, but not beside text', async () => {
    const log: string[] = [];
    const press = mount(<Listener scope="surface" log={log}/>);
    await press('\r\r', '\t\t', '\x05\r');
    expect(log).toEqual(['surface:select', 'surface:select', 'surface:next', 'surface:next', 'surface:last', 'surface:select']);
    await press('a\rb');
    expect(log.slice(6)).toEqual(['surface:a\rb']);
  });

  it('hands a press to one scope past the usual order', async () => {
    const log: string[] = [];
    function Forward() {
      const send = useSendKey();
      useKeys('request', (_action, press) => send('composer', press));
      return null;
    }
    const press = mount(<><Forward/><Listener scope="composer" log={log}/></>);
    await press('z');
    expect(log).toEqual(['composer:z']);
  });

  it.each<[string | undefined, Partial<KeyPress['key']>, string]>([
    ['ctrl+enter', { return: true, ctrl: true }, ''],
    ['alt+enter', {}, '\r'],
    ['shift+tab', { tab: true, shift: true }, ''],
    ['backspace', { delete: true }, ''],
    ['n', { shift: true }, 'N'],
    ['space', {}, ' '],
    [undefined, {}, 'two'],
  ])('names %s', (name, key, input) => {
    expect(chord({ input, key: key as KeyPress['key'] })).toBe(name);
  });
});

it('reports who has a key now, for the hints', async () => {
  function Owners() {
    return <Text>{`esc=${useKeyOwner('esc')} enter=${useKeyOwner('enter')}`}</Text>;
  }
  const view = (scope?: Scope) => <><Owner scope="composer"/>{scope && <Owner key={scope} scope={scope}/>}<Owners/></>;
  const press = mount(view());
  await press();
  expect(press.frame()).toContain('esc=composer enter=composer');
  press.rerender(view('browsing'));
  await press();
  expect(press.frame()).toContain('esc=browsing enter=composer');
  press.rerender(view('request'));
  await press();
  expect(press.frame()).toContain('esc=request enter=request');
});
