/** Shows the pages of a surface. Everything a page can look like or respond to is here. */
import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { Box, Text } from 'ink';
import { stripVTControlCharacters } from 'node:util';
import type { Config } from '@shared/index.js';
import { wrapAnsiText } from '@utils/terminalText.js';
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
import { useTheme } from '../theme/ThemeProvider.js';
import { terminalHyperlinksEnabled } from '../utils/fileLinks.js';
import { selectorText } from '../utils/formatters.js';
import { surfaceFrame } from '../utils/layout.js';
import { Fields, formHints, stepOf } from './Fields.js';
import type { Page, PageSource, Row } from './page.js';
import type { ReportBody } from '@shared/surface.js';
import { PageStack, type PageHost, type PageState } from './pageStack.js';
import { filterRows, selectedRow } from './rows.js';
import { FILTER_FROM, SelectList, type SelectListProps } from './SelectList.js';
import { joined } from '@utils/format.js';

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

  useKeys('surface', action => {
    if (action === 'back') stack.back();
    else if (action === 'retry' && state.failure !== undefined) stack.retry();
    else return false;
    return true;
  });

  if (!page && state.failure === undefined) {
    return state.slow ? <InteractiveSurface title={`Loading ${state.subject}…`} hints={footer(state)}/> : null;
  }

  const shown: Page = page ?? unreadable(state);
  const rows = shown.kind === 'form' ? [] : shown.rows ?? [];
  const filterable = shown.kind === 'list' && (rows.length >= FILTER_FROM || state.filter !== '');
  const visible = filterable ? filterRows(rows, state.filter) : rows;
  const selected = selectedRow(visible, state.selected, state.filter ? undefined : 'selected' in shown ? shown.selected : undefined);
  const place = filterable && selected ? `${visible.indexOf(selected) + 1} of ${visible.length}` : undefined;
  const step = shown.kind === 'form' && state.draft ? stepOf(shown, state.draft) : undefined;
  const meta = joined(shown.meta && clean(shown.meta), step ?? place);
  const list: Omit<SelectListProps, 'height'> = {
    rows: visible,
    every: rows,
    selected,
    busy: state.waiting !== undefined,
    onSelect: id => stack.select(id),
    onActivate: row => stack.activate(row),
  };

  return (
    <InteractiveSurface
      key={state.id}
      title={selectorText(clean(shown.title), width)}
      tone={state.failure === undefined ? undefined : 'danger'}
      meta={meta}
      head={<Preamble page={shown} width={width}/>}
      heading={shown.kind === 'report' && shown.heading ? () => <Text bold wrap="truncate-end">{shown.heading}</Text> : undefined}
      choices={shown.kind === 'report' && rows.length > 0
        ? <SelectList {...list} paged={false} height={Math.min(rows.length + 2, Math.max(2, Math.floor(terminalRows / 3)))}/>
        : undefined}
      status={<Progress state={state} width={width}/>}
      hints={footer(state, shown, selected, visible)}
    >
      {shown.kind === 'list' ? rows.length
        ? <FittedList {...list} filter={filterable ? state.filter : undefined} onFilter={text => stack.filter(text)}/>
        : <Text>{prose(shown.empty, width)}</Text>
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

const FittedList = (props: Omit<SelectListProps, 'height'>) => <SelectList {...props} height={useSurfaceRows() ?? 1}/>;

/** Text that someone else wrote, such as a server's error, can be any length. The rows need their place. */
function Preamble({ page: { text, facts = [] }, width }: { page: Page; width: number }) {
  const theme = useTheme();
  const terminalRows = useTerminalRows();
  const label = Math.max(0, ...facts.map(fact => fact.label.length));
  return (
    <>
      {text && <Text>{selectorText(clean(text), width, Math.max(4, Math.floor(terminalRows / 3)))}</Text>}
      {facts.length > 0 && (
        <Box flexDirection="column" marginTop={text ? surfaceFrame(terminalRows).gap : 0}>
          {facts.map(fact => (
            <Text key={fact.label}>
              <Text {...theme.muted}>{fact.label.padEnd(label)}</Text>{'  '}{selectorText(clean(fact.value), width - label - 2)}
            </Text>
          ))}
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
  return <Text>{prose(body.text, width)}</Text>;
}

/** What is going on, or why it did not happen. */
function Progress({ state: { problem, waiting, slow }, width }: { state: PageState; width: number }) {
  const theme = useTheme();
  if (problem) return <ErrorText>{selectorText(clean(problem), width - ERROR_GUTTER, 3)}</ErrorText>;
  if (!waiting || !slow) return null;
  return <Text {...theme.info}>{waiting.canceling ? 'Canceling' : waiting.progress && clean(waiting.progress)}…</Text>;
}

function footer(state: PageState, page?: Page, selected?: Row, rows: readonly Row[] = []): Hint[] {
  const { waiting, slow, filter, first } = state;
  // What takes no time to finish does not change the hints.
  if (waiting && slow) return footerHints('surface', { leave: waiting.abortable ? 'cancel' : 'back' });
  const leave = filter ? 'clear' : first ? 'close' : 'back';
  return page?.kind === 'form' && state.draft
    ? formHints(page, state.draft, 'surface', { submit: page.submit.label, leave })
    : footerHints('surface', { move: rows.length > 1, enter: selected?.open?.verb ?? selected?.run?.label, leave });
}
