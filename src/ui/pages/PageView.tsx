/** Shows the pages of a surface. Everything a page can look like or respond to is here. */
import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { Box, Text } from 'ink';
import { stripVTControlCharacters } from 'node:util';
import type { Config } from '@shared/index.js';
import type { Style } from '@utils/terminalStyle.js';
import { visibleLength, wrapAnsiText } from '@utils/terminalText.js';
import { DiffList, diffSettings } from '../components/DiffDisplay.js';
import { ErrorText, ERROR_GUTTER } from '../components/ErrorText.js';
import { InteractiveSurface } from '../components/InteractiveSurface.js';
import { MarkdownText } from '../transcript/markdown/blocks.js';
import { useSurfaceRows } from '../contexts/SurfaceViewportContext.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { footerHints, type Hint } from '../keys/KeyHints.js';
import { useKeys } from '../keys/KeyRouter.js';
import { GLYPHS } from '../theme/glyphs.js';
import { typedText } from '../prompt/typedText.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { terminalHyperlinksEnabled } from '../utils/fileLinks.js';
import { selectorText } from '../utils/formatters.js';
import { surfaceFrame } from '../utils/layout.js';
import { Fields, formHints, stepOf } from './Fields.js';
import type { Fact, ListPage, Page, PageSource } from './page.js';
import type { ReportBody, ReportSection } from '@shared/surface.js';
import { PageStack, type PageHost, type PageState } from './pageStack.js';
import { FILTER_FROM, rowsInView, type RowsInView } from './rows.js';
import { SelectList, type SelectListProps } from './SelectList.js';

const clean = (text: string) => stripVTControlCharacters(text);
const prose = (text: string | undefined, width: number) => wrapAnsiText(clean(text ?? ''), width).join('\n');

export interface PageViewProps extends PageHost {
  /** The page to show, behind it the ones Esc goes back to. */
  sources: readonly PageSource[];
  config?: Partial<Config>;
}

export function PageView({ sources, config, ...host }: PageViewProps) {
  const [stack] = useState(() => new PageStack(sources, host));
  useEffect(() => stack.mount(), [stack]);
  const state = useSyncExternalStore(stack.subscribe, stack.getState);
  const terminalRows = useTerminalRows();
  const width = Math.max(10, useContentWidth() - 2);
  const { page } = state;

  useKeys('surface', (action, press) => {
    if (action === 'back') stack.back();
    else if (action === 'retry' && state.failure !== undefined) stack.retry();
    else if (action === 'erase') return stack.typeAhead(text => Array.from(text).slice(0, -1).join(''));
    else return stack.typeAhead(text => text + typedText(press));
    return true;
  });

  if (!page && state.failure === undefined) {
    return state.slow ? <InteractiveSurface title={`Loading ${state.subject}…`} hints={footer(state)}/> : null;
  }

  const shown: Page = page ?? unreadable(state);
  const view = rowsInView(shown, state.filter, state.selected);
  const step = shown.kind === 'form' && state.draft ? stepOf(shown, state.draft) : undefined;
  const meta = [shown.meta && clean(shown.meta), ...step ?? [placeIn(view, state.filter)]];
  const list: Omit<SelectListProps, 'height'> = {
    view,
    busy: state.waiting !== undefined,
    onSelect: id => stack.select(id),
    onActivate: row => stack.activate(row),
  };

  return (
    <InteractiveSurface
      key={state.id}
      title={clean(shown.title)}
      tone={state.failure === undefined ? undefined : 'danger'}
      meta={meta}
      head={<Preamble page={shown} width={width}/>}
      heading={shown.kind === 'report' && shown.heading ? () => <Text bold wrap="truncate-end">{shown.heading}</Text> : undefined}
      choices={shown.kind === 'report' && view.items.length > 0
        ? <SelectList {...list} paged={false} height={Math.min(view.items.length + 2, Math.max(2, Math.floor(terminalRows / 3)))}/>
        : undefined}
      status={<Progress state={state} width={width}/>}
      hints={footer(state, shown, view)}
    >
      {shown.kind === 'list' ? <List {...list} filter={state.filter} onFilter={text => stack.filter(text)} empty={shown.empty} width={width}/>
        : shown.kind === 'form' ? state.draft && (
          <Fields {...shown} draft={state.draft} scope="surface" active={!state.waiting}
            onChange={change => stack.write(change)} onEnter={() => stack.submit()}/>
        )
        : <Body body={shown.body} config={config} width={width}/>}
    </InteractiveSurface>
  );
}

/** A page of its own, so that Enter, a click and Esc work as they do everywhere. */
function unreadable({ subject, failure }: PageState): Page {
  return {
    kind: 'report',
    title: `${GLYPHS.failed} Cannot load ${subject}`,
    body: { text: failure ?? '' },
    // Staying reads the page again.
    rows: [{ id: 'retry', label: 'Retry', run: { label: 'retry', run: async () => ({ to: 'stay' }) } }],
  };
}

/** Which row of how many, once there are too many to see that. */
function placeIn({ items, selected }: RowsInView, filter: string): string | undefined {
  if (!filter && items.length < FILTER_FROM) return undefined;
  const at = selected ? items.indexOf(selected) : -1;
  return at < 0 ? String(items.length) : `${at + 1} of ${items.length}`;
}

/** All the rows of the body, below what there is to say when there is nothing in it. */
function List({ empty, width, ...list }: Omit<SelectListProps, 'height'> & Pick<ListPage, 'empty'> & { width: number }) {
  const rows = useSurfaceRows() ?? 1;
  const { gap } = surfaceFrame(useTerminalRows());
  const { every, actions } = list.view;
  const note = !every.length && !list.filter && empty ? prose(empty, width) : '';
  const above = note && note.split('\n').length + gap;
  return (
    <>
      {note && <Text>{note}</Text>}
      {every.length + actions.length > 0 && (
        <Box marginTop={note ? gap : 0}><SelectList {...list} height={Math.max(1, rows - Number(above))}/></Box>
      )}
    </>
  );
}

/** Text that someone else wrote, such as a server's error, can be any length. The rows need their place. */
function Preamble({ page: { text, facts = [] }, width }: { page: Page; width: number }) {
  const theme = useTheme();
  const terminalRows = useTerminalRows();
  const most = Math.max(4, Math.floor(terminalRows / 3));
  return (
    <>
      {text && <Text>{selectorText(clean(text), width, most)}</Text>}
      {facts.length > 0 && (
        <Box flexDirection="column" marginTop={text ? surfaceFrame(terminalRows).gap : 0}>
          <Labeled rows={facts} width={width} lines={Math.max(1, Math.floor(most / facts.length))} tone={theme.muted}/>
        </Box>
      )}
    </>
  );
}

function Body({ body, config, width }: { body: ReportBody; config?: Partial<Config>; width: number }) {
  if ('diffs' in body) {
    return <DiffList files={body.diffs} {...diffSettings(config)} reservedColumns={2} hyperlinks={terminalHyperlinksEnabled(config)}/>;
  }
  if ('markdown' in body) return <MarkdownText content={body.markdown} width={width} hyperlinks={terminalHyperlinksEnabled(config)}/>;
  if ('sections' in body) return <Sections sections={body.sections} width={width}/>;
  return <Text>{prose(body.text, width)}</Text>;
}

/** The labels share a column, and what is said about them wraps beside it. */
function Labeled({ rows, width, column = labelColumn(rows, width), lines, tone }: {
  rows: readonly Fact[];
  width: number;
  column?: number;
  /** The most that one of them takes; all of it unless given. */
  lines?: number;
  tone?: Style;
}) {
  const beside = width - column - 2;
  return rows.map(({ label, value }) => (
    <Box key={label} columnGap={2}>
      <Box width={column} flexShrink={0}><Text {...tone}>{prose(label, column)}</Text></Box>
      <Text>{lines === undefined ? prose(value, beside) : selectorText(clean(value), beside, lines)}</Text>
    </Box>
  ));
}

const labelColumn = (rows: readonly Fact[], width: number): number =>
  Math.min(Math.max(0, ...rows.map(({ label }) => visibleLength(label))), Math.floor(width * 2 / 5));

function Sections({ sections, width }: { sections: readonly ReportSection[]; width: number }) {
  const column = labelColumn(sections.flatMap(({ rows }) => rows), width);
  return sections.map(({ title, rows }, index) => (
    <React.Fragment key={title}>
      <Box marginTop={index ? 1 : 0}><Text bold>{title}</Text></Box>
      <Labeled rows={rows} width={width} column={column}/>
    </React.Fragment>
  ));
}

/** What is going on, or why it did not happen. */
function Progress({ state: { problem, waiting, slow }, width }: { state: PageState; width: number }) {
  const theme = useTheme();
  if (problem) return <ErrorText>{selectorText(clean(problem), width - ERROR_GUTTER, 3)}</ErrorText>;
  if (!waiting || !slow) return null;
  return <Text {...theme.info}>{waiting.canceling ? 'Canceling' : waiting.progress && clean(waiting.progress)}…</Text>;
}

function footer(state: PageState, page?: Page, { items, actions, selected }: Partial<RowsInView> = {}): Hint[] {
  const { waiting, slow, filter, first } = state;
  // What takes no time to finish does not change the hints.
  if (waiting && slow) return footerHints('surface', { leave: waiting.abortable ? 'cancel' : 'back' });
  const leave = filter ? 'clear' : first ? 'close' : 'back';
  return page?.kind === 'form' && state.draft
    ? formHints(page, state.draft, 'surface', { submit: page.submit.label, leave })
    : footerHints('surface', { move: (items?.length ?? 0) + (actions?.length ?? 0) > 1, enter: selected?.open?.verb ?? selected?.run?.label, leave });
}
