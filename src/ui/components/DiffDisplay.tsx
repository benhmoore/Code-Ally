/**
 * DiffDisplay Component
 *
 * Displays file diffs with color-coded changes before applying edits.
 * Shows additions, removals, and context lines with line numbers.
 */

import React, { useMemo } from 'react';
import { Box, Text } from 'ink';
import { createTwoFilesPatch } from 'diff';
import { FORMATTING } from '@config/constants.js';
import type { Config, DiffLayout } from '@shared/index.js';
import { SyntaxHighlighter } from '@services/SyntaxHighlighter.js';
import type { FileDiff } from '@utils/diffUtils.js';
import { displayPath } from '@utils/pathUtils.js';
import { plural, SEPARATOR } from '@utils/format.js';
import type { Theme } from '../theme/theme.js';
import type { Style } from '@utils/terminalStyle.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { showControls, stripAnsi, truncateAnsiToWidth, wrapAnsiText, truncateMiddle } from '@utils/terminalText.js';
import { useCopyMarks } from '../contexts/CopyMarksContext.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { fileHyperlink } from '../utils/fileLinks.js';

export interface DiffLine {
  type: 'add' | 'remove' | 'context' | 'header' | 'meta' | 'file';
  content: string;
  highlightedContent?: string;
  lineNumber?: number;
  newLineNumber?: number;
}

export interface DiffDisplayProps {
  patch?: string;
  tooLarge?: boolean;
  /** Original file content */
  oldContent: string;
  /** New file content */
  newContent: string;
  /** File path for display */
  filePath?: string;
  /** The file is named right above, so that the heading only says how much changes. */
  named?: boolean;
  /** Files the patch covers, when more than one. Each then gets its own heading. */
  fileCount?: number;
  /** Maximum lines to display per hunk/edit (0 = no limit) */
  maxLinesPerHunk?: number;
  /** A brief preview inside a group of tool calls. */
  firstHunkOnly?: boolean;
  /** Continue long lines below themselves instead of cutting them. */
  wrapLines?: boolean;
  /** Number of edits being applied */
  editsCount?: number;
  /** Number of unchanged context lines around edits */
  contextLines?: number;
  /** Enable syntax highlighting for code lines */
  syntaxHighlight?: boolean;
  /** Diff display theme from config: auto, dark, light, minimal, or a cli-highlight theme */
  diffTheme?: string;
  /** Optional direct syntax highlighting theme override */
  syntaxTheme?: string;
  /** Maximum combined old/new content size to syntax-highlight */
  maxHighlightBytes?: number;
  /** Available columns inside the parent, after indentation and padding */
  width?: number;
  /** Added lines: `auto` follows the theme; else a color, or "on <color>" for the background. */
  addedColor?: string;
  /** Removed lines, as above. */
  removedColor?: string;
  /** Hunk headers, as above. */
  modifiedColor?: string;
  /** Render the file path as a clickable OSC 8 hyperlink. */
  hyperlinks?: boolean;
  /** Unified or side-by-side; auto picks side-by-side when the width allows. */
  layout?: DiffLayout;
}

/** A side-by-side row: old on the left, new on the right; `full` spans both. */
export interface DiffRow {
  left?: DiffLine;
  right?: DiffLine;
  full?: DiffLine;
}

export interface DiffHunk {
  /** Set on the first hunk of each file in a patch over several files. */
  file?: DiffLine;
  header?: DiffLine;
  lines: DiffLine[];
}

interface DiffLineStyle {
  /** The sign in front of the line. */
  sign?: Style;
  /** Line text, when highlighting has not colored it. */
  content?: Style;
  fill?: Style;
}

interface DiffStyles {
  add: DiffLineStyle;
  remove: DiffLineStyle;
  context: DiffLineStyle;
  header: DiffLineStyle;
  meta: DiffLineStyle;
  file: DiffLineStyle;
}

// Line number column width: "     1 │ " = LINE_NUMBER_WIDTH + 3 (space, pipe, space)
const LINE_NUMBER_COLUMN_WIDTH = FORMATTING.LINE_NUMBER_WIDTH + 3;
// Prefix width: "+ " or "- " or "  " = 2 chars
const PREFIX_WIDTH = 2;
const DEFAULT_CONTEXT_LINES = 3;
const DEFAULT_MAX_HIGHLIGHT_BYTES = 200_000;
const FOLLOW_THEME = 'auto';
const RENDER_SAFETY_COLUMNS = 1;
/** Narrowest render width at which `auto` lays a diff out side by side. */
const SIDE_BY_SIDE_MIN_WIDTH = 120;
/** Between the old and new columns. */
const COLUMN_SEPARATOR = ' │ ';

/**
 * The layout to draw. `auto` goes side by side only when the width allows
 * and there are lines on both sides to face each other: a new or deleted
 * file has one column of content and reads best unified.
 */
export function resolveDiffLayout(
  layout: DiffLayout | undefined,
  renderWidth: number,
  changes: { additions: number; deletions: number }
): 'unified' | 'side-by-side' {
  // Each side needs a gutter and enough space to read a short identifier.
  if (renderWidth < 2 * (LINE_NUMBER_COLUMN_WIDTH + PREFIX_WIDTH + 12) + COLUMN_SEPARATOR.length) return 'unified';
  if (layout === 'unified' || layout === 'side-by-side') {
    return layout;
  }
  const twoSided = changes.additions > 0 && changes.deletions > 0;
  return twoSided && renderWidth >= SIDE_BY_SIDE_MIN_WIDTH ? 'side-by-side' : 'unified';
}

/**
 * Pair a hunk's lines into side-by-side rows. Context lines sit on both
 * sides; a run of removals followed by a run of additions is zipped so each
 * changed line faces its replacement, with the longer run's tail alone.
 */
export function pairDiffRows(lines: readonly DiffLine[]): DiffRow[] {
  const rows: DiffRow[] = [];
  let removed: DiffLine[] = [];
  let added: DiffLine[] = [];

  const flush = () => {
    for (let index = 0; index < Math.max(removed.length, added.length); index++) {
      rows.push({ left: removed[index], right: added[index] });
    }
    removed = [];
    added = [];
  };

  for (const line of lines) {
    if (line.type === 'remove') {
      removed.push(line);
    } else if (line.type === 'add') {
      added.push(line);
    } else {
      flush();
      rows.push(line.type === 'context' ? { left: line, right: line } : { full: line });
    }
  }
  flush();
  return rows;
}

/**
 * DiffDisplay Component
 *
 * Generates and displays a unified diff between old and new file content.
 */
export const DiffDisplay: React.FC<DiffDisplayProps> = ({
  oldContent: before,
  newContent: after,
  patch,
  tooLarge,
  filePath = 'file',
  named = false,
  fileCount = 1,
  maxLinesPerHunk = 10,
  firstHunkOnly = false,
  wrapLines = false,
  editsCount,
  contextLines = DEFAULT_CONTEXT_LINES,
  syntaxHighlight = true,
  diffTheme = 'auto',
  syntaxTheme,
  maxHighlightBytes = DEFAULT_MAX_HIGHLIGHT_BYTES,
  width,
  addedColor = FOLLOW_THEME,
  removedColor = FOLLOW_THEME,
  modifiedColor = FOLLOW_THEME,
  hyperlinks = false,
  layout,
}) => {
  const theme = useTheme();
  const contentWidth = useContentWidth();
  const renderWidth = Math.max(1, (width ?? contentWidth) - RENDER_SAFETY_COLUMNS);
  const resolvedSyntaxTheme = syntaxTheme ?? resolveDiffSyntaxTheme(diffTheme);
  const syntaxHighlightEnabled = syntaxHighlight && diffTheme !== 'minimal';

  const diffLines = useMemo(() => {
    if (tooLarge) return [];
    if (patch) return parseDiffLines(showControls(patch.replace(/\r\n/g, '\n')));
    const [oldContent, newContent] = readable(before, after);
    const generatedLines = generateDiffLines(oldContent, newContent, filePath, contextLines);

    return applySyntaxHighlightingToDiffLines(generatedLines, oldContent, newContent, filePath, {
      enabled: syntaxHighlightEnabled,
      theme: resolvedSyntaxTheme,
      maxBytes: maxHighlightBytes,
    });
  }, [patch, tooLarge, before, after, filePath, contextLines, syntaxHighlightEnabled, resolvedSyntaxTheme, maxHighlightBytes]);

  // Group lines into hunks
  const hunks = useMemo(() => groupIntoHunks(diffLines), [diffLines]);
  const shownHunks = firstHunkOnly ? hunks.slice(0, 1) : hunks;
  const styles = useMemo(
    () => createDiffStyles(theme, addedColor, removedColor, modifiedColor),
    [theme, addedColor, removedColor, modifiedColor]
  );

  // Count total additions and deletions across all hunks
  const additions = diffLines.filter(l => l.type === 'add').length;
  const deletions = diffLines.filter(l => l.type === 'remove').length;
  const resolvedLayout = resolveDiffLayout(layout, renderWidth, { additions, deletions });

  // Build summary text
  const parts: string[] = [];
  if (editsCount && editsCount > 1) {
    parts.push(plural(editsCount, 'edit'));
  }
  if (additions > 0) parts.push(plural(additions, 'addition'));
  if (deletions > 0) parts.push(plural(deletions, 'deletion'));
  if (!tooLarge && !additions && !deletions) return null;
  const summary = tooLarge ? 'Diff too large to preview' : parts.join(SEPARATOR);
  const shownPath = truncateMiddle(showControls(displayPath(filePath)), Math.max(12, renderWidth - summary.length - 3));
  const target = fileCount > 1 ? plural(fileCount, 'file') : hyperlinks ? fileHyperlink(shownPath, filePath) : shownPath;
  return (
    <Box flexDirection="column">
      <Text {...theme.muted} wrap="truncate-end">
        {summary}{!named && <>{SEPARATOR}{target}</>}
      </Text>

      {/* Render each hunk separately */}
      <Box flexDirection="column">
        {shownHunks.map((hunk, hunkIdx) => (
          <DiffHunkDisplay
            key={hunkIdx}
            hunk={hunk}
            maxLines={maxLinesPerHunk}
            isLast={hunkIdx === shownHunks.length - 1}
            showHeader={hunks.length > 1}
            contentWidth={renderWidth}
            styles={styles}
            layout={resolvedLayout}
            wrap={wrapLines}
          />
        ))}
        {shownHunks.length < hunks.length && <Text {...theme.muted}>
          … {plural(hunks.length - shownHunks.length, 'more region')}
        </Text>}
      </Box>
    </Box>
  );
};

/** Both sides as they can be shown. Where every line ends the Windows way, that is no change and is left out. */
function readable(before: string, after: string): [string, string] {
  const windows = ![before, after].some(text => /(^|[^\r])\n/.test(text));
  const shown = (text: string) => showControls(windows ? text.replace(/\r\n/g, '\n') : text);
  return [shown(before), shown(after)];
}

/** The user's settings for diffs, wherever one is shown. */
export const diffSettings = (config: Partial<Config> | undefined) => ({
  contextLines: config?.diff_display_context_lines,
  diffTheme: config?.diff_display_theme,
  maxHighlightBytes: config?.diff_display_max_file_size,
  addedColor: config?.diff_display_color_added,
  removedColor: config?.diff_display_color_removed,
  modifiedColor: config?.diff_display_color_modified,
  layout: config?.diff_display_layout,
}) satisfies Partial<DiffDisplayProps>;

/** What happens to each of several files, in full. */
export function DiffList({ files, ...settings }: { files: readonly FileDiff[] } & Partial<DiffDisplayProps>) {
  const theme = useTheme();
  return (
    <Box flexDirection="column" rowGap={1}>
      {files.map(({ path, before, after }) => before === after
        ? <Text key={path} {...theme.muted} wrap="truncate-end">No changes{SEPARATOR}{showControls(displayPath(path))}</Text>
        : <DiffDisplay key={path} {...settings} oldContent={before} newContent={after} filePath={path} maxLinesPerHunk={0} wrapLines/>)}
    </Box>
  );
}

/**
 * Display a single hunk with optional truncation
 */
const DiffHunkDisplay: React.FC<{
  hunk: DiffHunk;
  maxLines: number;
  isLast: boolean;
  showHeader: boolean;
  contentWidth: number;
  styles: DiffStyles;
  layout: 'unified' | 'side-by-side';
  wrap: boolean;
}> = ({ hunk, maxLines, isLast, showHeader, contentWidth, styles, layout, wrap }) => {
  const displayLines = maxLines > 0 ? hunk.lines.slice(0, maxLines) : hunk.lines;
  const truncated = maxLines > 0 && hunk.lines.length > maxLines;
  const hiddenCount = truncated ? hunk.lines.length - maxLines : 0;
  const columnWidth = Math.floor((contentWidth - COLUMN_SEPARATOR.length) / 2);
  const marks = useCopyMarks();
  const theme = useTheme();

  return (
    <Box flexDirection="column">
      {hunk.file && <Text bold wrap="truncate-start">{hunk.file.content}</Text>}
      {showHeader && hunk.header && <DiffLineComponent line={hunk.header} contentWidth={contentWidth} styles={styles} wrap={wrap} />}
      {layout === 'unified'
        ? displayLines.map((line, idx) => (
            <DiffLineComponent key={idx} line={line} contentWidth={contentWidth} styles={styles} wrap={wrap} />
          ))
        : pairDiffRows(displayLines).map((row, idx) =>
            row.full ? (
              <DiffLineComponent key={idx} line={row.full} contentWidth={contentWidth} styles={styles} wrap={wrap} />
            ) : (
              <Box key={idx}>
                <DiffCell line={row.left} side="left" width={columnWidth} styles={styles} wrap={wrap} />
                <Text {...theme.muted}>
                  {Array(Math.max(...[row.left, row.right].map(line => line ? fitLine(line, columnWidth, wrap).rows.length : 1)))
                    .fill(marks.decoration(COLUMN_SEPARATOR)).join('\n')}
                </Text>
                <DiffCell line={row.right} side="right" width={columnWidth} styles={styles} wrap={wrap} />
              </Box>
            )
          )}
      {truncated && (
        <Box>
          <Text {...theme.muted}>
            {marks.decoration(`${' '.repeat(FORMATTING.LINE_NUMBER_WIDTH)} │ `)}… {plural(hiddenCount, 'more line')} in this region
          </Text>
        </Box>
      )}
      {!isLast && hunk.lines.length > 0 && (
        <Box>
          <Text {...theme.muted}> </Text>
        </Box>
      )}
    </Box>
  );
};

/**
 * Render a single diff line with appropriate styling and truncation for long lines
 */
const DiffLineComponent: React.FC<{
  line: DiffLine;
  contentWidth: number;
  styles: DiffStyles;
  wrap: boolean;
}> = ({ line, contentWidth, styles, wrap }) => <DiffCell line={line} side="full" width={contentWidth} styles={styles} wrap={wrap} />;

/** The rows that a line takes in a cell of `width`, and the room that its text has there. */
function fitLine(line: DiffLine, width: number, wrap: boolean): { text: string; room: number; rows: string[] } {
  const room = Math.max(2, line.type === 'header' ? width : width - LINE_NUMBER_COLUMN_WIDTH - PREFIX_WIDTH);
  const text = line.highlightedContent ?? line.content;
  return { text, room, rows: wrap ? wrapAnsiText(text, room, { preserveWhitespace: true }) : [truncateAnsiToWidth(text, room)] };
}

/**
 * One diff line in a cell: the whole row (unified), or the old or new column
 * (side by side). An empty cell keeps its width so the columns stay aligned.
 */
const DiffCell: React.FC<{
  line?: DiffLine;
  side: 'full' | 'left' | 'right';
  width: number;
  styles: DiffStyles;
  /** Continue a long line below itself instead of cutting it. */
  wrap: boolean;
}> = ({ line, side, width, styles, wrap }) => {
  const marks = useCopyMarks();
  const theme = useTheme();
  if (!line) {
    return <Box width={width} />;
  }
  const isDimmed = line.type === 'header' || line.type === 'meta';
  const style = styles[line.type];

  const prefix = (() => {
    switch (line.type) {
      case 'add':
        return '+ ';
      case 'remove':
        return '- ';
      case 'header':
        return '';
      default:
        return '  '; // context and meta get same indent
    }
  })();

  // Line number column: show for content lines, blank placeholder for headers/meta
  const hasLineNumber = line.type !== 'header';
  const lineNum = side === 'right' ? line.newLineNumber
    : side === 'left' ? line.lineNumber
    : line.type === 'add' ? line.newLineNumber : line.lineNumber;
  const lineNumDisplay = hasLineNumber
    ? lineNum
      ? lineNum.toString().padStart(FORMATTING.LINE_NUMBER_WIDTH, ' ')
      : ' '.repeat(FORMATTING.LINE_NUMBER_WIDTH)
    : '';

  const { text, room, rows } = fitLine(line, width, wrap);
  const hasSyntaxAnsi = text !== stripAnsi(text);
  const content = hasSyntaxAnsi ? undefined : style.content;

  return (
    <Box width={side === 'full' ? undefined : width}>
      {hasLineNumber && (
        <Text {...theme.muted} {...(style.sign?.color ? { color: style.sign.color } : undefined)}>
          {rows.map((_, row) => marks.decoration(`${row ? ' '.repeat(lineNumDisplay.length) : lineNumDisplay} │ `)).join('\n')}
        </Text>
      )}
      {prefix && (
        <Text {...style.sign} {...style.fill}>
          {rows.map((_, row) => row ? marks.decoration('  ') : prefix).join('\n')}
        </Text>
      )}
      <Box width={room}>
        <Text {...content} {...style.fill} {...(isDimmed && theme.muted)} wrap="truncate">
          {(wrap ? marks.rows(rows, text) : rows).join('\n')}
        </Text>
      </Box>
    </Box>
  );
};

const counted = new WeakMap<object, { added: number; removed: number }>();

/** Changed lines of an edit whose diff is not drawn. Undefined when it was too large to keep. */
export function countDiffLines(preview: Pick<DiffDisplayProps, 'oldContent' | 'newContent' | 'patch' | 'tooLarge'>): { added: number; removed: number } | undefined {
  if (preview.tooLarge) return undefined;
  const known = counted.get(preview);
  if (known) return known;
  const lines = preview.patch ? parseDiffLines(preview.patch)
    : generateDiffLines(preview.oldContent, preview.newContent, 'file', 0);
  const counts = {
    added: lines.filter(line => line.type === 'add').length,
    removed: lines.filter(line => line.type === 'remove').length,
  };
  counted.set(preview, counts);
  return counts;
}

export function generateDiffLines(
  oldContent: string,
  newContent: string,
  filePath: string,
  contextLines: number = DEFAULT_CONTEXT_LINES
): DiffLine[] {
  const patch = createTwoFilesPatch(filePath, filePath, oldContent, newContent, '', '', {
    context: Math.max(0, contextLines),
  });

  return parseDiffLines(patch);
}

function parseDiffLines(patch: string): DiffLine[] {
  const lines = patch.split('\n');
  const diffLines: DiffLine[] = [];
  let oldLineNum = 0;
  let newLineNum = 0;
  let oldLeft = 0;
  let newLeft = 0;
  let files = 0;

  for (const [index, line] of lines.entries()) {
    // Inside a hunk, +++ and --- can be real source lines. The hunk's own
    // line counts say where it ends and another file can begin.
    const betweenHunks = oldLeft <= 0 && newLeft <= 0;
    const next = lines[index + 1];
    if (betweenHunks && line.startsWith('--- ') && next?.startsWith('+++ ')) {
      files++;
      diffLines.push({ type: 'file', content: next.slice(4).split('\t')[0]!.replace(/^b\//, '') });
      continue;
    }
    if (betweenHunks && line.startsWith('+++ ') && lines[index - 1]?.startsWith('--- ')) continue;
    if (!diffLines.some(entry => entry.type !== 'file') && !line.startsWith('@@')) continue;

    // Parse chunk header (@@ -1,3 +1,4 @@)
    if (line.startsWith('@@')) {
      const match = line.match(/@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (match && match[1] && match[3]) {
        oldLineNum = parseInt(match[1], 10) - 1;
        newLineNum = parseInt(match[3], 10) - 1;
        oldLeft = match[2] === undefined ? 1 : parseInt(match[2], 10);
        newLeft = match[4] === undefined ? 1 : parseInt(match[4], 10);
      }

      diffLines.push({
        type: 'header',
        content: line,
      });
      continue;
    }

    // Added line
    if (line.startsWith('+')) {
      newLineNum++;
      newLeft--;
      diffLines.push({
        type: 'add',
        content: line.substring(1),
        newLineNumber: newLineNum,
      });
    }
    // Removed line
    else if (line.startsWith('-')) {
      oldLineNum++;
      oldLeft--;
      diffLines.push({
        type: 'remove',
        content: line.substring(1),
        lineNumber: oldLineNum,
      });
    }
    // Context line
    else if (line.startsWith(' ')) {
      oldLineNum++;
      newLineNum++;
      oldLeft--;
      newLeft--;
      diffLines.push({
        type: 'context',
        content: line.substring(1),
        lineNumber: oldLineNum,
        newLineNumber: newLineNum,
      });
    }
    // Meta line (e.g., "\ No newline at end of file")
    else if (line.startsWith('\\')) {
      diffLines.push({
        type: 'meta',
        content: line,
      });
    }
    // Other lines (shouldn't happen in unified diff)
    else if (line.trim()) {
      diffLines.push({
        type: 'context',
        content: line,
      });
    }
  }

  // The heading above the diff already names a single file.
  return files > 1 ? diffLines : diffLines.filter(line => line.type !== 'file');
}

/**
 * Group diff lines into hunks (separated by header lines)
 */
export function groupIntoHunks(diffLines: DiffLine[]): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let currentHunk: DiffHunk = { lines: [] };

  for (const line of diffLines) {
    if (line.type === 'header' || line.type === 'file') {
      if (currentHunk.lines.length > 0) {
        hunks.push(currentHunk);
        currentHunk = { lines: [] };
      }
      currentHunk = { ...currentHunk, [line.type]: line };
    } else {
      // Add non-header lines to current hunk
      currentHunk.lines.push(line);
    }
  }

  // Add final hunk if it has content
  if (currentHunk.lines.length > 0) {
    hunks.push(currentHunk);
  }

  return hunks;
}

interface SyntaxDiffOptions {
  enabled: boolean;
  theme?: string;
  maxBytes: number;
}

export function applySyntaxHighlightingToDiffLines(
  diffLines: DiffLine[],
  oldContent: string,
  newContent: string,
  filePath: string,
  options: SyntaxDiffOptions
): DiffLine[] {
  if (!options.enabled || oldContent.length + newContent.length > options.maxBytes) {
    return diffLines;
  }

  const highlighter = SyntaxHighlighter.getInstance(options.theme);
  const language = highlighter.detectLanguage(newContent || oldContent, filePath);

  if (language === 'text') {
    return diffLines;
  }

  const oldHighlightedLines = splitHighlightedLines(
    highlighter.highlight(oldContent, { language, theme: options.theme })
  );
  const newHighlightedLines = splitHighlightedLines(
    highlighter.highlight(newContent, { language, theme: options.theme })
  );

  return diffLines.map(line => ({
    ...line,
    highlightedContent: getHighlightedContent(line, oldHighlightedLines, newHighlightedLines),
  }));
}

export function resolveDiffSyntaxTheme(diffTheme?: string): string | undefined {
  switch (diffTheme) {
    case undefined:
    case 'auto':
    case 'dark':
      return 'monokai';
    case 'light':
      return 'github';
    case 'minimal':
      return undefined;
    default:
      return diffTheme;
  }
}

function splitHighlightedLines(content: string): string[] {
  return content.split('\n');
}

function getHighlightedContent(line: DiffLine, oldHighlightedLines: string[], newHighlightedLines: string[]): string {
  if (line.type === 'remove') {
    return getOneBasedLine(oldHighlightedLines, line.lineNumber) ?? line.content;
  }

  if (line.type === 'add') {
    return getOneBasedLine(newHighlightedLines, line.newLineNumber) ?? line.content;
  }

  if (line.type === 'context') {
    return (
      getOneBasedLine(newHighlightedLines, line.newLineNumber) ??
      getOneBasedLine(oldHighlightedLines, line.lineNumber) ??
      line.content
    );
  }

  return line.content;
}

function getOneBasedLine(lines: string[], lineNumber?: number): string | undefined {
  if (!lineNumber || lineNumber < 1) {
    return undefined;
  }

  return lines[lineNumber - 1];
}

function createDiffStyles(theme: Theme, added: string, removed: string, modified: string): DiffStyles {
  // Without a fill the text itself has to say which lines changed.
  const changed = (role: Style, fill: Style): DiffLineStyle =>
    ({ sign: role, content: fill.backgroundColor ? undefined : role, fill });
  return {
    add: configured(theme, added) ?? changed(theme.success, theme.addedFill),
    remove: configured(theme, removed) ?? changed(theme.danger, theme.removedFill),
    context: {},
    header: configured(theme, modified) ?? {},
    meta: {},
    file: {},
  };
}

/** The style a setting asks for. None when it follows the theme, or when nothing may be colored. */
function configured(theme: Theme, setting: string): DiffLineStyle | undefined {
  const value = setting.trim();
  if (!value || value === FOLLOW_THEME || !theme.success.color) return undefined;
  const background = /^on\s+(.+)$/i.exec(value)?.[1]?.trim();
  return background ? { fill: { backgroundColor: background } } : { sign: { color: value }, content: { color: value } };
}
