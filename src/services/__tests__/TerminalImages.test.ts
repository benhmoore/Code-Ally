import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { TerminalImages } from '../TerminalImages.js';
import { IMAGE_PREVIEW } from '../../config/constants.js';

const image = async (width: number, height: number) =>
  (await sharp({ create: { width, height, channels: 3, background: 'red' } }).png().toBuffer()).toString('base64');

function setup() {
  const written: string[] = [];
  const images = new TerminalImages(sequence => { written.push(sequence); });
  images.enable();
  const ready = (data: string) => vi.waitFor(() => {
    const thumbnail = images.get(data);
    if (thumbnail.status !== 'ready') throw new Error(thumbnail.status);
    return thumbnail;
  });
  return { images, written, ready };
}

describe('TerminalImages', () => {
  it('sends an image once for any number of views, before it is announced', async () => {
    const { images, written, ready } = setup();
    const data = await image(40, 20);
    let sentWhenAnnounced = 0;
    images.subscribe(() => { sentWhenAnnounced = written.length; });
    images.acquire(data);
    images.acquire(data);
    expect((await ready(data)).columns).toBeGreaterThan(IMAGE_PREVIEW.ROWS);
    expect(written).toHaveLength(1);
    expect(sentWhenAnnounced).toBe(1);
  });

  it.each([[2000, 10, IMAGE_PREVIEW.MAX_COLUMNS], [10, 2000, IMAGE_PREVIEW.MIN_COLUMNS]])(
    'bounds the width of a %dx%d image', async (width, height, columns) => {
      const { images, ready } = setup();
      const data = await image(width, height);
      images.acquire(data);
      expect((await ready(data)).columns).toBe(columns);
    });

  it('reports data that is not an image without sending it', async () => {
    const { images, written } = setup();
    images.acquire('bm9wZQ==');
    images.acquire('');
    await vi.waitFor(() => expect([images.get('bm9wZQ=='), images.get('')]).toEqual([{ status: 'failed' }, { status: 'failed' }]));
    expect(written).toEqual([]);
  });

  it('deletes the oldest unused images and never one in use', async () => {
    const { images, written, ready } = setup();
    const kept = await image(1, 1);
    const unused = await image(2, 1);
    images.acquire(kept);
    await ready(kept);
    images.acquire(unused)();
    await ready(unused);
    for (let index = 0; index < IMAGE_PREVIEW.CACHE_SIZE; index++) images.acquire(`invalid-${index}`)();
    expect(images.get(kept).status).toBe('ready');
    expect(images.get(unused).status).toBe('loading');
    expect(written.filter(sequence => sequence.includes('a=d'))).toHaveLength(1);
  });

  it('deletes its images on dispose and sends nothing afterwards', async () => {
    const { images, written, ready } = setup();
    const [sent, pending] = [await image(3, 1), await image(4, 1)];
    images.acquire(sent);
    await ready(sent);
    images.acquire(pending);
    images.dispose();
    images.dispose();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(written).toHaveLength(2);
    expect(written[1]).toContain('a=d,d=I');
  });

  it('does nothing until enabled', () => {
    const write = vi.fn();
    const images = new TerminalImages(write);
    images.acquire('data')();
    images.dispose();
    images.enable();
    expect(images.isEnabled()).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });
});
