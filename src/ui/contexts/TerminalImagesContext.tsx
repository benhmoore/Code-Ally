import { createContext, useCallback, useContext, useEffect, useSyncExternalStore } from 'react';
import type { TerminalImages, Thumbnail } from '@services/TerminalImages.js';

/** Null when previews are turned off or there is no terminal to draw them. */
export const TerminalImagesContext = createContext<TerminalImages | null>(null);

const noSubscription = () => () => undefined;
const disabled = () => false;

/** The image store, once the terminal has confirmed that it can draw images. */
export function useTerminalImages(): TerminalImages | null {
  const images = useContext(TerminalImagesContext);
  const enabled = useSyncExternalStore(images?.subscribe ?? noSubscription, images?.isEnabled ?? disabled);
  return enabled ? images : null;
}

/** Thumbnail for a base64 image, held while the caller is mounted. Undefined data is still loading. */
export function useThumbnail(images: TerminalImages, data: string | undefined): Thumbnail {
  const thumbnail = useSyncExternalStore(
    images.subscribe,
    useCallback(() => data === undefined ? undefined : images.get(data), [images, data]),
  );
  useEffect(() => data === undefined ? undefined : images.acquire(data), [images, data]);
  return thumbnail ?? { status: 'loading' };
}
