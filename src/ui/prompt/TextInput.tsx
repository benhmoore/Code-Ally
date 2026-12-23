/** An editable text: draws the state of an editor and turns keys into changes of it. */
import React, { useMemo } from 'react';
import { Box, Text } from 'ink';
import { truncateAnsiToWidth, visibleLength } from '@utils/terminalText.js';
import { useSurfaceColumns, useSurfaceFocus, useSurfaceInputRows } from '../contexts/SurfaceViewportContext.js';
import { useListWindow, WindowedList } from '../components/ListWindow.js';
import { useInnerWidth } from '../hooks/useInnerWidth.js';
import { useKeys, useKeyScope } from '../keys/KeyRouter.js';
import { resolveEditing, type EditingAction, type KeyPress } from '../keys/keymap.js';
import type { Style } from '@utils/terminalStyle.js';
import { useTheme } from '../theme/ThemeProvider.js';
import {
  edit, editableText, layoutRows, nextBoundary, rowOf, verticalTarget, type EditAction, type EditorState, type Motion, type Span,
} from './editor.js';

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
  /** Rows for the text and the lines that count what is out of view. */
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
  // The prompt has a column of its own, so that every row of the text starts in the same place.
  const width = Math.max(1, (availableWidth ?? surfaceWidth ?? innerWidth) - overhead - promptWidth);

  // One mask for each index, so that a place in the text is a place on screen.
  const shown = mask ? text.replace(/[^\n]/g, mask) : text;
  const rows = useMemo(() => layoutRows({ text: shown, cursor }, width), [shown, cursor, width]);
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
  const view = useListWindow({ count: rows.length, room: Math.max(1, Math.min(maxVisibleRows ?? Infinity, surfaceRows)), selected: cursorRow });
  const counter = view.above > 0 ? 1 : 0;
  const focusRef = useSurfaceFocus(isActive, counter + cursorRow - view.start);

  const content = rows.slice(view.start, view.end).map(({ start, end }, index) => {
    const row = view.start + index;
    const isPlaceholder = !text;
    const line = isPlaceholder ? truncateAnsiToWidth(placeholder, width) : shown.slice(start, end);
    const style = isPlaceholder ? theme.muted : undefined;
    const at = cursor - start;
    const after = row === cursorRow && showCursor ? nextBoundary(line, at) : -1;
    return (
      <Box key={row}>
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
        width="100%"
        {...(bordered
          ? { borderStyle: 'round' as const, borderColor: tone?.color, borderDimColor: !tone, paddingX: 1 }
          : { marginLeft: showPrompt ? 0 : 1 })}
      >
        {promptWidth > 0 && (
          <Box width={promptWidth} flexShrink={0} marginTop={counter}>
            <Text {...(tone ?? (showCursor ? theme.accent : theme.muted))}>{promptText}</Text>
          </Box>
        )}
        <Box flexDirection="column" flexGrow={1}><WindowedList window={view}>{content}</WindowedList></Box>
      </Box>
    </Box>
  );
}
