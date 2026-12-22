import { useCallback, useEffect, useRef, useState } from 'react';
import { copyToClipboard } from '@utils/clipboard.js';
import { nativeSelectionKey } from '@utils/terminal.js';

const NOTICE_MS = 2500;

/** Copies what is selected in the conversation and says so for a moment. */
export function useSelectionNotice(copy = copyToClipboard): {
  notice: string | undefined;
  onSelect: (text: string | null) => void;
} {
  const [notice, setNotice] = useState<string>();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latest = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);

  const onSelect = useCallback((text: string | null) => {
    const request = ++latest.current;
    const show = (message: string) => {
      // A slower copy must not announce itself over a later one.
      if (request !== latest.current) return;
      setNotice(message);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setNotice(undefined), NOTICE_MS);
    };
    if (text === null) return show(`Hold ${nativeSelectionKey()} and drag to select here`);
    const lines = text.split('\n').length;
    const characters = Array.from(text).length;
    const amount = lines > 1 ? `${lines} lines` : `${characters} character${characters === 1 ? '' : 's'}`;
    void copy(text).then(result => show(result === 'copied' ? `Copied ${amount}` : `Sent ${amount} to the terminal's clipboard`));
  }, [copy]);

  return { notice, onSelect };
}
