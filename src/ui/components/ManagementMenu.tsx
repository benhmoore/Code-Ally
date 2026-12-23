import React, { useRef, useState } from 'react';
import { Text } from 'ink';
import { stripVTControlCharacters } from 'node:util';
import { formatError } from '@utils/errorUtils.js';
import { hint, KeyHints, type Hint } from '../keys/KeyHints.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { selectorText } from '../utils/formatters.js';
import { centeredWindow, visibleItemBudget } from '../utils/layout.js';
import { Clickable } from './Clickable.js';
import { InteractiveSurface } from './InteractiveSurface.js';
import { SelectionIndicator } from './SelectionIndicator.js';
import { TextInput } from './TextInput.js';
import { useSelectionKeys } from '../keys/useSelectionKeys.js';

export interface MenuRow {
  id: string;
  label: string;
  detail?: string;
  danger?: boolean;
  open?: () => MenuPage;
  run?: () => Promise<string>;
  report?: () => Promise<string>;
  /** Stops `run` early, for actions that wait on something outside Ally. */
  cancel?: () => void;
  after?: { root: true; select?: string };
  back?: boolean;
}

export interface MenuPage {
  title: string;
  meta?: string;
  description?: string;
  body?: string;
  rows: MenuRow[];
  input?: { initial?: string; secret?: boolean; placeholder: string; next: (value: string) => MenuPage };
}

interface Level {
  page: () => MenuPage;
  selected?: string;
  value?: string;
  cursor?: number;
}

/** Pages are read again on render so a status update preserves selection by ID. */
interface ManagementMenuProps {
  root: () => MenuPage;
  initialRow?: string;
  onClose: () => void;
}

export function ManagementMenu({ root, initialRow, onClose }: ManagementMenuProps) {
  const [stack, setStack] = useState<Level[]>(() => {
    const first = { page: root, selected: initialRow };
    const open = initialRow && root().rows.find(row => row.id === initialRow)?.open;
    return open ? [first, { page: open }] : [first];
  });
  const theme = useTheme();
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const cancelRunning = useRef<MenuRow['cancel']>(undefined);
  const level = stack.at(-1)!;
  const page = (stack.length === 1 ? root : level.page)();
  const { rows, input } = page;
  const index = Math.max(
    0,
    rows.findIndex(row => row.id === level.selected)
  );
  const width = Math.max(10, useContentWidth() - 5);
  const clean = (text: string) => selectorText(stripVTControlCharacters(text), width);
  const detail = (text: string) => selectorText(stripVTControlCharacters(text), width * 2);
  const size = visibleItemBudget(useTerminalRows(), { chromeRows: 13 });
  const visible = centeredWindow(rows, index, size);
  const patch = (changes: Partial<Level>) => {
    setNotice(undefined);
    setStack(prev => [...prev.slice(0, -1), { ...prev.at(-1)!, ...changes }]);
  };
  const back = () => {
    if (running.current) return cancelRunning.current?.();
    if (stack.length === 1) return onClose();
    setNotice(undefined);
    setStack(stack.slice(0, -1));
  };
  const push = (next: Level) => {
    setNotice(undefined);
    setStack(prev => [...prev, next]);
  };
  const fail = (error: unknown) => setNotice({ text: formatError(error), error: true });
  const activate = async (i: number) => {
    const row = rows[i];
    if (!row || running.current) return;
    patch({ selected: row.id });
    if (row.back) return back();
    if (row.open) return push({ page: row.open });
    const action = row.report ?? row.run;
    if (!action) return;
    running.current = true;
    cancelRunning.current = row.cancel;
    setBusy(true);
    setNotice({ text: `${row.label}…` });
    try {
      const text = await action();
      if (row.report) {
        if (row.danger) patch({ selected: rows[0]?.id });
        push({ page: () => ({ title: row.label, body: text || 'No results.', rows: [] }) });
        return;
      }
      if (row.after?.root) setStack([{ page: root, selected: row.after.select }]);
      setNotice({ text });
    } catch (error) {
      fail(error);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  useSelectionKeys({
    count: busy || input ? 0 : rows.length,
    selectedIndex: index,
    pageSize: input || page.body !== undefined ? undefined : size,
    cancel: back,
    navigate: i => patch({ selected: rows[i]?.id }),
    activate,
  });
  const selected = rows[index];
  const hints: Hint[] = [];
  if (!busy && !input && rows.length > 1) hints.push(hint('surface', ['up', 'down']));
  if (!busy && (input || selected?.open || selected?.run || selected?.report || selected?.back))
    hints.push(hint('surface', 'select', input ? 'continue' : selected?.back ? 'back' : selected?.run ? 'apply' : 'open'));
  if (!busy) hints.push(hint('surface', 'back', stack.length > 1 ? 'back' : 'close'));
  else if (cancelRunning.current) hints.push(hint('surface', 'back', 'cancel'));
  return (
    <InteractiveSurface
      key={stack.length}
      scrollable={page.body !== undefined}
      title={clean(page.title)}
      meta={page.meta && clean(page.meta)}
      description={page.description && clean(page.description)}
      footer={hints.length > 0 ? <KeyHints hints={hints}/> : undefined}
    >
      {page.body && <Text>{stripVTControlCharacters(page.body)}</Text>}
      {visible.above > 0 && <Text dimColor> ↑ {visible.above} more</Text>}
      {visible.items.map((row, offset) => (
        <Clickable key={row.id} onPress={busy ? undefined : () => void activate(visible.start + offset)}>
          <SelectionIndicator isSelected={selected === row}>
            <Text {...(row.danger && theme.danger)}>{clean(row.label)}</Text>
          </SelectionIndicator>
        </Clickable>
      ))}
      {visible.below > 0 && <Text dimColor> ↓ {visible.below} more</Text>}
      {selected?.detail && <Text dimColor>{detail(selected.detail)}</Text>}
      {input && (
        <TextInput
          value={level.value ?? input.initial ?? ''}
          cursorPosition={level.cursor ?? input.initial?.length ?? 0}
          mask={input.secret ? GLYPHS.bullet : undefined}
          multiline={!input.secret}
          maxVisibleRows={4}
          placeholder={input.placeholder}
          onValueChange={value => patch({ value })}
          onCursorChange={cursor => patch({ cursor })}
          onSubmit={value => {
            try {
              if (!value.trim()) throw new Error('Enter a value to continue.');
              const next = input.next(value.trim());
              push({ page: () => next });
            } catch (error) {
              fail(error);
            }
          }}
        />
      )}
      {notice && <Text {...(notice.error ? theme.danger : theme.info)}>{detail(notice.text)}</Text>}
    </InteractiveSurface>
  );
}
