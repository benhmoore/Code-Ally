/** An editable text: draws the state of an editor and turns keys into changes of it. */
import React, { useMemo, useRef } from 'react';
import { Box, Text } from 'ink';
import { truncateAnsiToWidth, visibleLength } from '@utils/terminalText.js';
import { useSurfaceColumns, useSurfaceFocus, useSurfaceInputRows } from '../contexts/SurfaceViewportContext.js';
import { useInnerWidth } from '../hooks/useInnerWidth.js';
import { useKeys, useKeyScope } from '../keys/KeyRouter.js';
import { resolveEditing, type EditingAction, type KeyPress } from '../keys/keymap.js';
import type { Style } from '@utils/terminalStyle.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { slideWindow } from '../utils/layout.js';
import {
  edit, editableText, layoutRows, nextBoundary, rowOf, verticalTarget, type EditAction, type EditorState, type Motion, type Span,
} from './editor.js';
import { joined } from '@utils/format.js';

const MOTIONS: Partial<Record<EditingAction, { type: 'move' | 'delete' | 'cut'; to: Motion }>> = {
  left: { type: 'move', to: 'left' },
  right: { type: 'move', to: 'right' },
  lineStart: { type: 'move', to: 'lineStart' },
  lineEnd: { type: 'move', to: 'lineEnd' },
  wordLeft: { type: 'move', to: 'wordLeft' },
  wordRight: { type: 'move', to: 'wordRight' },
  erase: { type: 'delete', to: 'left' },
  delete: { type: 'delete', to: 'right' },
  cutWord: { type: 'cut', to: 'wordLeft' },
  cutNextWord: { type: 'cut', to: 'wordRight' },
  cutToStart: { type: 'cut', to: 'lineStart' },
  cutToEnd: { type: 'cut', to: 'lineEnd' },
};

export interface TextInputProps {
  value: EditorState;
  onChange: (next: EditorState) => void;
  onSubmit: () => void;
  /**
   * Replace pasted text, or a file path the terminal inserted on drop, before
   * it enters the text. Return undefined to insert it unchanged, or an empty
   * string to insert nothing.
   */
  transformPaste?: (text: string) => string | undefined;
  /** Parts of the text that are deleted as a whole. */
  atoms?: (text: string) => readonly Span[];
  /** Whether it takes keys. */
  isActive?: boolean;
  /** Whether the cursor is shown, which can be elsewhere while keys still end up here. */
  showCursor?: boolean;
  /** Enter submits; Shift+Enter, Ctrl+J or a backslash before Enter add a line. */
  multiline?: boolean;
  placeholder?: string;
  bordered?: boolean;
  /** How the border and prompt read when the input means more than plain text. */
  tone?: Style;
  /** Show the prompt before an inline input. Bordered inputs always have it. */
  showPrompt?: boolean;
  promptText?: string;
  /** Stands for every character of a secret. */
  mask?: string;
  maxVisibleRows?: number;
  /** Available columns when nested inside a narrower interaction surface. */
  availableWidth?: number;
}

export function TextInput({
  value, onChange, onSubmit, transformPaste, atoms, isActive = true, showCursor = isActive, multiline = false,
  placeholder = '', bordered = false, tone, showPrompt = false, promptText = '> ', mask, maxVisibleRows, availableWidth,
}: TextInputProps) {
  const theme = useTheme();
  const { text, cursor } = value;

  // The input spans the surface it is in, or else everything inside the root
  // padding, so this is the character budget for its own wrapping math.
  const innerWidth = useInnerWidth();
  const surfaceWidth = useSurfaceColumns();
  const promptWidth = bordered || showPrompt ? visibleLength(promptText) : 0;
  // The border and its padding, or the margin of an inline input.
  const overhead = bordered ? 4 : 1;
  const width = Math.max(promptWidth + 1, (availableWidth ?? surfaceWidth ?? innerWidth) - overhead);

  // One mask for each index, so that a place in the text is a place on screen.
  const shown = mask ? text.replace(/[^\n]/g, mask) : text;
  const rows = useMemo(() => layoutRows({ text: shown, cursor }, width, width - promptWidth), [shown, cursor, width, promptWidth]);
  const cursorRow = rowOf(rows, cursor);

  const apply = (action: EditAction): boolean => {
    onChange(edit(value, action));
    return true;
  };
  const insert = (type: 'type' | 'insert', input: string): boolean => {
    const clean = editableText(input);
    // A pasted line often brings its line break along, which one line has no place for.
    const added = multiline ? clean : clean.replace(/^\n+|\n+$/g, '').replace(/\n+/g, ' ');
    return !added || apply({ type, text: added });
  };
  const paste = (input: string): boolean => {
    const replacement = transformPaste?.(input);
    if (replacement === undefined) return insert('insert', input);
    const before = text[cursor - 1];
    return !replacement || insert('insert', `${before && !/\s/.test(before) ? ' ' : ''}${replacement} `);
  };

  /** Handle a key, or return false to leave it to the component around the field. */
  const handleKey = (_action: unknown, press: KeyPress): boolean => {
    const { input, key, pasted } = press;
    if (pasted) return paste(input);
    const action = resolveEditing(press);
    if (action === 'newline' && multiline) return insert('insert', '\n');
    if (key.return) {
      if (multiline && text[cursor - 1] === '\\') {
        onChange(edit(edit(value, { type: 'delete', to: 'left' }), { type: 'insert', text: '\n' }));
      } else onSubmit();
      return true;
    }
    if (action === 'undo' || action === 'redo' || action === 'yank') return apply({ type: action });
    const motion = action && MOTIONS[action];
    if (motion) return apply({ ...motion, atoms: atoms?.(text) });
    // At the first and last row the key may mean something to the parent.
    if (multiline && (key.upArrow || key.downArrow)) {
      const next = verticalTarget(text, rows, cursor, key.upArrow ? -1 : 1);
      return next !== undefined && apply({ type: 'moveTo', cursor: next });
    }
    if (!input || key.ctrl || key.meta || key.super || key.tab || key.escape) return false;
    // Terminals without bracketed paste deliver a paste or dropped path as
    // one chunk of several characters of ordinary input.
    return Array.from(input).length > 1 ? paste(input) : insert('type', input);
  };
  useKeys(useKeyScope(), handleKey, isActive);

  const surfaceRows = useSurfaceInputRows() ?? Infinity;
  const size = Math.max(1, Math.min(maxVisibleRows ?? rows.length, surfaceRows, rows.length));
  const scroll = useRef(0);
  scroll.current = slideWindow({ start: scroll.current, size, count: rows.length, selected: cursorRow });
  const first = scroll.current;
  const below = rows.length - first - size;
  // Text out of sight is counted, where that does not cost the last row of text.
  const hidden = size > 1 && size < surfaceRows
    ? joined(first > 0 && `↑ ${first} more`, below > 0 && `↓ ${below} more`) : '';
  const focusRef = useSurfaceFocus(isActive, cursorRow - first);

  const content = rows.slice(first, first + size).map(({ start, end }, index) => {
    const row = first + index;
    const isPlaceholder = !text;
    const line = isPlaceholder ? truncateAnsiToWidth(placeholder, width - promptWidth) : shown.slice(start, end);
    const style = isPlaceholder ? theme.muted : undefined;
    const at = cursor - start;
    const after = row === cursorRow && showCursor ? nextBoundary(line, at) : -1;
    return (
      <Box key={row}>
        {promptWidth > 0 && row === 0 && <Text {...(tone ?? (showCursor ? theme.accent : theme.muted))}>{promptText}</Text>}
        {/* An empty text takes no row, and what is below would move once the cursor is here. */}
        {after < 0 ? <Text {...style}>{line || ' '}</Text> : (
          <Text>
            {line.slice(0, at)}
            <Text {...theme.cursor}>{line.slice(at, after) || ' '}</Text>
            <Text {...style}>{line.slice(after)}</Text>
          </Text>
        )}
      </Box>
    );
  });

  return (
    <Box ref={focusRef} flexDirection="column" width="100%">
      <Box
        flexDirection="column"
        width="100%"
        {...(bordered
          ? { borderStyle: 'round' as const, borderColor: tone?.color, borderDimColor: !tone, paddingX: 1 }
          : { marginLeft: showPrompt ? 0 : 1 })}
      >
        {content}
        {hidden && <Text {...theme.muted} wrap="truncate-end">{hidden}</Text>}
      </Box>
    </Box>
  );
}
