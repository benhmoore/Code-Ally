/**
 * Short messages that need no answer. There is one place for them, in the
 * footer, so the newest replaces the one before it and nothing has to be closed.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ActivityStream } from '@services/ActivityStream.js';
import { ActivityEventType } from '@shared/index.js';
import { useKeyObserver } from '../keys/KeyRouter.js';

const NOTICE_MS = 4000;

export interface Notice {
  text: string;
  /** Something the user asked for did not happen. Stays until they press a key. */
  failed?: boolean;
}
export type Notify = (text: string, options?: Omit<Notice, 'text'>) => void;

/** Shows what is passed to `notify` and what services confirm on the streams. */
export function useNotices(streams: readonly ActivityStream[]): { notice: Notice | undefined; notify: Notify } {
  const [notice, setNotice] = useState<Notice>();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const notify = useCallback<Notify>((text, options) => {
    clearTimeout(timer.current);
    // It has one row, and an error can bring line breaks.
    setNotice({ text: text.replace(/\s+/g, ' ').trim(), ...options });
    if (!options?.failed) timer.current = setTimeout(() => setNotice(undefined), NOTICE_MS);
  }, []);
  useKeyObserver(() => { if (notice?.failed) setNotice(undefined); });

  useEffect(() => {
    const unsubscribes = [...new Set(streams)].map(stream => stream.subscribe(ActivityEventType.STATUS_MESSAGE, event => {
      if (event.data.transient === true && typeof event.data.message === 'string') notify(event.data.message);
    }));
    return () => unsubscribes.forEach(unsubscribe => unsubscribe());
  }, [streams, notify]);

  return { notice, notify };
}
