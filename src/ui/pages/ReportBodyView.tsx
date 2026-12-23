import React from 'react';
import { Box, Text } from 'ink';
import { stripVTControlCharacters } from 'node:util';
import type { Config } from '@shared/index.js';
import type { ReportBody, ReportSection } from '@shared/surface.js';
import type { Style } from '@utils/terminalStyle.js';
import { visibleLength, wrapAnsiText } from '@utils/terminalText.js';
import { DiffList, diffSettings } from '../components/DiffDisplay.js';
import { MarkdownText } from '../transcript/markdown/blocks.js';
import { terminalHyperlinksEnabled } from '../utils/fileLinks.js';
import { selectorText } from '../utils/formatters.js';
import type { Fact } from './page.js';

export const clean = (text: string) => stripVTControlCharacters(text);
export const prose = (text: string | undefined, width: number) => wrapAnsiText(clean(text ?? ''), width).join('\n');

/** Anything there is to read, drawn alike on a page, in a request to approve and in a plan. */
export function ReportBodyView({ body, config, width, named }: {
  body: ReportBody;
  config?: Partial<Config>;
  width: number;
  /** The one file a diff is about is named right above. */
  named?: boolean;
}) {
  if ('diffs' in body) {
    return <DiffList files={body.diffs} {...diffSettings(config)} named={named} reservedColumns={2} hyperlinks={terminalHyperlinksEnabled(config)}/>;
  }
  if ('markdown' in body) return <MarkdownText content={clean(body.markdown)} width={width} hyperlinks={terminalHyperlinksEnabled(config)}/>;
  if ('sections' in body) return <Sections sections={body.sections} width={width}/>;
  return <Text>{prose(body.text, width)}</Text>;
}

/** The labels share a column, and what is said about them wraps beside it. */
export function Labeled({ rows, width, column = labelColumn(rows, width), lines, tone }: {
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
