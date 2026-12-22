import { IMAGE_PREVIEW } from '@config/constants.js';

/** Images one timeline item offers for preview. */
export interface ImageSource {
  key: string;
  /** A submitted prompt, which shows its own images. */
  startsTurn: boolean;
  images: readonly string[];
}

export interface ImagePreviews {
  images: string[];
  /** Images left out because the turn has shown enough. */
  hidden: number;
}

/**
 * Choose the images shown below each tool row.
 *
 * Within a turn an image appears once, even if the user attached it and the
 * agent then read it again, and a limit keeps long runs of reads from filling
 * the conversation. Earlier choices never change as later items arrive.
 */
export function planImagePreviews(sources: Iterable<ImageSource>): Map<string, ImagePreviews> {
  const plan = new Map<string, ImagePreviews>();
  let seen = new Set<string>();
  let remaining: number = IMAGE_PREVIEW.MAX_PER_TURN;

  for (const { key, startsTurn, images } of sources) {
    if (startsTurn) {
      seen = new Set(images);
      remaining = IMAGE_PREVIEW.MAX_PER_TURN;
      continue;
    }
    const unseen = [...new Set(images)].filter(image => !seen.has(image));
    if (!unseen.length) continue;
    for (const image of unseen) seen.add(image);
    // The row counts what it cannot fit, so only images it can show use the allowance.
    const shown = unseen.slice(0, Math.min(remaining, IMAGE_PREVIEW.MAX_PER_ROW));
    remaining -= shown.length;
    plan.set(key, { images: shown, hidden: unseen.length - shown.length });
  }
  return plan;
}
