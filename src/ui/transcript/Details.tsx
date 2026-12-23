/** What stands below the row of a call: a short failure while it is closed, everything once it is open. */
import React from 'react';
import { Box, Text } from 'ink';
import type { Config, ToolCallAnnotation, ToolCallTreeNode } from '@shared/index.js';
import { isAgentDelegationTool } from '@config/constants.js';
import { stripAnsi, truncateAnsiToWidth, visibleLength } from '@utils/terminalText.js';
import { DiffDisplay, diffSettings } from '../components/DiffDisplay.js';
import type { CompactionNotice } from '../contexts/AppContext.js';
import { useCopyMarks } from '../contexts/CopyMarksContext.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { hint, hintText } from '../keys/KeyHints.js';
import { plural, joined, SEPARATOR } from '@utils/format.js';
import { GLYPHS } from '../theme/glyphs.js';
import type { Style } from '@utils/terminalStyle.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { terminalHyperlinksEnabled } from '../utils/fileLinks.js';
import { permissionDecisionText } from '../utils/permissionPresentation.js';
import { callOutput, callParameters, callTarget, isOpen } from './call.js';
import { failureText, summarizeFailure } from './failure.js';
import { layoutLines, Lines } from './Lines.js';
import { outcomeOf } from './outcome.js';
import { Row } from './Row.js';

const INDENT = 2;
const GUTTER = `${GLYPHS.child} `;
/** Changed lines of each region shown while an edit is being applied. */
const DIFF_PREVIEW_LINES = 10;
const DETAILS_HINT = hintText(hint('app', 'details'));
/** Rows of a `!` command's output that show without being asked for. */
const USER_COMMAND_ROWS = 12;

export interface CallViewProps {
  call: ToolCallTreeNode;
  width: number;
  config?: Partial<Config>;
  compactionNotices?: readonly CompactionNotice[];
  /** Below the row of another call. */
  nested?: boolean;
  onToggle?: (id: string) => void;
}

/** A call: its row and what belongs below it. */
export const CallView = React.memo(function CallView(props: CallViewProps) {
  const { call, width, config, nested, onToggle } = props;
  return (
    <Box flexDirection="column" width={width} flexShrink={0}>
      <Row call={call} width={width} nested={nested} open={isOpen(call, config)}
        hyperlinks={terminalHyperlinksEnabled(config)} onToggle={onToggle}/>
      <Box flexDirection="column" paddingLeft={INDENT}><Details {...props} width={Math.max(1, width - INDENT)}/></Box>
    </Box>
  );
});

function Details(props: CallViewProps) {
  const { call, width, config } = props;
  const theme = useTheme();
  const marks = useCopyMarks();
  const contentWidth = useContentWidth();
  const open = isOpen(call, config);
  const agent = isAgentDelegationTool(call.toolName);
  const output = open ? callOutput(call) : '';
  const line = (text: string, style: Style = theme.muted) => <Lines text={text} width={width} gutter={GUTTER} style={style}/>;

  const review = permissionDecisionText(call.permissionDecision);
  // Whoever was asked has decided, or is about to in the dialog, which says why it asks.
  const decided = call.permissionDecision?.verdict === 'deny' || call.permissionDecision?.source === 'shadow';
  const check = call.result?.file_check;
  const prompt = open && agent ? stripAnsi(String(call.arguments?.task_prompt ?? call.arguments?.task ?? '')).trim() : '';
  const parameters = config?.show_tool_parameters_in_chat && !call.hideToolName ? callParameters(call) : '';
  // The dialog shows what it asks about, and an answered call has nothing new to show until it runs.
  const applying = !outcomeOf(call).finished && call.status !== 'awaiting_user' && call.status !== 'scheduled';

  return <>
    {call.mcp?.warning && line(stripAnsi(call.mcp.warning), theme.warning)}
    {review && (open || decided) && line(open ? review : truncateAnsiToWidth(review, Math.max(1, width - GUTTER.length)))}
    {parameters && line(parameters)}
    {prompt && prompt !== callTarget(call) && line(prompt)}
    {/* A skipped check may need the user's config fixed. Failed checks are the model's to fix. */}
    {check?.skipped ? line(`File check skipped: ${stripAnsi(String(check.skipped))}`, theme.warning)
      : open && check?.passed === false && line(`${GLYPHS.failed} ${['File check failed', check.errors?.[0]?.message].filter(Boolean).join(': ')}`, theme.danger)}
    {call.diffPreview && config?.diff_display_enabled !== false && (open || applying) && (
      <Box>
        <Box flexShrink={0}><Text>{marks.decoration(' '.repeat(GUTTER.length))}</Text></Box>
        <DiffDisplay {...diffSettings(config)} {...call.diffPreview} maxLinesPerHunk={open ? 0 : DIFF_PREVIEW_LINES} wrapLines={open}
          reservedColumns={Math.max(0, contentWidth - width + GUTTER.length)} hyperlinks={terminalHyperlinksEnabled(config)}/>
      </Box>
    )}
    {output && line(output)}
    {!open && call.userCommand && call.expanded !== false && <UserCommandOutput call={call} width={width}/>}
    <FailureView call={call} open={open} output={output} width={width}/>
    <Below {...props} open={open}/>
    {open && agent && !!call.toolUseCount && line(plural(call.toolUseCount, 'tool use'))}
  </>;
}

/** What the user ran themselves was run to be read. */
function UserCommandOutput({ call, width }: { call: ToolCallTreeNode; width: number }) {
  const theme = useTheme();
  const marks = useCopyMarks();
  const output = callOutput(call);
  if (!output) return null;
  const rows = layoutLines(output, { width, gutter: GUTTER }, marks);
  const hidden = rows.length - USER_COMMAND_ROWS;
  return <>
    <Text {...theme.muted}>{rows.slice(0, USER_COMMAND_ROWS).join('\n')}</Text>
    {hidden > 0 && <Text {...theme.muted} wrap="truncate-end">
      {marks.rule(joined(`${' '.repeat(GUTTER.length)}↓ ${hidden} more`, hintText(hint('app', 'details', 'shows all'))))}
    </Text>}
  </>;
}

function FailureView({ call, open, output, width }: { call: ToolCallTreeNode; open: boolean; output: string; width: number }) {
  const theme = useTheme();
  const marks = useCopyMarks();
  const { role = 'muted' } = outcomeOf(call);
  if (open) {
    const text = failureText(call);
    // Some tools fail with their output.
    return text && !output.includes(text) ? <Lines text={text} width={width} gutter={GUTTER} style={theme[role]}/> : null;
  }
  const failure = summarizeFailure(call, Math.max(1, width - GUTTER.length));
  if (!failure) return null;
  const rows = layoutLines(failure.text, { width, gutter: GUTTER }, marks);
  const more = failure.shortened || callOutput(call) ? DETAILS_HINT : '';
  const beside = more && visibleLength(rows.at(-1)!) + visibleLength(more) + 3 <= width;
  return <>
    <Text {...theme[role]}>{rows.join('\n')}{beside && <Text {...theme.muted}>{marks.decoration(`${SEPARATOR}${more}`)}</Text>}</Text>
    {more && !beside && <Text {...theme.muted} wrap="truncate-end">{marks.rule(' '.repeat(GUTTER.length) + more)}</Text>}
  </>;
}

type Item =
  | { type: 'call'; call: ToolCallTreeNode; timestamp: number }
  | { type: 'direction'; direction: ToolCallAnnotation; timestamp: number }
  | { type: 'compaction'; notice: CompactionNotice; timestamp: number };

/** Calls, directions and compactions that belong to a call, in the order they happened. */
function Below({ call, open, ...props }: CallViewProps & { open: boolean }) {
  const { width, compactionNotices = [] } = props;
  const quiet = !open && (call.collapsed === true || isAgentDelegationTool(call.toolName));
  const children = call.children ?? [];
  const items: Item[] = [
    // Even a quiet call shows what waits for the user or went wrong below it.
    ...(quiet ? children.filter(child => ['awaiting_user', 'error', 'denied'].includes(child.status)) : children)
      .map(child => ({ type: 'call' as const, call: child, timestamp: child.startTime })),
    ...(call.interjections ?? []).map(direction => ({ type: 'direction' as const, direction, timestamp: direction.timestamp })),
    ...(quiet ? [] : compactionNotices.filter(notice => notice.parentId === call.id))
      .map(notice => ({ type: 'compaction' as const, notice, timestamp: notice.timestamp })),
  ];
  items.sort((a, b) => a.timestamp - b.timestamp);

  return <>{items.map((item, index) => {
    switch (item.type) {
      case 'call': return <CallView key={item.call.id} {...props} call={item.call} nested/>;
      case 'compaction': return <Text key={item.notice.id}>{GLYPHS.done} Compacted</Text>;
      case 'direction': {
        const until = items[index + 1]?.timestamp ?? Infinity;
        const answer = call.acknowledgments?.find(({ timestamp }) => timestamp > item.timestamp && timestamp < until);
        return <React.Fragment key={`${item.timestamp}-${index}`}>
          <Lines text={item.direction.message} width={width} gutter={`${GLYPHS.selected} `} style={{ bold: true }}/>
          {answer && <Lines text={answer.message} width={width} gutter="  "/>}
        </React.Fragment>;
      }
    }
  })}</>;
}
