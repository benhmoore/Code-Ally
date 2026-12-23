/**
 * Markdown as the terminal shows it. Blocks inside quotes and lists are the same
 * blocks drawn behind an indentation, so everything wraps and copies alike at any
 * depth.
 */
import React, { useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import type { Token, Tokens } from 'marked';
import { SyntaxHighlighter } from '@services/SyntaxHighlighter.js';
import { contentHash } from '@utils/contentHash.js';
import { LRUCache } from '@utils/LRUCache.js';
import { padAnsiToWidth, truncateAnsiToWidth, visibleLength, wrapAnsiText } from '@utils/terminalText.js';
import { CulledColumn, culledPrefix, useCullingDistance } from '../../components/CulledColumn.js';
import { useCopyMarks } from '../../contexts/CopyMarksContext.js';
import { useContentWidth } from '../../hooks/useContentWidth.js';
import { GLYPHS, RULE } from '../../theme/glyphs.js';
import { paint } from '@utils/terminalStyle.js';
import { useTheme } from '../../theme/ThemeProvider.js';
import { IncrementalHighlight } from '../../utils/incrementalHighlight.js';
import { IncrementalBlocks } from '../../utils/streamingMarkdown.js';
import { Lines } from '../Lines.js';
import { markdown, paintSegments, parseInline, segmentsOf, type PaintOptions, type Segment } from './inline.js';
import type { MathToken } from './math.js';

export interface ListItem {
  /** Drawn instead of the bullet or number. */
  box?: 'open' | 'done';
  blocks: Block[];
}
export type Block =
  | { type: 'prose'; segments: Segment[]; heading?: boolean }
  | { type: 'code'; text: string; language?: string }
  | { type: 'list'; /** Number of the first item, when they are numbered. */ start?: number; items: ListItem[] }
  | { type: 'quote'; blocks: Block[] }
  | { type: 'table'; header: Segment[][]; rows: Segment[][][]; align: Tokens.Table['align'] }
  | { type: 'rule' }
  | { type: 'space' };

/** Blocks by content, so that remounting a conversation parses nothing again. */
const parsed = new LRUCache<string, Block[]>(200);

/** @testonly */
export const clearMarkdownCache = (): void => parsed.clear();

/** Exported for tests of the parser alone. */
export const parseMarkdown = (content: string): Block[] => parseSafely(content, () => blocksOf(markdown.lexer(content)));

function parseSafely(content: string, parse: () => Block[]): Block[] {
  try {
    return parse();
  } catch {
    // Not cached: a partial reply can fail where the whole one does not.
    return [{ type: 'prose', segments: [{ text: content }] }];
  }
}

function blocksOf(tokens: readonly Token[]): Block[] {
  return tokens.flatMap((token): Block | Block[] => {
    switch (token.type) {
      case 'space': return { type: 'space' };
      case 'hr': return { type: 'rule' };
      case 'code': return { type: 'code', text: token.text, language: token.lang || undefined };
      case 'heading': return { type: 'prose', segments: segmentsOf(token.tokens ?? []), heading: true };
      case 'paragraph': return { type: 'prose', segments: paragraphSegments(token as Tokens.Paragraph) };
      case 'displayFormula': return { type: 'prose', segments: [{ text: (token as MathToken).text }] };
      case 'blockquote': return { type: 'quote', blocks: trimmed(blocksOf(token.tokens ?? [])) };
      case 'table': {
        const { header, rows, align } = token as Tokens.Table;
        const cells = (row: Tokens.TableCell[]) => row.map(cell => segmentsOf(cell.tokens));
        return { type: 'table', header: cells(header), rows: rows.map(cells), align };
      }
      case 'list': {
        const { ordered, start, items } = token as Tokens.List;
        return { type: 'list', ...(ordered && { start: Number(start) }), items: items.map(listItem) };
      }
      case 'text': return { type: 'prose', segments: segmentsOf([token]) };
      default: return { type: 'prose', segments: parseInline(token.raw.trimEnd()) };
    }
  });
}

/** Marked drops the indentation of later lines, as HTML would. Models outline with "  • item". */
function paragraphSegments({ raw, tokens }: Tokens.Paragraph): Segment[] {
  const source = raw.trim();
  return /\n[ \t]+\S/.test(source) ? parseInline(source) : segmentsOf(tokens);
}

function listItem({ task, checked, tokens }: Tokens.ListItem): ListItem {
  // Marked repeats the box of a task in its text.
  const blocks = trimmed(blocksOf(tokens.filter(token => token.type !== 'checkbox')));
  return { ...(task && { box: checked ? 'done' : 'open' }), blocks };
}

function trimmed(blocks: Block[]): Block[] {
  const first = blocks.findIndex(block => block.type !== 'space');
  return first < 0 ? [] : blocks.slice(first, blocks.findLastIndex(block => block.type !== 'space') + 1);
}

export interface MarkdownTextProps {
  content: string;
  /** Columns to draw in, from whoever laid out what surrounds the text. The conversation's width unless given. */
  width?: number;
  /** Render links as clickable OSC 8 hyperlinks. */
  hyperlinks?: boolean;
  /** The content is still growing: reuse finished blocks and keep partial results out of shared caches. */
  streaming?: boolean;
}

export function MarkdownText({ content, width, hyperlinks = false, streaming = false }: MarkdownTextProps) {
  const contentWidth = useContentWidth();
  const [incremental] = useState(() => new IncrementalBlocks(blocksOf));
  const blocks = useMemo(() => {
    if (streaming) return parseSafely(content, () => incremental.parse(content));
    const key = contentHash(content);
    const known = parsed.get(key);
    if (known) return known;
    const result = parseMarkdown(content);
    parsed.set(key, result);
    return result;
  }, [content, streaming, incremental]);
  return <CulledColumn items={blocks} width={width ?? contentWidth} render={(block, index) => (
    <BlockView block={block} width={width ?? contentWidth} hyperlinks={hyperlinks} streaming={streaming && index === blocks.length - 1}/>
  )}/>;
}

interface BlockProps {
  block: Block;
  width: number;
  hyperlinks: boolean;
  /** More text may still be appended to this block. */
  streaming: boolean;
  /** In front of every row, inside the width. */
  indent?: string;
}

/** Memoized because finished blocks keep their identity while a reply streams. */
const BlockView = React.memo(function BlockView({ block, indent = '', ...props }: BlockProps) {
  const { width, hyperlinks, streaming } = props;
  const theme = useTheme();
  const marks = useCopyMarks();
  switch (block.type) {
    case 'prose': return <Prose segments={block.segments} heading={block.heading} width={width} indent={indent} hyperlinks={hyperlinks}/>;
    case 'code': return <CodeBlock text={block.text} language={block.language} width={width} indent={indent} streaming={streaming}/>;
    case 'table': return <Table {...block} width={width} indent={indent} hyperlinks={hyperlinks}/>;
    case 'rule': return (
      <Text>{indent}<Text {...theme.muted}>{marks.rule(RULE.repeat(Math.min(40, Math.max(1, width - visibleLength(indent)))))}</Text></Text>
    );
    case 'space': return <Box height={1}><Text>{indent}</Text></Box>;
    case 'quote': {
      const inside = indent + paint(marks.decoration('│ '), theme.muted);
      return <Column blocks={block.blocks} indent={inside} {...props}/>;
    }
    case 'list': return <List items={block.items} start={block.start} indent={indent} {...props}/>;
  }
});

function Column({ blocks, streaming, ...props }: Omit<BlockProps, 'block'> & { blocks: readonly Block[] }) {
  return <Box flexDirection="column">
    {blocks.map((block, index) => <BlockView key={index} block={block} streaming={streaming && index === blocks.length - 1} {...props}/>)}
  </Box>;
}

function List({ items, start, indent = '', streaming, ...props }: Omit<BlockProps, 'block'> & { items: readonly ListItem[]; start?: number }) {
  const digits = start === undefined ? 0 : String(start + items.length - 1).length;
  // A list in the text is set in from it; one inside an item already is.
  const inset = indent ? '' : '  ';
  // Items of several paragraphs need air between them. Single lines read better together.
  const spaced = items.some(item => item.blocks.some(block => block.type === 'space'));
  return <Box flexDirection="column">
    {items.map(({ box, blocks }, index) => {
      const bullet = box ? (box === 'done' ? GLYPHS.todoDone : GLYPHS.todo)
        : start === undefined ? GLYPHS.bullet : `${start + index}.`.padStart(digits + 1);
      const lead = `${inset}${bullet} `;
      const [first, ...rest] = blocks;
      const opening = first?.type === 'prose' ? first : undefined;
      return <Box key={index} flexDirection="column">
        {spaced && index > 0 && <BlockView block={{ type: 'space' }} indent={indent} streaming={false} {...props}/>}
        <Prose segments={opening?.segments ?? []} heading={opening?.heading} lead={lead} indent={indent} width={props.width} hyperlinks={props.hyperlinks}/>
        <Column blocks={opening ? rest : blocks} indent={indent + ' '.repeat(visibleLength(lead))} streaming={streaming && index === items.length - 1} {...props}/>
      </Box>;
    })}
  </Box>;
}

function Prose({ segments, heading, hyperlinks, ...layout }: {
  segments: readonly Segment[]; heading?: boolean; hyperlinks: boolean; width: number; indent: string; lead?: string;
}) {
  const theme = useTheme();
  return <Lines text={paintSegments(segments, { theme, hyperlinks })} style={heading ? { bold: true } : undefined} {...layout}/>;
}

/** Below this the frame would take more than it gives. */
const FRAME_MIN_WIDTH = 12;

function CodeBlock({ text, language, width, indent, streaming }: {
  text: string; language?: string; width: number; indent: string; streaming: boolean;
}) {
  const theme = useTheme();
  const marks = useCopyMarks();
  const highlighter = SyntaxHighlighter.getInstance();
  const [incremental] = useState(() => new IncrementalHighlight());
  const lines = useMemo(
    () => (streaming ? incremental.highlight(text, language, highlighter) : highlighter.highlight(text, { language })).split('\n'),
    [text, language, highlighter, streaming, incremental],
  );
  const room = Math.max(1, width - visibleLength(indent));
  const framed = room >= FRAME_MIN_WIDTH;
  const codeWidth = room - (framed ? 4 : 0);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- Row counts hold for one width only.
  const rowCounts = useMemo(() => new Map<string, number>(), [codeWidth]);
  const distance = useCullingDistance();
  const culled = distance === Infinity ? { count: 0, rows: 0 } : culledPrefix(text.split('\n').map(line => {
    const known = rowCounts.get(line);
    if (known !== undefined) return known;
    const rows = wrapAnsiText(line, codeWidth, { preserveWhitespace: true }).length;
    rowCounts.set(line, rows);
    return rows;
  }), distance);
  // Keep the language in the top rule.
  const label = truncateAnsiToWidth(language || 'code', Math.max(1, room - 6));
  return (
    <Box flexDirection="column">
      {framed && <Text>{indent}<Text {...theme.muted}>{marks.rule(`┌─ ${label} ${RULE.repeat(room - 5 - visibleLength(label))}┐`)}</Text></Text>}
      {culled.count > 0 && <Box height={culled.rows} flexShrink={0}/>}
      {lines.slice(culled.count).map((line, offset) => (
        <CodeLine key={culled.count + offset} line={line} width={codeWidth} framed={framed} indent={indent}/>
      ))}
      {framed && <Text>{indent}<Text {...theme.muted}>{marks.rule(`└${RULE.repeat(room - 2)}┘`)}</Text></Text>}
    </Box>
  );
}

/** One source line. Its gutter tells a soft wrap from a line break, and nothing of a long command is dropped. */
const CodeLine = React.memo(function CodeLine({ line, width, framed, indent }: { line: string; width: number; framed: boolean; indent: string }) {
  const theme = useTheme();
  const marks = useCopyMarks();
  return <>
    {marks.rows(wrapAnsiText(line, width, { preserveWhitespace: true })).map((row, index) => (
      <Text key={index}>
        {indent}
        {framed && <Text {...theme.muted}>{marks.decoration(index ? '┊ ' : '│ ')}</Text>}
        {padAnsiToWidth(row, width)}
        {framed && <Text {...theme.muted}>{marks.decoration(' │')}</Text>}
      </Text>
    ))}
  </>;
});

/** Narrower than this, a column breaks most words. */
const MIN_COLUMN = 6;

function Table({ header, rows, align, width, indent, hyperlinks }: Omit<Extract<Block, { type: 'table' }>, 'type'> & {
  width: number; indent: string; hyperlinks: boolean;
}) {
  const theme = useTheme();
  const marks = useCopyMarks();
  const options: PaintOptions = { theme, hyperlinks };
  // Each cell brings a border and a space on both sides, and the last one closes the row.
  const room = width - visibleLength(indent) - 3 * header.length - 1;
  if (room < MIN_COLUMN * header.length) {
    return <Column blocks={rows.flatMap((row, index): Block[] => [
      ...(index > 0 ? [{ type: 'space' } as const] : []),
      ...row.map((cell, column): Block => ({ type: 'prose', segments: [
        ...(header[column] ?? []).map(segment => ({ ...segment, bold: true })), { text: ': ' }, ...cell,
      ] })),
    ])} width={width} indent={indent} hyperlinks={hyperlinks} streaming={false}/>;
  }

  const cells = [header, ...rows].map(row => row.map(cell => paintSegments(cell, options)));
  const widths = columnWidths(cells, room);
  const bar = <Text {...theme.muted}>{marks.decoration('│')}</Text>;
  const border = (left: string, junction: string, right: string) => (
    <Text>{indent}<Text {...theme.muted}>{marks.rule(`${left}${widths.map(cell => RULE.repeat(cell + 2)).join(junction)}${right}`)}</Text></Text>
  );
  return (
    <Box flexDirection="column">
      {border('┌', '┬', '┐')}
      {cells.map((row, index) => {
        const wrapped = row.map((cell, column) => wrapAnsiText(cell, widths[column]!));
        return <React.Fragment key={index}>
          {index > 0 && border('├', '┼', '┤')}
          {Array.from({ length: Math.max(...wrapped.map(lines => lines.length)) }, (_, line) => (
            <Text key={line}>
              {indent}<Text {...theme.muted}>{marks.decoration('│ ')}</Text>
              {wrapped.map((lines, column) => (
                <React.Fragment key={column}>
                  {column > 0 && <> {bar} </>}
                  {alignCell(lines[line] ?? '', widths[column]!, align[column])}
                </React.Fragment>
              ))}
              <Text {...theme.muted}>{marks.decoration(' │')}</Text>
            </Text>
          ))}
        </React.Fragment>;
      })}
      {border('└', '┴', '┘')}
    </Box>
  );
}

/** Columns as wide as their content where there is room, and the widest ones cut down to one shared width. */
function columnWidths(rows: readonly (readonly string[])[], room: number): number[] {
  const natural = rows[0]!.map((_, column) => Math.max(1, ...rows.map(row =>
    Math.max(...(row[column] ?? '').split('\n').map(line => visibleLength(line))))));
  let left = room;
  let columns = natural.length;
  let cap = Infinity;
  for (const wanted of [...natural].sort((a, b) => a - b)) {
    cap = Math.floor(left / columns);
    if (wanted > cap) break;
    cap = Infinity;
    left -= wanted;
    columns--;
  }
  return natural.map(wanted => Math.min(wanted, cap));
}

function alignCell(text: string, width: number, align: Tokens.Table['align'][number] | undefined): string {
  const spare = width - visibleLength(text);
  const before = align === 'right' ? spare : align === 'center' ? Math.floor(spare / 2) : 0;
  return padAnsiToWidth(' '.repeat(Math.max(0, before)) + text, width);
}
