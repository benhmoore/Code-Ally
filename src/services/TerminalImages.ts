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
  | { status: 'ready'; columns: number; rows: number; /** Placeholder rows; print unchanged. */ text: string };

/** Cells an expanded image may fill. Without one an image is a preview. */
export interface ImageBox {
  columns: number;
  rows: number;
}

const keyOf = (data: string, box?: ImageBox): string => box ? `${box.columns}x${box.rows}:${data}` : data;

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

  get(data: string, box?: ImageBox): Thumbnail {
    return this.entries.get(keyOf(data, box))?.thumbnail ?? LOADING;
  }

  /** Keep an image available until the returned function is called. */
  acquire(source: string, box?: ImageBox): () => void {
    const data = keyOf(source, box);
    if (!this.isEnabled()) return () => undefined;
    let entry = this.entries.get(data);
    if (entry) {
      this.entries.delete(data);
    } else {
      entry = { id: this.nextId(), users: 0, thumbnail: LOADING };
      void this.load(data, entry, source, box);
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

  private async load(data: string, entry: Entry, source: string, box?: ImageBox): Promise<void> {
    let thumbnail = FAILED;
    let sequence = '';
    try {
      const { png, width, height } = await renderThumbnail(source, box);
      const { MIN_COLUMNS, CELL_ASPECT } = IMAGE_PREVIEW;
      const maxColumns = box?.columns ?? IMAGE_PREVIEW.MAX_COLUMNS;
      let rows: number = box?.rows ?? IMAGE_PREVIEW.ROWS;
      const columns = Math.min(maxColumns, Math.max(MIN_COLUMNS, Math.round(rows * CELL_ASPECT * width / height)));
      // A wide image expands until it fills the width, and is then only as tall as it needs.
      if (box) rows = Math.min(rows, Math.max(1, Math.round(columns * height / (width * CELL_ASPECT))));
      sequence = transmitImage(entry.id, png, columns, rows);
      thumbnail = { status: 'ready', columns, rows, text: imagePlaceholder(entry.id, columns, rows) };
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
