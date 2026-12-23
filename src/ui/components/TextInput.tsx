/**
 * TextInput Component - Pure text editing primitives
 *
 * A clean, reusable text input component with advanced editing features:
 * - Buffer state management with cursor tracking
 * - Character insertion/deletion at cursor position
 * - Arrow key navigation (left/right)
 * - Word navigation (Ctrl+Arrow, Alt+Arrow)
 * - Line navigation (Ctrl+A start, Ctrl+E end)
 * - Kill line operations (Ctrl+K forward, Ctrl+U backward)
 * - Word deletion (Ctrl+W, Alt+Backspace)
 * - Multiline support with Shift+Enter, or Ctrl+J where the terminal cannot report Shift+Enter
 * - Visual cursor rendering with inverse colors
 */

import React, { useRef, useLayoutEffect, useMemo } from 'react';
import { Box, Text } from 'ink';
import stringWidth from 'string-width';
import { useInnerWidth } from '../hooks/useInnerWidth.js';
import { truncateAnsiToWidth, wrapAnsiText } from '@utils/terminalText.js';
import { useSurfaceFocus, useSurfaceInputRows } from '../contexts/SurfaceViewportContext.js';
import { useKeys, useKeyScope } from '../keys/KeyRouter.js';
import type { KeyPress } from '../keys/keymap.js';
import { editableText } from '../utils/inputInteraction.js';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function previousGraphemeBoundary(text: string, cursor: number): number {
  let previous = 0;
  for (const segment of graphemes.segment(text)) {
    if (segment.index >= cursor) break;
    previous = segment.index;
  }
  return previous;
}
function nextGraphemeBoundary(text: string, cursor: number): number {
  for (const segment of graphemes.segment(text)) {
    if (segment.index > cursor) return segment.index;
  }
  return text.length;
}

export interface TextInputProps {
  /** Current text value */
  value: string;
  maxVisibleRows?: number;
  /** Available columns when nested inside a narrower interaction surface. */
  availableWidth?: number;
  /** Callback when value changes */
  onValueChange: (value: string) => void;
  /** Current cursor position (0-indexed character position) */
  cursorPosition: number;
  /** Callback when cursor position changes */
  onCursorChange: (position: number) => void;
  /** Callback when user submits (Enter key) */
  onSubmit: (value: string) => void;
  /**
   * Replace pasted text, or a file path the terminal inserted on drop, before
   * it enters the buffer. Return undefined to insert it unchanged, or an empty
   * string to insert nothing.
   */
  transformPaste?: (text: string) => string | undefined;
  /**
   * Length of an indivisible token at the end of the given text, or 0.
   * Backspace and word deletion remove such a token whole.
   */
  trailingTokenLength?: (text: string) => number;
  /** Whether input is currently active/enabled */
  isActive?: boolean;
  /** Enable multiline mode (Shift+Enter for newline, Enter submits) */
  multiline?: boolean;
  /** Placeholder text when empty */
  placeholder?: string;
  /** Whether to render with border (default: false for clean inline) */
  bordered?: boolean;
  /** Border color (hex or color name) - only used when bordered={true} */
  borderColor?: string;
  /** Show the prompt prefix in an inline input. Bordered inputs always show it. */
  showPrompt?: boolean;
  /** Optional prompt prefix (e.g., "> " or "ally> ") */
  promptText?: string;
  /** Prompt prefix color. */
  promptColor?: string;
  /**
   * Mask character for hidden input (e.g., passwords).
   * When set, displays this character for each character in the value,
   * but the actual value is preserved for all callbacks.
   * Example: mask="*" will display "****" for value "test"
   */
  mask?: string;
  /**
   * Optional label displayed above the input.
   * When provided, renders in a vertical layout with the label on its own line.
   * This ensures consistent layout regardless of terminal width.
   */
  label?: string;
  /**
   * Color for the label text.
   * @default 'cyan' (UI_COLORS.PRIMARY)
   */
  labelColor?: string;
}

/** Single source of truth for the multiline submit contract. */
export function enterInsertsNewline(multiline: boolean, shift: boolean): boolean {
  return multiline && shift;
}

/**
 * Pure text input component with advanced editing capabilities
 */
export const TextInput: React.FC<TextInputProps> = ({
  value,
  maxVisibleRows,
  availableWidth,
  onValueChange: notifyValueChange,
  cursorPosition,
  onCursorChange: notifyCursorChange,
  onSubmit,
  transformPaste,
  trailingTokenLength,
  isActive = true,
  multiline = false,
  placeholder = 'Type here...',
  bordered = false,
  borderColor = 'gray',
  showPrompt = false,
  promptText = '> ',
  promptColor = 'gray',
  mask,
  label,
  labelColor = 'cyan',
}) => {
  // Use refs to avoid stale closure issues with rapid input events
  const valueRef = useRef(value);
  const cursorRef = useRef(cursorPosition);
  // Ink can deliver several parsed keys before React commits the controlled
  // props. Every edit and movement must advance the same synchronous snapshot.
  const onValueChange = (next: string) => {
    valueRef.current = next;
    notifyValueChange(next);
  };
  const onCursorChange = (next: number) => {
    cursorRef.current = next;
    notifyCursorChange(next);
  };


  useLayoutEffect(() => {
    valueRef.current = value;
  }, [value]);

  useLayoutEffect(() => {
    cursorRef.current = cursorPosition;
  }, [cursorPosition]);

  // Printable width inside the root padding; the input spans the full content
  // area, so this is the correct character budget for its own wrapping math.
  const terminalWidth = useInnerWidth();

  // Calculate available content width based on container structure
  // Bordered: border (2) + paddingX (2) = 4 chars overhead, plus prompt on first line
  // Inline: marginLeft (1) = 1 char overhead
  const hasPrompt = bordered || showPrompt;
  const promptWidth = hasPrompt ? stringWidth(promptText) : 0;
  const containerOverhead = bordered ? 4 : 1;
  const contentWidth = Math.max(promptWidth + 1, (availableWidth ?? terminalWidth) - containerOverhead);

  /**
   * Calculate cursor line and position within that line
   * Returns line number, position in line, and character offset to line start
   */
  const getCursorLineInfo = (
    text: string,
    cursor: number
  ): { line: number; posInLine: number; charsBeforeLine: number } => {
    // Clamp cursor to valid range
    const clampedCursor = Math.max(0, Math.min(cursor, text.length));
    const lines = text.split('\n');
    let charCount = 0;

    for (let i = 0; i < lines.length; i++) {
      const lineLength = (lines[i] || '').length;
      // Check if cursor is on this line (including end of line position)
      if (charCount + lineLength >= clampedCursor) {
        return {
          line: i,
          posInLine: Math.min(clampedCursor - charCount, lineLength),
          charsBeforeLine: charCount,
        };
      }
      charCount += lineLength + 1; // +1 for newline character
    }

    // Cursor beyond text (defensive - shouldn't happen)
    // Place at end of last line
    const lastLineIndex = Math.max(0, lines.length - 1);
    const lastLineLength = (lines[lastLineIndex] || '').length;
    const charsBeforeLastLine = Math.max(0, text.length - lastLineLength);

    return {
      line: lastLineIndex,
      posInLine: lastLineLength,
      charsBeforeLine: charsBeforeLastLine,
    };
  };

  /**
   * Build visual line mapping for cursor navigation
   * Returns an array of visual lines with their character offsets for navigation
   */
  const buildVisualLineMap = (
    text: string,
    width: number,
    firstLineWidth: number
  ): Array<{ charStart: number; charEnd: number; length: number }> => {
    const logicalLines = text.split('\n');
    const visualLineMap: Array<{ charStart: number; charEnd: number; length: number }> = [];
    let globalCharOffset = 0;

    for (let logicalIndex = 0; logicalIndex < logicalLines.length; logicalIndex++) {
      const logicalLine = logicalLines[logicalIndex] || '';
      const lineWidth = logicalIndex === 0 ? firstLineWidth : width;

      if (logicalLine.length === 0) {
        // Empty logical line - still one visual line
        visualLineMap.push({
          charStart: globalCharOffset,
          charEnd: globalCharOffset,
          length: 0,
        });
      } else {
        // Split into visual lines
        const visualLines = splitLineByWidth(logicalLine, lineWidth);
        let charOffset = 0;

        for (const visualLine of visualLines) {
          const visualLineLength = visualLine.length;
          visualLineMap.push({
            charStart: globalCharOffset + charOffset,
            charEnd: globalCharOffset + charOffset + visualLineLength,
            length: visualLineLength,
          });
          charOffset += visualLineLength;
        }
      }

      // Account for newline character between logical lines (but not after the last line)
      globalCharOffset += logicalLine.length;
      if (logicalIndex < logicalLines.length - 1) {
        globalCharOffset += 1;
      }
    }

    return visualLineMap;
  };

  /**
   * Navigate cursor up/down within visual lines (handles wrapped text)
   * @param direction -1 for up, 1 for down
   * @returns new cursor position, or null if no movement possible
   */
  const navigateVisualLine = (
    text: string,
    cursor: number,
    direction: -1 | 1,
    width: number,
    firstLineWidth: number
  ): number | null => {
    const visualLineMap = buildVisualLineMap(text, width, firstLineWidth);

    if (visualLineMap.length === 0) return null;

    // Find which visual line the cursor is on
    let currentVisualLine = -1;
    let columnInVisualLine = 0;

    for (let i = 0; i < visualLineMap.length; i++) {
      const vl = visualLineMap[i];
      if (!vl) continue;

      // Cursor is on this visual line if it's within bounds
      // For non-last visual lines, cursor at charEnd means it's at start of next visual line
      const isLastVisualLine = i === visualLineMap.length - 1;
      const isOnThisLine = cursor >= vl.charStart &&
        (isLastVisualLine ? cursor <= vl.charEnd : cursor < vl.charEnd);

      // Special case: cursor exactly at charEnd of a visual line that ends a logical line
      // (i.e., next visual line starts a new logical line with a newline between)
      if (!isOnThisLine && cursor === vl.charEnd) {
        const nextVl = visualLineMap[i + 1];
        // If next visual line starts after a gap (newline), cursor belongs to current line end
        if (nextVl && nextVl.charStart > vl.charEnd) {
          currentVisualLine = i;
          columnInVisualLine = vl.length;
          break;
        }
      }

      if (isOnThisLine) {
        currentVisualLine = i;
        columnInVisualLine = cursor - vl.charStart;
        break;
      }
    }

    if (currentVisualLine < 0) {
      // Cursor position not found - defensive fallback
      currentVisualLine = visualLineMap.length - 1;
      const lastVl = visualLineMap[currentVisualLine];
      columnInVisualLine = lastVl ? lastVl.length : 0;
    }

    // Calculate target visual line
    const targetVisualLine = currentVisualLine + direction;

    // Boundary handling
    if (targetVisualLine < 0) {
      // At first visual line, moving up - go to start
      return 0;
    }
    if (targetVisualLine >= visualLineMap.length) {
      // At last visual line, moving down - go to end
      return text.length;
    }

    // Move to target visual line at same column (clamped to line length)
    const targetVl = visualLineMap[targetVisualLine];
    if (!targetVl) return null;

    const targetColumn = Math.min(columnInVisualLine, targetVl.length);
    return targetVl.charStart + targetColumn;
  };

  /**
   * Split a single logical line into visual lines based on available width.
   *
   * Uses the shared wrapping engine in preserve mode: it wraps at word
   * boundaries (with wide-character awareness) but keeps every character, so the
   * concatenation of the returned visual lines equals the input line. That
   * invariant is what keeps cursor offset mapping exact. Tabs are not expanded
   * for the same reason — a literal tab must remain a single addressable cell.
   *
   * @param line - The text line to split
   * @param maxWidth - Maximum visual width per line
   * @returns Array of visual line segments
   */
  const splitLineByWidth = (line: string, maxWidth: number): string[] => {
    if (maxWidth <= 0 || line.length === 0) {
      return [line];
    }
    return wrapAnsiText(line, maxWidth, { preserveWhitespace: true, expandTabs: false });
  };

  /**
   * Delete word backward from cursor (Ctrl+W, Alt+Backspace)
   * Deletes from cursor back to start of previous word
   */
  const deleteWordBackward = () => {
    const cursor = cursorRef.current;
    if (cursor === 0) return;

    const text = valueRef.current;
    const token = trailingTokenLength?.(text.slice(0, cursor).trimEnd()) ?? 0;
    if (token > 0) {
      const start = text.slice(0, cursor).trimEnd().length - token;
      onValueChange(text.slice(0, start) + text.slice(cursor));
      onCursorChange(start);
      return;
    }
    let pos = cursor - 1;

    // Skip trailing whitespace
    while (pos > 0) {
      const char = text[pos];
      if (!char || !/\s/.test(char)) break;
      pos--;
    }

    // Delete word characters
    while (pos > 0) {
      const char = text[pos];
      if (!char || /\s/.test(char)) break;
      pos--;
    }

    // Don't delete the space before the word
    if (pos > 0) pos++;

    const before = text.slice(0, pos);
    const after = text.slice(cursor);
    onValueChange(before + after);
    onCursorChange(pos);
  };

  /**
   * Move cursor left by one word
   * Jumps to start of previous word
   */
  const moveCursorWordLeft = () => {
    const text = valueRef.current;
    let pos = cursorRef.current - 1;

    // Skip trailing whitespace
    while (pos > 0) {
      const char = text[pos];
      if (!char || !/\s/.test(char)) break;
      pos--;
    }

    // Move to start of word
    while (pos > 0) {
      const char = text[pos];
      if (!char || /\s/.test(char)) break;
      pos--;
    }

    // Position at start of word (not on the space before)
    if (pos > 0) pos++;

    onCursorChange(Math.max(0, pos));
  };

  /**
   * Move cursor right by one word
   * Jumps to start of next word
   */
  const moveCursorWordRight = () => {
    const text = valueRef.current;
    let pos = cursorRef.current;

    // Skip current word
    while (pos < text.length) {
      const char = text[pos];
      if (!char || /\s/.test(char)) break;
      pos++;
    }

    // Skip whitespace to next word
    while (pos < text.length) {
      const char = text[pos];
      if (!char || !/\s/.test(char)) break;
      pos++;
    }

    onCursorChange(pos);
  };

  /** Insert text at the cursor. */
  const insertText = (input: string) => {
    const currentValue = valueRef.current;
    const currentCursor = cursorRef.current;
    const normalizedInput = editableText(input);
    if (normalizedInput.length === 0) {
      return;
    }

    // Applied synchronously even for multiline pastes: terminals without
    // bracketed paste deliver large pastes as multiple stdin chunks, so any
    // deferred update can interleave with the next chunk and drop content.
    onValueChange(currentValue.slice(0, currentCursor) + normalizedInput + currentValue.slice(currentCursor));
    onCursorChange(currentCursor + normalizedInput.length);
  };

  /** Insert pasted text, giving the parent the chance to replace it. */
  const insertPaste = (text: string) => {
    const replacement = transformPaste?.(text);
    if (replacement === undefined) {
      insertText(text);
      return;
    }
    if (replacement === '') return;
    const previous = valueRef.current[cursorRef.current - 1];
    insertText((previous && !/\s/.test(previous) ? ' ' : '') + replacement + ' ');
  };

  /** Move by one visual line. False at the edge, where the key may mean something to the parent. */
  const moveVertically = (direction: -1 | 1): boolean => {
    const firstLineWidth = hasPrompt ? contentWidth - promptWidth : contentWidth;
    const next = navigateVisualLine(valueRef.current, cursorRef.current, direction, contentWidth, firstLineWidth);
    if (next === null || next === cursorRef.current) return false;
    onCursorChange(next);
    return true;
  };

  /** Handle a key, or return false to leave it to the component around the field. */
  const handleKey = (_action: unknown, { input, key, pasted }: KeyPress): boolean => {
    const text = valueRef.current;
    const cursor = cursorRef.current;
    const word = key.meta || key.ctrl;

    if (pasted) insertPaste(input);
    else if (key.return) {
      if (enterInsertsNewline(multiline, key.shift)) insertText('\n');
      else onSubmit(text);
    }
    // Legacy terminals send a bare \n, which is inserted as text below.
    else if (multiline && key.ctrl && input === 'j') insertText('\n');
    else if (key.home || (key.ctrl && input === 'a')) onCursorChange(0);
    else if (key.end || (key.ctrl && input === 'e')) onCursorChange(text.length);
    else if (key.ctrl && input === 'k') onValueChange(text.slice(0, cursor));
    else if (key.ctrl && input === 'u') {
      onValueChange(text.slice(cursor));
      onCursorChange(0);
    } else if (key.ctrl && input === 'w') deleteWordBackward();
    else if (key.leftArrow) {
      if (word) moveCursorWordLeft();
      else onCursorChange(previousGraphemeBoundary(text, cursor));
    } else if (key.rightArrow) {
      if (word) moveCursorWordRight();
      else onCursorChange(nextGraphemeBoundary(text, cursor));
    } else if (key.backspace || key.delete) {
      if (word) deleteWordBackward();
      else if (cursor > 0) {
        const token = trailingTokenLength?.(text.slice(0, cursor)) ?? 0;
        const previous = token > 0 ? cursor - token : previousGraphemeBoundary(text, cursor);
        onValueChange(text.slice(0, previous) + text.slice(cursor));
        onCursorChange(previous);
      }
    } else if (multiline && key.upArrow) return moveVertically(-1);
    else if (multiline && key.downArrow) return moveVertically(1);
    else if (input && !key.ctrl && !key.meta && !key.super && !key.tab && !key.escape) {
      // Terminals without bracketed paste deliver a paste or dropped path as
      // one multi-character chunk of ordinary input.
      if (input.length > 1) insertPaste(input);
      else insertText(input);
    } else return false;
    return true;
  };
  useKeys(useKeyScope(), handleKey, isActive);

  // Apply mask for display if specified (e.g., password fields)
  // The actual value is preserved in all callbacks - mask only affects rendering
  // Preserve newlines in masked content so multiline still works correctly
  // Use Array.from() for proper Unicode grapheme handling (emoji, combining chars)
  const displayValue = mask
    ? Array.from(value).map(char => char === '\n' ? '\n' : mask).join('')
    : value;

  const isEmpty = value.trim().length === 0;

  // Calculate cursor position in logical lines
  const cursorInfo = getCursorLineInfo(value, cursorPosition);
  const cursorLogicalLine = cursorInfo.line;
  const cursorPosInLogicalLine = Array.from((displayValue.split('\n')[cursorLogicalLine] ?? '').slice(0, cursorInfo.posInLine)).length;

  // Build visual lines with cursor tracking
  // Each visual line entry tracks: text, whether it has cursor, cursor position within it
  const visualLinesData = useMemo(() => {
    const logicalLines = displayValue.split('\n');
    const result: Array<{
      text: string;
      isFirstLogicalLine: boolean;
      hasCursor: boolean;
      cursorPos: number; // position within this visual line's text
      isPlaceholder: boolean;
    }> = [];

    let globalVisualLineIndex = 0;

    for (let logicalIndex = 0; logicalIndex < logicalLines.length; logicalIndex++) {
      const logicalLine = logicalLines[logicalIndex] || '';
      const isFirstLogicalLine = logicalIndex === 0;
      const isCursorLogicalLine = logicalIndex === cursorLogicalLine;

      // Calculate available width for this line (first line has prompt overhead)
      const lineWidth = isFirstLogicalLine && hasPrompt
        ? contentWidth - promptWidth
        : contentWidth;

      // Handle empty logical lines
      if (logicalLine.length === 0) {
        const isPlaceholder = isEmpty && isFirstLogicalLine;
        const displayText = isPlaceholder ? truncateAnsiToWidth(placeholder, lineWidth, '…') : ' ';

        result.push({
          text: displayText,
          isFirstLogicalLine,
          hasCursor: isCursorLogicalLine && isActive,
          cursorPos: 0, // cursor at start of empty line
          isPlaceholder,
        });
        globalVisualLineIndex++;
        continue;
      }

      // Split logical line into visual lines based on width
      const visualLines = splitLineByWidth(logicalLine, lineWidth);

      // Find which visual line has the cursor (if this is the cursor's logical line)
      let cursorVisualLineOffset = -1;
      let cursorPosInVisualLine = 0;

      if (isCursorLogicalLine) {
        // Walk through characters to find cursor position in visual lines
        let charIndex = 0;
        let visualLineOffset = 0;

        for (let vl = 0; vl < visualLines.length; vl++) {
          const visualLineText = visualLines[vl] || '';
          const visualLineChars = Array.from(visualLineText);

          for (let c = 0; c < visualLineChars.length; c++) {
            if (charIndex === cursorPosInLogicalLine) {
              cursorVisualLineOffset = visualLineOffset;
              cursorPosInVisualLine = c;
              break;
            }
            charIndex++;
          }

          if (cursorVisualLineOffset >= 0) break;

          // Cursor at the end of the final visual line. For non-final visual
          // lines this boundary belongs to the start of the next visual line -
          // rendering it at the end would add a cell past a full-width row and
          // overflow the box.
          if (charIndex === cursorPosInLogicalLine && vl === visualLines.length - 1) {
            cursorVisualLineOffset = visualLineOffset;
            cursorPosInVisualLine = visualLineChars.length;
            break;
          }

          visualLineOffset++;
        }

        // If cursor wasn't found, it's at the very end
        if (cursorVisualLineOffset < 0) {
          cursorVisualLineOffset = visualLines.length - 1;
          const lastLine = visualLines[cursorVisualLineOffset] || '';
          cursorPosInVisualLine = Array.from(lastLine).length;
        }
      }

      // Add visual lines to result
      for (let vl = 0; vl < visualLines.length; vl++) {
        const visualLineText = visualLines[vl] || '';
        const hasCursor = isCursorLogicalLine && vl === cursorVisualLineOffset && isActive;

        result.push({
          text: visualLineText,
          isFirstLogicalLine: isFirstLogicalLine && vl === 0,
          hasCursor,
          cursorPos: hasCursor ? cursorPosInVisualLine : 0,
          isPlaceholder: false,
        });
        globalVisualLineIndex++;
      }
    }

    return result;
  }, [displayValue, cursorLogicalLine, cursorPosInLogicalLine, contentWidth, promptWidth, hasPrompt, isEmpty, placeholder, isActive]);

  const surfaceRows = useSurfaceInputRows();
  const visibleRows = Math.max(1, Math.min(maxVisibleRows ?? visualLinesData.length, surfaceRows ?? visualLinesData.length));
  const cursorRow = Math.max(0, visualLinesData.findIndex(line => line.hasCursor));
  const firstVisibleRow = Math.max(0, Math.min(visualLinesData.length - visibleRows, cursorRow - visibleRows + 1));
  const visibleLines = visualLinesData.slice(firstVisibleRow, firstVisibleRow + visibleRows);
  const focusRef = useSurfaceFocus(isActive, (label ? 1 : 0) + cursorRow - firstVisibleRow);

  // Render the text content with proper visual line handling
  const renderContent = () => (
    <>
      {visibleLines.map((visualLine, index) => {
        const { text, isFirstLogicalLine, hasCursor, cursorPos, isPlaceholder } = visualLine;
        const prompt = hasPrompt && isFirstLogicalLine ? promptText : '';
        const textColor = isPlaceholder ? 'gray' : 'white';

        return (
          <Box key={`vline-${index}`}>
            {/* Prompt prefix - only show on the first visual line */}
            {hasPrompt && isFirstLogicalLine && (
              <Text color={promptColor}>
                {prompt}
              </Text>
            )}

            {/* Non-cursor line - simple rendering */}
            {!hasCursor && (
              <Text color={textColor} dimColor={isPlaceholder}>
                {text}
              </Text>
            )}

            {/* Cursor line - render with cursor highlight */}
            {hasCursor && (
              <>
                {(() => {
                  // Use Array.from for proper Unicode handling
                  const chars = Array.from(text);
                  const before = chars.slice(0, cursorPos).join('');
                  const at = chars[cursorPos] || ' ';
                  const after = chars.slice(cursorPos + 1).join('');

                  return (
                    <>
                      {/* Text before cursor */}
                      {before && (
                        <Text color={textColor} dimColor={isPlaceholder}>
                          {before}
                        </Text>
                      )}

                      {/* Cursor (inverse color) */}
                      <Text color="black" backgroundColor="white">
                        {at}
                      </Text>

                      {/* Text after cursor */}
                      {after && (
                        <Text color={textColor} dimColor={isPlaceholder}>
                          {after}
                        </Text>
                      )}
                    </>
                  );
                })()}
              </>
            )}
          </Box>
        );
      })}
    </>
  );

  // Render the input field (bordered or inline)
  const renderInput = () => (
    bordered ? (
      <Box flexDirection="column" borderStyle="round" borderColor={borderColor} paddingX={1} width="100%">
        {renderContent()}
      </Box>
    ) : (
      <Box flexDirection="column" width="100%" marginLeft={showPrompt ? 0 : 1}>
        {renderContent()}
      </Box>
    )
  );

  return (
    <Box ref={focusRef} flexDirection="column" width="100%">
      {label && <Text color={labelColor}>{label}</Text>}
      {renderInput()}
    </Box>
  );
};
