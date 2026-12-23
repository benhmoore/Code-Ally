import { useCallback, useRef } from 'react';
import { copyToClipboard } from '@utils/clipboard.js';
import { nativeSelectionKey } from '@utils/terminal.js';
import type { Notify } from '../shell/notices.js';
import { plural } from '../theme/format.js';

/** Copies what is selected in the conversation and says so. */
export function useSelectionCopy(notify: Notify, copy = copyToClipboard): (text: string | null) => void {
  const latest = useRef(0);
  return useCallback((text: string | null) => {
    const request = ++latest.current;
    if (text === null) return notify(`Hold ${nativeSelectionKey()} and drag to select here`);
    const lines = text.split('\n').length;
    const amount = lines > 1 ? plural(lines, 'line') : plural(Array.from(text).length, 'character');
    void copy(text).then(result => {
      // A slower copy must not announce itself over a later one.
      if (request === latest.current) notify(result === 'copied' ? `Copied ${amount}` : `Sent ${amount} to the terminal's clipboard`);
    });
  }, [notify, copy]);
}
