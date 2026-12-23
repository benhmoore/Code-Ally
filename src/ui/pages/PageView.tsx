/** Shows the pages of a surface. Everything a page can look like or respond to is here. */
import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { Box, Text } from 'ink';
import { stripVTControlCharacters } from 'node:util';
import type { Config } from '@shared/index.js';
import { truncateAnsiToWidth, wrapAnsiText } from '@utils/terminalText.js';
import { DiffList, diffSettings } from '../components/DiffDisplay.js';
import { InteractiveSurface } from '../components/InteractiveSurface.js';
import { MarkdownText } from '../transcript/markdown/blocks.js';
import { TextInput } from '../components/TextInput.js';
import { useSurfaceRows } from '../contexts/SurfaceViewportContext.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { hint, KeyHints, type Hint } from '../keys/KeyHints.js';
import { useKeys } from '../keys/KeyRouter.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { terminalHyperlinksEnabled } from '../utils/fileLinks.js';
import { selectorText } from '../utils/formatters.js';
import type { Fact, FormPage, Page, PageSource, ReportBody, Row } from './page.js';
import { PageStack, type PageHost, type PageState } from './pageStack.js';
import { filterRows, selectedRow } from './rows.js';
import { FILTER_FROM, SelectList, type SelectListProps } from './SelectList.js';

/** Below this the rows are needed more than the line that sets a surface apart. */
const SHORT_TERMINAL = 14;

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
    return state.slow ? (
      <InteractiveSurface title={`Loading ${state.subject}…`} footer={<KeyHints hints={footer(state)}/>}>{null}</InteractiveSurface>
    ) : null;
  }

  const shown: Page = page ?? unreadable(state);
  const rows = shown.kind === 'form' ? [] : shown.rows ?? [];
  const filterable = shown.kind === 'list' && (rows.length >= FILTER_FROM || state.filter !== '');
  const visible = filterable ? filterRows(rows, state.filter) : rows;
  const selected = selectedRow(visible, state.selected, state.filter ? undefined : 'selected' in shown ? shown.selected : undefined);
  const place = filterable && selected ? `${visible.indexOf(selected) + 1} of ${visible.length}` : undefined;
  const meta = [shown.meta && clean(shown.meta), place].filter(Boolean).join(` ${GLYPHS.separator} `);
  const list: Omit<SelectListProps, 'height'> = {
    rows: visible,
    selected,
    busy: state.waiting !== undefined,
    onSelect: id => stack.select(id),
    onActivate: row => stack.activate(row),
  };

  return (
    <InteractiveSurface
      key={state.id}
      scrollable
      hideDivider={terminalRows < SHORT_TERMINAL}
      title={selectorText(clean(shown.title), width)}
      tone={state.failure === undefined ? undefined : 'danger'}
      meta={meta}
      description={shown.text || shown.facts?.length ? <Preamble text={shown.text} facts={shown.facts} width={width} lines={Math.max(4, Math.floor(terminalRows / 3))}/> : undefined}
      footer={<>
        {shown.kind === 'report' && rows.length > 0 && (
          <Box marginTop={terminalRows < SHORT_TERMINAL ? 0 : 1} flexDirection="column">
            <SelectList {...list} paged={false} height={Math.min(rows.length + 2, Math.max(2, Math.floor(terminalRows / 3)))}/>
          </Box>
        )}
        <Progress state={state} width={width}/>
        <KeyHints inline={terminalRows < SHORT_TERMINAL} hints={footer(state, shown, selected, visible)}/>
      </>}
    >
      {shown.kind === 'list' ? rows.length
        ? <FittedList {...list} filter={filterable ? state.filter : undefined} onFilter={text => stack.filter(text)}/>
        : <Text>{prose(shown.empty, width)}</Text>
        : shown.kind === 'form' ? <Form page={shown} state={state} stack={stack}/>
        : <Body body={shown.body} config={config} width={width}/>}
    </InteractiveSurface>
  );
}

/** A page of its own, so that Enter, a click and Esc work as they do everywhere. */
function unreadable({ subject, failure }: PageState): Page {
  return {
    kind: 'report',
    title: `Cannot load ${subject}`,
    body: { text: failure ?? '' },
    // Staying reads the page again.
    rows: [{ id: 'retry', label: 'Retry', run: { label: 'retry', run: async () => ({ to: 'stay' }) } }],
  };
}

const FittedList = (props: Omit<SelectListProps, 'height'>) => <SelectList {...props} height={useSurfaceRows() ?? 1}/>;

/** Text that someone else wrote, such as a server's error, can be any length. The rows need their place. */
function Preamble({ text = '', facts = [], width, lines }: { text?: string; facts?: readonly Fact[]; width: number; lines: number }) {
  const label = Math.max(0, ...facts.map(fact => fact.label.length));
  const wrapped = wrapAnsiText(clean(text).replace(/\s+/g, ' ').trim(), width);
  return (
    <>
      {[...wrapped.slice(0, lines - 1), truncateAnsiToWidth(wrapped.slice(lines - 1).join(' '), width)].filter(Boolean).join('\n')}
      {facts.map((fact, index) => (
        <React.Fragment key={fact.label}>
          {(index > 0 || text) && '\n'}
          {`${fact.label.padEnd(label)}  ${selectorText(clean(fact.value), width - label - 2)}`}
        </React.Fragment>
      ))}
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

function Form({ page: { field }, state, stack }: { page: FormPage; state: PageState; stack: PageStack }) {
  const { text = '', cursor = 0 } = state.draft ?? {};
  return (
    <TextInput
      value={text}
      cursorPosition={cursor}
      isActive={!state.waiting}
      mask={field.secret ? GLYPHS.bullet : undefined}
      multiline={!field.secret}
      maxVisibleRows={4}
      placeholder={field.placeholder}
      onValueChange={value => stack.write({ text: value })}
      onCursorChange={position => stack.write({ cursor: position })}
      onSubmit={value => stack.submit(value)}
    />
  );
}

/** What is going on, or why it did not happen. */
function Progress({ state: { problem, waiting, slow }, width }: { state: PageState; width: number }) {
  const theme = useTheme();
  if (problem) return <Text {...theme.danger}>{selectorText(clean(problem), width * 3)}</Text>;
  if (!waiting || !slow) return null;
  return <Text {...theme.info}>{waiting.canceling ? 'Canceling' : waiting.label && clean(waiting.label)}…</Text>;
}

function footer(state: PageState, page?: Page, selected?: Row, rows: readonly Row[] = []): Hint[] {
  const { waiting, slow, filter, failure, depth } = state;
  // What takes no time to finish does not change the hints.
  if (waiting && slow) return [hint('surface', 'back', waiting.abortable ? 'cancel' : 'back')];
  const verb = page?.kind === 'form' ? page.submit.label : selected?.open?.verb ?? selected?.run?.label;
  return [
    ...(rows.length > 1 ? [hint('surface', ['up', 'down'])] : []),
    ...(verb && failure === undefined ? [hint('surface', 'select', verb)] : []),
    ...(failure === undefined ? [] : [hint('surface', 'retry')]),
    hint('surface', 'back', filter ? 'clear' : depth > 1 ? 'back' : 'close'),
  ];
}
