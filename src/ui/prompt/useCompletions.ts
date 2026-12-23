/** Suggestions for the word at the cursor, and the keys of their list. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { type Completion, applyCompletion } from '@services/completion.js';
import type { CompletionProvider } from '@services/CompletionProvider.js';
import { logger } from '@services/Logger.js';
import { UI_DELAYS } from '@config/constants.js';
import { formatError } from '@utils/errorUtils.js';
import { useKeys } from '../keys/KeyRouter.js';
import { completionEffect, type CompletionKey } from '../utils/completionUtils.js';
import { edit, type Caret, type EditorState } from './editor.js';

const PAGE = 8;

export interface CompletionMenu {
  items: readonly Completion[];
  index: number;
  /** The user went to this one with the arrows. */
  chosen: boolean;
  /** What it was made for. */
  source: Caret;
}

interface CompletionOptions {
  provider?: CompletionProvider;
  draft: EditorState;
  /** The conversation is one of an agent, where fewer commands apply. */
  child: boolean;
  /** Whether typing brings up suggestions. */
  enabled: boolean;
  onChange: (next: EditorState) => void;
  onSend: (text: string) => void;
}

const same = (a: Caret, b: Caret): boolean => a.text === b.text && a.cursor === b.cursor;

export function useCompletions({ provider, draft, child, enabled, onChange, onSend }: CompletionOptions) {
  const [menu, setMenu] = useState<CompletionMenu>();
  // Read once an answer arrives, after which both can have changed.
  const latest = useRef({ draft, menu });
  latest.current = { draft, menu };
  const request = useRef(0);

  /** Returns undefined when something newer has taken over. */
  const load = useCallback(async (): Promise<{ menu?: CompletionMenu } | undefined> => {
    const source = latest.current.draft;
    const id = ++request.current;
    let items: Completion[] = [];
    try {
      if (provider && source.text.trim()) items = await provider.getCompletions(source.text, source.cursor, child);
    } catch (error) {
      logger.debug(`[COMPLETION] ${formatError(error)}`);
    }
    if (id !== request.current) return undefined;
    const before = latest.current.menu;
    const chosen = before?.chosen ? before.items[before.index] : undefined;
    const kept = items.findIndex(({ type, value }) => type === chosen?.type && value === chosen.value);
    const next = items.length ? { items, index: Math.max(0, kept), chosen: kept >= 0, source } : undefined;
    setMenu(next);
    return { menu: next };
  }, [provider, child]);

  const close = useCallback(() => {
    request.current++;
    setMenu(undefined);
  }, []);

  useEffect(() => {
    // An answer to an earlier text is not one to this.
    request.current++;
    if (!enabled || !draft.text) {
      setMenu(undefined);
      return undefined;
    }
    const timer = setTimeout(() => void load(), UI_DELAYS.COMPLETION_DEBOUNCE);
    return () => clearTimeout(timer);
  }, [draft.text, draft.cursor, enabled, load]);
  useEffect(() => () => { request.current++; }, []);

  const accept = async (key: CompletionKey): Promise<void> => {
    const { draft: typed } = latest.current;
    let current = menu;
    if (current && !same(current.source, typed)) {
      const loaded = await load();
      if (!loaded || !same(latest.current.draft, typed)) return;
      current = loaded.menu;
    }
    close();
    const completion = current?.items[current.index];
    if (!current || !completion) {
      if (key === 'enter') onSend(typed.text);
      return;
    }
    const effect = completionEffect(completion, key, current.chosen);
    const applied = applyCompletion(typed.text, completion, effect === 'insert');
    if (effect === 'send') onSend(typed.text);
    else if (effect === 'run') onSend(applied.text);
    // Typed in full already, so there is nothing to complete.
    else if (key === 'enter' && applied.text.trimEnd() === typed.text.trimEnd()) onSend(typed.text);
    else onChange(edit(typed, { type: 'replace', ...applied }));
  };

  const count = menu?.items.length ?? 0;
  const go = (index: number): true => {
    setMenu(current => current && { ...current, index, chosen: true });
    return true;
  };
  useKeys('completion', action => {
    if (!menu) return false;
    switch (action) {
      // Around the ends, so another press always shows something.
      case 'up': return go((menu.index - 1 + count) % count);
      case 'down': return go((menu.index + 1) % count);
      case 'pageUp': return go(Math.max(0, menu.index - PAGE));
      case 'pageDown': return go(Math.min(count - 1, menu.index + PAGE));
      case 'accept': void accept('enter'); return true;
      case 'complete': void accept('tab'); return true;
      // Dismissal never interrupts a running agent on the same press.
      case 'dismiss': close(); return true;
      default: return false;
    }
  }, menu !== undefined);

  return { menu, load, close };
}
