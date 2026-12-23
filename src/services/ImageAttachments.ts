/**
 * ImageAttachments - images dropped or pasted into the prompt
 *
 * The prompt shows an attachment as an inline `[Image #n]` token, and the token
 * in the submitted text is what attaches the image. Keeping the association in
 * the text means drafts, queued follow-ups, history recall and rewind all carry
 * their images without separate bookkeeping.
 *
 * Bytes are read when the image is dropped, not when the message is sent: macOS
 * moves a screenshot out of its temporary directory seconds after capture, so
 * the dropped path may no longer exist by then.
 */

import { readFileSync } from 'node:fs';
import { isImageFile, loadImageForModel } from '../utils/imageUtils.js';
import { parseDroppedPaths } from '../security/UserReferencedPaths.js';
import { logger } from './Logger.js';

/** Listed as images elsewhere, but the image decoder cannot open them. */
const UNDECODABLE = /\.bmp$/i;

const TOKEN = /\[Image #(\d+)\]/g;

const attachments = new Map<number, Promise<string>>();
let lastId = 0;

const tokenIds = (text: string): number[] => [...text.matchAll(TOKEN)].map(match => Number(match[1]));

/**
 * Attach the images in dropped text and return the tokens that replace it.
 * Returns undefined, leaving the text alone, unless it consists entirely of
 * paths to readable images.
 *
 * @param existingText - Text already using image numbers (a resumed
 *   conversation, say), so a new image never reuses one of them.
 */
export function attachDroppedImages(text: string, existingText: Iterable<string> = []): string | undefined {
  const paths = parseDroppedPaths(text);
  if (!paths?.length || !paths.every(path => isImageFile(path) && !UNDECODABLE.test(path))) return undefined;

  let images: Buffer[];
  try {
    images = paths.map(path => readFileSync(path));
  } catch (error) {
    logger.debug('[IMAGES] Could not read a dropped image, keeping its path as text:', error);
    return undefined;
  }

  for (const existing of existingText) {
    for (const id of tokenIds(existing)) lastId = Math.max(lastId, id);
  }
  return images.map((data, index) => {
    const id = ++lastId;
    const encoded = loadImageForModel(paths[index]!, data).then(image => image.base64);
    // The failure is reported when the message is sent.
    encoded.catch(() => undefined);
    attachments.set(id, encoded);
    return `[Image #${id}]`;
  }).join(' ');
}

/** Attachments named by tokens in text, once each, in order of first appearance. */
export function imageAttachmentIds(text: string): number[] {
  return [...new Set(tokenIds(text))].filter(id => attachments.has(id));
}

/** Base64 image for an attachment; rejects if it was forgotten or could not be decoded. */
export async function loadImageAttachment(id: number): Promise<string> {
  const image = attachments.get(id);
  if (!image) throw new Error(`Image #${id} is not attached`);
  return image;
}

/** Whether text contains a token for an image attached in this process. */
export function hasImageAttachments(text: string): boolean {
  return imageAttachmentIds(text).length > 0;
}

/** Base64 images for the tokens in text, in order of first appearance. */
export function resolveImageAttachments(text: string): Promise<string[]> {
  return Promise.all(imageAttachmentIds(text).map(loadImageAttachment));
}

/** Where image tokens stand in text. Part of one would name nothing. */
export const imageTokenSpans = (text: string): { start: number; end: number }[] =>
  [...text.matchAll(TOKEN)].map(({ index, 0: token }) => ({ start: index, end: index + token.length }));

/** Forget every attachment. @testonly */
export function clearImageAttachments(): void {
  attachments.clear();
  lastId = 0;
}
