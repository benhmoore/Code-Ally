import { useEffect, useState } from 'react';
import { imageAttachmentIds, loadImageAttachment } from '@services/ImageAttachments.js';

/** Unreadable attachments become empty data, which shows as having no preview. */
const UNREADABLE = '';

/** Images for the `[Image #n]` tokens in a draft; undefined while one is being read. */
export function useAttachedImages(text: string): (string | undefined)[] {
  const ids = imageAttachmentIds(text);
  const [loaded, setLoaded] = useState<ReadonlyMap<number, string>>(new Map());

  const key = ids.join(',');
  useEffect(() => {
    if (!key) return;
    let current = true;
    for (const id of key.split(',').map(Number)) {
      void loadImageAttachment(id).catch(() => UNREADABLE).then(data => {
        if (current) setLoaded(previous => previous.get(id) === data ? previous : new Map(previous).set(id, data));
      });
    }
    return () => { current = false; };
  }, [key]);

  return ids.map(id => loaded.get(id));
}
