/**
 * TerminalImages - thumbnails held by the terminal
 *
 * Views acquire an image while they are mounted. Each distinct image is sent
 * once however many views show it, and is deleted from the terminal once it is
 * unused and enough newer ones have followed.
 *
 * Disabled until the terminal has confirmed that it can draw images, so views
 * can use it unconditionally and show nothing extra elsewhere.
 */

import { randomInt } from 'node:crypto';
import { renderThumbnail } from '../utils/imageUtils.js';
import { MAX_IMAGE_ID, deleteImage, imagePlaceholder, transmitImage } from '../utils/terminalGraphics.js';
import { IMAGE_PREVIEW } from '../config/constants.js';
import { logger } from './Logger.js';

export type Thumbnail =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; columns: number; /** Placeholder rows; print unchanged. */ text: string };

interface Entry {
  id: number;
  users: number;
  thumbnail: Thumbnail;
}

const LOADING: Thumbnail = { status: 'loading' };
const FAILED: Thumbnail = { status: 'failed' };

export class TerminalImages {
  /** Keyed by base64 content, least recently acquired first. */
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  // IDs are shared with anything else drawing in this terminal, so start somewhere unlikely.
  private lastId = randomInt(MAX_IMAGE_ID);
  private state: 'pending' | 'enabled' | 'disposed' = 'pending';

  constructor(private readonly write: (sequence: string) => void) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  isEnabled = (): boolean => this.state === 'enabled';

  enable(): void {
    if (this.state !== 'pending') return;
    this.state = 'enabled';
    this.notify();
  }

  get(data: string, scale = 1): Thumbnail {
    if (scale !== 1) data = `${scale}:${data}`;
    return this.entries.get(data)?.thumbnail ?? LOADING;
  }

  /** Keep an image available until the returned function is called. */
  acquire(source: string, scale = 1): () => void {
    const data = scale === 1 ? source : `${scale}:${source}`;
    if (!this.isEnabled()) return () => undefined;
    let entry = this.entries.get(data);
    if (entry) {
      this.entries.delete(data);
    } else {
      entry = { id: this.nextId(), users: 0, thumbnail: LOADING };
      void this.load(data, entry, source, scale);
    }
    this.entries.set(data, entry);
    entry.users++;

    const acquired = entry;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      acquired.users--;
      this.evict();
    };
  }

  /** Delete every image from the terminal and accept no more. */
  dispose(): void {
    if (this.state === 'disposed') return;
    this.state = 'disposed';
    const sequence = [...this.entries.values()].map(deleteEntry).join('');
    this.entries.clear();
    if (sequence) this.write(sequence);
  }

  private async load(data: string, entry: Entry, source: string, scale: number): Promise<void> {
    let thumbnail = FAILED;
    let sequence = '';
    try {
      const { png, width, height } = await renderThumbnail(source, scale);
      const { MIN_COLUMNS, CELL_ASPECT } = IMAGE_PREVIEW;
      const ROWS = IMAGE_PREVIEW.ROWS * scale;
      const MAX_COLUMNS = IMAGE_PREVIEW.MAX_COLUMNS * scale;
      const columns = Math.min(MAX_COLUMNS, Math.max(MIN_COLUMNS, Math.round(ROWS * CELL_ASPECT * width / height)));
      sequence = transmitImage(entry.id, png, columns, ROWS);
      thumbnail = { status: 'ready', columns, text: imagePlaceholder(entry.id, columns, ROWS) };
    } catch (error) {
      logger.debug('[IMAGES] Could not render a preview:', error);
    }
    // Evicted or disposed while rendering.
    if (this.entries.get(data) !== entry) return;
    // The terminal must hold the image before its placeholders are printed.
    if (sequence) this.write(sequence);
    entry.thumbnail = thumbnail;
    this.notify();
  }

  private evict(): void {
    let excess = this.entries.size - IMAGE_PREVIEW.CACHE_SIZE;
    for (const [data, entry] of this.entries) {
      if (excess <= 0) return;
      if (entry.users > 0) continue;
      this.entries.delete(data);
      const sequence = deleteEntry(entry);
      if (sequence) this.write(sequence);
      excess--;
    }
  }

  private nextId(): number {
    this.lastId = this.lastId % MAX_IMAGE_ID + 1;
    return this.lastId;
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

/** Only a ready image was ever sent. */
function deleteEntry(entry: Entry): string {
  return entry.thumbnail.status === 'ready' ? deleteImage(entry.id) : '';
}
