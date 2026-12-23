import React from 'react';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { useKeys } from '../../keys/KeyRouter.js';
import { render } from './helpers/keys.js';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InputPrompt } from '../InputPrompt.js';
import { BottomAlignedLayout } from '../BottomAlignedLayout.js';
import { clearImageAttachments } from '../../../services/ImageAttachments.js';

class Stdout extends EventEmitter {
  columns = 80; rows = 24; isTTY = true; output = '';
  write = (chunk: string) => { this.output += chunk; return true; };
}
class Stdin extends PassThrough {
  isTTY = true; setRawMode = () => this; ref = () => this; unref = () => this;
}
const settle = () => new Promise(resolve => setTimeout(resolve, 40));
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

describe('prompt entry', () => {
  let directory: string;
  let file: string;
  let unmount: (() => void) | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'prompt-'));
    file = path.join(directory, 'a.png');
    await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } }).png().toFile(file);
  });
  afterEach(async () => {
    unmount?.();
    clearImageAttachments();
    await rm(directory, { recursive: true, force: true });
  });

  async function type(...chunks: string[]) {
    const onSubmit = vi.fn();
    const stdin = new Stdin();
    const stdout = new Stdout();
    ({ unmount } = render(<InputPrompt onSubmit={onSubmit} />, {
      stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true, patchConsole: false, exitOnCtrlC: false,
    }));
    await settle();
    for (const chunk of chunks) { stdin.write(chunk); await settle(); }
    return { onSubmit, stdout };
  }

  it.each([['Shift+Enter', '\x1b[13;2u'], ['Ctrl+J', '\n'], ['Ctrl+J with the kitty protocol', '\x1b[106;5u']])(
    '%s adds a line and Enter submits', async (_name, sequence) => {
      const { onSubmit } = await type('one', sequence, 'two', '\r');
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith('one\ntwo', undefined);
    });

  it.each([['bracketed', paste], ['unbracketed', (text: string) => text]])(
    'shows a %s dropped image inline', async (_name, wrap) => {
      const { onSubmit, stdout } = await type('fix', wrap(`${file} `), 'please', '\r');
      expect(stdout.output).toContain('fix [Image #1]');
      expect(onSubmit).toHaveBeenCalledWith('fix [Image #1] please', undefined);
    });

  it('removes the whole marker with one backspace or word deletion', async () => {
    const { onSubmit } = await type('keep ', paste(file), '\x7f', '\x7f', paste(file), '\x17', 'done', '\r');
    expect(onSubmit).toHaveBeenCalledWith('keep done', undefined);
  });

  it('pastes ordinary multi-line text without submitting', async () => {
    const { onSubmit } = await type(paste('a\r\nb\r'));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('keeps the path in a shell command', async () => {
    const { onSubmit } = await type('!open ', paste(file), '\r');
    expect(onSubmit).toHaveBeenCalledWith(`!open ${file}`, undefined);
  });

  it('gives a paste to transcript search while it is open', async () => {
    const searched = vi.fn();
    function Search() {
      useKeys('search', (_action, { input, pasted }) => {
        searched(input, pasted);
        return true;
      });
      return null;
    }
    const stdin = new Stdin();
    const onDraftChange = vi.fn();
    ({ unmount } = render(
      <BottomAlignedLayout historyKey="main" footer={<InputPrompt onSubmit={vi.fn()} onDraftChange={onDraftChange} />}>
        <Search />
      </BottomAlignedLayout>, {
        stdout: new Stdout() as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream,
        debug: true, patchConsole: false, exitOnCtrlC: false,
      }));
    await settle();
    stdin.write(paste('needle'));
    await settle();
    expect(searched).toHaveBeenCalledExactlyOnceWith('needle', true);
    expect(onDraftChange).not.toHaveBeenCalled();
  });
});
