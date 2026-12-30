import React, { useLayoutEffect, useRef, useState } from 'react';
import { setPeerUnread } from '../hooks/usePeerUnread.js';
import { joined } from '@utils/format.js';
import { Box, Text, measureElement, type DOMElement } from 'ink';
import stringWidth from 'string-width';
import { useBottomLayout } from './BottomAlignedLayout.js';
import { FollowingLatest } from './CulledColumn.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { useRenderedEntries } from '../hooks/useRenderedEntries.js';
import { sameMatch, useTranscriptSearch, type Match } from '../hooks/useTranscriptSearch.js';
import { useTranscriptSelection } from '../hooks/useTranscriptSelection.js';
import { useKeyObserver, useKeyOwner, useKeys } from '../keys/KeyRouter.js';
import { resolveAction } from '../keys/keymap.js';
import type { Span } from '../utils/textSelection.js';
import { inverseText } from '@utils/terminal.js';
import { typedOnto } from '../prompt/typedText.js';
import { AmbientHints, hint } from '../keys/KeyHints.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { EntryResizeContext } from '../contexts/EntryResizeContext.js';

/** Part of the window kept above a match, so that it can be read in its place. */
const MATCH_CONTEXT = 1 / 3;
const NEW_ACTIVITY = 'New activity below';
const HINT_GAP = 2;
const BROWSING_HINTS = [hint('transcript', ['pageUp', 'pageDown']), hint('browsing', 'latest')];
const FIND_HINTS = [hint('search', 'next'), hint('search', 'close')];
/** There is no next one. */
const FEW_HINTS = FIND_HINTS.slice(1);

interface Anchor {
  key: string;
  /** Relative position in the entry, preserved when a new width rewraps it. */
  fraction: number;
  /** Exact position at the width it was read at, so an entry that is still growing stays put. */
  exact?: { row: number; width: number };
}

interface Props<T> {
  entries: readonly T[];
  width: number;
  renderItem: (entry: T) => React.ReactNode;
  searchableText: (entry: T) => string;
  isPrompt?: (entry: T) => boolean;
  stickyHeader?: (entry: T) => React.ReactNode;
  children: React.ReactNode;
}

/** A height holds for the entry object, renderer and width it was measured with. Later it is an estimate. */
interface Measurement {
  entry: object;
  renderItem: unknown;
  width: number;
  rows: number;
}

/** Rows assumed for an entry that has never been on screen. */
const UNMEASURED_ROWS = 4;

const EntryContent = React.memo(function EntryContent<T>({ entry, renderItem }: {
  entry: T;
  renderItem: (entry: T) => React.ReactNode;
}) {
  return <>{renderItem(entry)}</>;
}) as <T>(props: { entry: T; renderItem: (entry: T) => React.ReactNode }) => React.ReactElement;

/** Follow the newest output, or hold a reading position while browsing.
 * Heights come from the actual Ink boxes, so headings, tables and nested tools
 * scroll exactly like ordinary paragraphs. While browsing, the first visible
 * entry is laid out at its row and later ones flow below it. Entries above it
 * are mounted a page ahead: painted off screen once to measure, then hidden. */
export function TranscriptViewport<T extends { key: string }>({
  entries, width, renderItem, searchableText, children, isPrompt, stickyHeader,
}: Props<T>) {
  const layout = useBottomLayout();
  const theme = useTheme();
  const rows = useTerminalRows();
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  // Selecting text holds the latest output still, without the row that browsing uses for its hint.
  const [held, setHeld] = useState(false);
  const [aboveFold, setAboveFold] = useState<string>();
  const textOf = useRenderedEntries(width, renderItem);
  const selection = useTranscriptSelection({ input: layout?.mouseInput, width, textOf, onSelect: layout?.onSelect });
  const [query, setQuery] = useState<string | null>(null);
  const matches = useTranscriptSearch(query, entries, searchableText, textOf, renderItem);
  // The match itself rather than its number, which changes as more are found or written.
  const [chosen, setChosen] = useState<Match>();
  const matchIndex = Math.max(0, chosen ? matches.findIndex(match => sameMatch(match, chosen)) : 0);
  const match = query ? matches[matchIndex] : undefined;
  const [, remeasured] = useState(0);
  const [resized] = useState(() => () => remeasured(value => value + 1));
  /** There is more than the window shows, at its latest end. */
  const [overflows, setOverflows] = useState(false);
  // Written only after layout, so a render sees the previous frame's facts.
  const [memory] = useState(() => ({
    heights: new Map<string, Measurement>(),
    keys: [] as string[],
    /** Newest entry when browsing began. */
    newestKey: undefined as string | undefined,
    seenPeers: new Set<string>(),
    /** Rows still to scroll once the entries in the way have been measured. */
    carry: 0,
    /** Follow the latest output again after a selection that did not scroll. */
    resume: false,
    /** The match that was scrolled to last, and the place to go back to when nothing matches. */
    shownMatch: undefined as Match | undefined,
    shownWidth: width,
    beforeFind: null as Anchor | null,
  }));
  const position = anchor && survivingAnchor(anchor, entries, memory.keys);
  const index = position ? entries.findIndex(entry => entry.key === position.key) : -1;
  const browsing = index >= 0;
  // Follow the turn at the top of history, not the newest prompt below it.
  let stickyIndex = browsing ? index : aboveFold ? entries.findIndex(entry => entry.key === aboveFold) : -1;
  while (stickyIndex >= 0 && !isPrompt?.(entries[stickyIndex]!)) stickyIndex--;
  const prompt = entries[stickyIndex];
  const pinned = layout && layout.liveRows > 3 && prompt &&
    (browsing ? stickyIndex < index : aboveFold === prompt.key) && stickyHeader?.(prompt);
  const height = Math.max(1, (layout?.liveRows ?? rows) - Number(!held) - Number(Boolean(pinned)));
  const typing = useKeyOwner('enter') === 'search';

  const knownRows = (entry: T): number | undefined => {
    const known = memory.heights.get(entry.key);
    return known?.entry === entry && known.width === width && known.renderItem === renderItem ? known.rows : undefined;
  };
  const estimatedRows = (entry: T) => memory.heights.get(entry.key)?.rows ?? UNMEASURED_ROWS;

  // Most replies span many rows. Start small and grow only when the actual
  // entries do not cover a viewport plus one page of backward navigation.
  const [windowSize, setWindowSize] = useState(8);
  let start = Math.max(0, entries.length - windowSize);
  let end = entries.length;
  let row = 0;
  if (browsing && position) {
    const own = memory.heights.get(position.key)?.rows;
    row = position.exact?.width === width
      ? Math.min(position.exact.row, Math.max(0, (own ?? Infinity) - 1))
      : Math.floor(position.fraction * (own ?? 0) + 1e-8);
    start = index;
    for (let above = 0; start > 0 && above < rows; ) above += estimatedRows(entries[--start]!);
    end = index;
    // An entry without a known height could be short, so it covers one row.
    for (let below = -row; end < entries.length && below < height; ) below += knownRows(entries[end++]!) ?? 1;
  }

  const nodes = useRef(new Map<string, DOMElement>());
  const live = useRef<DOMElement>(null);

  // Every render can change a height. State is set only when a measurement
  // changed or the window has to grow or shrink, so updates settle.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (!layout) return;
    let changed = false;
    for (const entry of entries.slice(start, end)) {
      const node = nodes.current.get(entry.key);
      // Hidden entries have no height, and are hidden only once it is known.
      if (!node || node.style.display === 'none') continue;
      const measured = measureElement(node).height;
      if (knownRows(entry) !== measured) changed = true;
      memory.heights.set(entry.key, { entry, renderItem, width, rows: measured });
    }
    const active = live.current ? measureElement(live.current).height : 0;
    if (!browsing) {
      const heights = entries.slice(start).map(entry => knownRows(entry) ?? 0);
      const total = heights.reduce((sum, value) => sum + value, 0);
      if (start > 0 && total < rows * 2) setWindowSize(size => size * 2);
      else if (windowSize > 8 && heights.slice(-windowSize / 2).reduce((sum, h) => sum + h, 0) >= rows * 2) {
        setWindowSize(size => size / 2);
      }
      setOverflows(total + active > layout.liveRows);
      // At the live end, newer prompts can be visible below an earlier reply.
      let first = entries.length;
      for (let visible = active; first > start && visible < layout.liveRows;) {
        visible += heights[--first - start]!;
      }
      let turn = Math.min(first, entries.length - 1);
      while (turn >= 0 && !isPrompt?.(entries[turn]!)) turn--;
      setAboveFold(total + active >= layout.liveRows && turn < first ? entries[turn]?.key : undefined);
      memory.newestKey = entries.at(-1)?.key;
      memory.seenPeers = new Set(entries.filter(entry => entry.key.startsWith('mark-peer-incoming-')).map(entry => entry.key));
    }
    memory.keys = entries.map(entry => entry.key);
    if (memory.heights.size > entries.length * 2) {
      const current = new Set(memory.keys);
      for (const key of memory.heights.keys()) if (!current.has(key)) memory.heights.delete(key);
    }

    // The first visible row. Several inputs can arrive before the next render.
    let at = browsing ? { index, row } : null;
    /** Scroll by `delta` rows. Returns what is left when it reaches an unmeasured entry. */
    const scroll = (delta: number): number => {
      let next = at?.index ?? entries.length;
      let offset = at?.row ?? active - layout.liveRows;
      const climb = () => {
        while (offset < 0 && next > 0) {
          const above = knownRows(entries[next - 1]!);
          if (above === undefined) break;
          next--;
          offset += above;
        }
      };
      if (!at) {
        climb();
        // Already at the end, or everything fits.
        if (delta >= 0 || (next === 0 && offset <= 0)) return 0;
      }
      offset += delta;
      climb();
      let left = 0;
      if (offset < 0) {
        left = next > 0 ? offset : 0;
        offset = 0;
      }
      while (next < entries.length) {
        const own = knownRows(entries[next]!);
        if (own === undefined) {
          left = offset;
          offset = 0;
          break;
        }
        if (offset < own) break;
        offset -= own;
        next++;
      }
      if (delta > 0) {
        let below = active - offset;
        for (let i = next; i < entries.length && below <= layout.liveRows; i++) below += knownRows(entries[i]!) ?? Infinity;
        if (below <= layout.liveRows) next = entries.length;
      }
      const entry = entries[next];
      if (!entry) {
        at = null;
        setAnchor(null);
        return 0;
      }
      at = { index: next, row: offset };
      setAnchor({ key: entry.key, fraction: offset / Math.max(1, knownRows(entry) ?? 1), exact: { row: offset, width } });
      return left;
    };

    const { shownMatch } = memory;
    // Another width puts the same match on another row.
    const inPlace = match && shownMatch ? sameMatch(match, shownMatch) && match.spans[0]!.row === shownMatch.spans[0]!.row
      && memory.shownWidth === width : match === shownMatch;
    // A newer match must not take the reader away from the one in view.
    if (match && !chosen && match.query === query) setChosen(match);
    if (!inPlace) {
      memory.carry = match ? -Math.floor(height * MATCH_CONTEXT) : 0;
      if (match) {
        const { row } = match.spans[0]!;
        setAnchor({ key: match.key, fraction: row / Math.max(1, match.rows), exact: { row, width } });
      } else if (query !== null) setAnchor(memory.beforeFind);
    } else if (browsing) {
      if (position !== anchor) setAnchor(position);
      if (changed) remeasured(value => value + 1);
      if (memory.carry) memory.carry = scroll(memory.carry);
      else if (end === entries.length) {
        // A place close to the end leaves no rows empty below it.
        const below = entries.slice(index).reduce((sum, entry) => sum + (knownRows(entry) ?? Infinity), active - row);
        if (below < height && (index > 0 || row > 0)) memory.carry = scroll(below - height);
      }
    } else memory.carry = 0;
    memory.shownMatch = match;
    memory.shownWidth = width;

    const followLatest = () => {
      memory.carry = 0;
      at = null;
      setQuery(null);
      setAnchor(null);
      setHeld(false);
    };
    selection.view.current = {
      entries,
      visible: entries.slice(browsing ? index : start, end),
      nodes: nodes.current,
      rows: browsing ? height : layout.liveRows,
      scroll: delta => {
        const before = at;
        memory.resume = false;
        memory.carry = scroll(memory.carry + delta);
        if (!at) setHeld(false);
        return at?.index !== before?.index || at?.row !== before?.row;
      },
      hold: () => {
        if (at) return;
        let next = entries.length;
        let offset = active - layout.liveRows;
        while (offset < 0 && next > 0) offset += knownRows(entries[--next]!) ?? 0;
        const entry = entries[next];
        // When everything fits, new output appears below and moves nothing.
        if (!entry || offset < 0 || (next === 0 && offset === 0)) return;
        at = { index: next, row: offset };
        memory.resume = true;
        setHeld(true);
        setAnchor({ key: entry.key, fraction: offset / Math.max(1, knownRows(entry) ?? 1), exact: { row: offset, width } });
      },
      release: () => {
        setHeld(false);
        if (memory.resume) {
          at = null;
          setAnchor(null);
        }
        memory.resume = false;
      },
    };
    selection.afterLayout();
    layout.transcript.current = {
      scroll: delta => {
        // Scrolling from a match continues from there; otherwise search stays open at the end.
        if (at || delta < 0) setQuery(null);
        memory.resume = false;
        memory.carry = scroll(memory.carry + delta);
      },
      followLatest,
    };
    return () => { layout.transcript.current = null; };
  });

  const find = () => {
    if (query === null) memory.beforeFind = anchor;
    setQuery('');
    setChosen(undefined);
    return true;
  };
  const step = (by: 1 | -1) => {
    if (matches.length) setChosen(matches[(matchIndex + by + matches.length) % matches.length]);
    return true;
  };
  const follow = () => {
    layout?.transcript.current?.followLatest();
    return true;
  };
  const page = (direction: 1 | -1) => {
    layout?.transcript.current?.scroll(direction * Math.max(1, height - 1));
    return true;
  };
  useKeyObserver(press => {
    if (!press.key.pageUp && !press.key.pageDown && resolveAction('app', press) !== 'details') selection.clear();
  });
  useKeys('search', (action, press) => {
    switch (action) {
      case 'restart': return find();
      case 'next': return step(1);
      case 'previous': return step(-1);
      case 'close': return follow();
    }
    if (typedOnto(query ?? '', press) === undefined) return false;
    setQuery(value => typedOnto(value ?? '', press)!.slice(0, 256));
    setChosen(undefined);
    return true;
  }, query !== null);
  useKeys('browsing', action => action === 'latest' && follow(), browsing);
  // Search starts from the composer, so it cannot open behind a dialog that would take its text.
  useKeys('composer', action => action === 'find' && find());
  useKeys('transcript', action => action === 'pageUp' ? page(-1) : action === 'pageDown' && page(1), browsing || overflows);

  const items = entries.slice(start, end).map((entry, offset) => {
    const above = browsing && start + offset < index;
    // Rows that can be on screen: from the anchor while browsing, the last ones otherwise.
    const firstRow = browsing ? (start + offset === index ? row : 0) : (knownRows(entry) ?? Infinity) - rows;
    const spans = above ? undefined : [
      ...selection.highlights.get(entry.key) ?? [], ...(match?.key === entry.key ? match.spans : []),
    ].filter(span => span.row >= firstRow && span.row < firstRow + rows);
    return (
      <Box key={entry.key} flexDirection="column" flexShrink={0} width={width}
        position={above ? 'absolute' : 'relative'} top={above ? OFF_SCREEN : 0}
        display={above && knownRows(entry) !== undefined ? 'none' : 'flex'}
        ref={node => {
          if (!node) return;
          nodes.current.set(entry.key, node);
          return () => { nodes.current.delete(entry.key); };
        }}>
        <EntryResizeContext.Provider value={resized}>
          <EntryContent entry={entry} renderItem={renderItem}/>
        </EntryResizeContext.Provider>
        {spans?.map(span => <Highlight key={`${span.row}-${span.column}`} span={span}/>)}
      </Box>
    );
  });
  const showLive = !browsing || end === entries.length;
  const unread = browsing ? entries.filter(entry => entry.key.startsWith('mark-peer-incoming-') && !memory.seenPeers.has(entry.key)).length : 0;
  const hasNewer = browsing && (unread > 0 || entries.at(-1)?.key !== memory.newestKey);
  useLayoutEffect(() => { setPeerUnread(unread); }, [unread]);
  useLayoutEffect(() => () => setPeerUnread(0), []);
  const activity = unread ? joined(`${unread} unread`, NEW_ACTIVITY) : NEW_ACTIVITY;

  // Both modes share one tree, so entering and leaving history remounts nothing.
  return <Box width={width} flexDirection="column" flexShrink={0}>
    {pinned}
    <FollowingLatest.Provider value={layout !== null && !browsing}>
      <Box flexDirection="column" flexShrink={0} height={browsing ? height : pinned ? layout.liveRows - 1 : 'auto'}
        justifyContent={browsing ? 'flex-start' : 'flex-end'} overflowY={browsing || pinned ? 'hidden' : 'visible'}>
        <Box flexDirection="column" flexShrink={0} width={width} marginTop={-row}>
          {items}
          <Box ref={live} flexDirection="column" flexShrink={0} width={width}
            position={showLive ? 'relative' : 'absolute'} top={showLive ? 0 : OFF_SCREEN}>{children}</Box>
        </Box>
      </Box>
    </FollowingLatest.Provider>
    {query !== null ? (
      <Box columnGap={HINT_GAP} width={width} height={1} paddingX={1}>
        <Box flexShrink={1}>
          <Text wrap="truncate-start">Find {query}{typing && <Text {...theme.cursor}> </Text>}</Text>
        </Box>
        <Box flexShrink={0}><Text {...theme.muted}>{matches.length ? matchIndex + 1 : 0}/{matches.length}</Text></Box>
        <Box flexShrink={0}><AmbientHints hints={matches.length > 1 ? FIND_HINTS : FEW_HINTS} width={Math.floor(width / 2)}/></Box>
      </Box>
    ) : browsing && !held && <Box columnGap={HINT_GAP} width={width} height={1} paddingX={1}>
      {hasNewer && <Box flexShrink={1}><Text {...theme.info} wrap="truncate-end">{activity}</Text></Box>}
      <AmbientHints hints={BROWSING_HINTS} width={width - 2 - (hasNewer ? activity.length + HINT_GAP : 0)}/>
    </Box>}
  </Box>;
}

/** Far enough above the viewport that no entry reaches it. */
const OFF_SCREEN = -100_000;

/** Selected or found text drawn over the entry it belongs to. */
function Highlight({ span }: { span: Span }) {
  const text = span.text.replaceAll('\t', ' ');
  return <Box position="absolute" top={span.row} left={span.column} width={stringWidth(text)} flexShrink={0}>
    <Text>{inverseText(text)}</Text>
  </Box>;
}

/** Tool calls merge into one summary when their batch ends. Move to the entry that absorbed the anchor. */
function survivingAnchor(anchor: Anchor, entries: readonly { key: string }[], previousKeys: readonly string[]): Anchor {
  if (entries.some(entry => entry.key === anchor.key)) return anchor;
  const current = new Set(entries.map(entry => entry.key));
  const key = previousKeys.slice(0, Math.max(0, previousKeys.indexOf(anchor.key))).findLast(candidate => current.has(candidate));
  return key === undefined ? anchor : { key, fraction: 0 };
}
