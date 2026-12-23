import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  attachDroppedImages, clearImageAttachments, hasImageAttachments, resolveImageAttachments, imageTokenSpans,
} from '../ImageAttachments.js';

describe('ImageAttachments', () => {
  let directory: string;
  const image = async (name: string, width = 4) => {
    const file = path.join(directory, name);
    await sharp({ create: { width, height: 4, channels: 3, background: 'red' } }).png().toFile(file);
    return file;
  };
  const widthOf = async (base64: string) => (await sharp(Buffer.from(base64, 'base64')).metadata()).width;

  beforeEach(async () => { directory = await mkdtemp(path.join(os.tmpdir(), 'attach-')); });
  afterEach(async () => {
    clearImageAttachments();
    await rm(directory, { recursive: true, force: true });
  });

  it('keeps an image whose file is removed right after the drop', async () => {
    const file = await image('Screenshot 2026-12-21 at 4.59.04\u202FPM.png', 7);
    expect(attachDroppedImages(file.replace(/ /g, '\\ ') + ' ')).toBe('[Image #1]');
    await rm(file);
    const [base64] = await resolveImageAttachments('see [Image #1]');
    expect(await widthOf(base64!)).toBe(7);
  });

  it('attaches several files and resolves them in text order, once each', async () => {
    const files = [await image('a.png', 5), await image('b.png', 6)];
    expect(attachDroppedImages(files.join(' '))).toBe('[Image #1] [Image #2]');
    const images = await resolveImageAttachments('[Image #2] then [Image #1] and [Image #2] and [Image #9]');
    expect(await Promise.all(images.map(widthOf))).toEqual([6, 5]);
  });

  it('leaves other text, other files and missing files alone', async () => {
    const file = await image('a.png');
    const notes = path.join(directory, 'notes.txt');
    await writeFile(notes, 'x');
    for (const text of [`look at ${file}`, `${file} please`, notes, `${file} ${notes}`, directory, path.join(directory, 'gone.png'), '']) {
      expect(attachDroppedImages(text)).toBeUndefined();
    }
  });

  it('numbers past tokens already used in the conversation', async () => {
    const file = await image('a.png');
    expect(attachDroppedImages(file, ['earlier [Image #3]'])).toBe('[Image #4]');
    expect(hasImageAttachments('[Image #3]')).toBe(false);
    expect(hasImageAttachments('[Image #4]')).toBe(true);
  });

  it('finds every token in a text', () => {
    const text = 'a [Image #1] and [Image #12], not [Image]';
    expect(imageTokenSpans(text).map(({ start, end }) => text.slice(start, end))).toEqual(['[Image #1]', '[Image #12]']);
  });
});
