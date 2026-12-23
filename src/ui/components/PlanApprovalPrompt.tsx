/** Read the proposed plan and approve it, send it back with feedback, or reject it. */
import { basename } from 'node:path';
import React, { useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import type { PlanApprovalResponse } from '@services/PlanModeManager.js';
import { wrapAnsiText, truncateAnsiToWidth } from '@utils/terminalText.js';
import { hint, hintText, KeyHints, listHints } from '../keys/KeyHints.js';
import { InteractiveSurface } from './InteractiveSurface.js';
import { RequestChoices, useRequestChoices, type RequestChoice } from '../dialogs/RequestChoices.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { useKeys } from '../keys/KeyRouter.js';

/** Plan approval request data (from the PLAN_APPROVAL_REQUEST event) */
export interface PlanApprovalRequest {
  requestId: string;
  planFilePath: string;
  planContent: string;
}

export interface PlanApprovalPromptProps {
  request: PlanApprovalRequest;
  /** Agent requests waiting, this one included. */
  queueLength?: number;
  /** Whether answers are taken yet; see useArmed. */
  armed?: boolean;
  onAnswer: (answer: PlanApprovalResponse) => void;
}

const CHOICES: readonly RequestChoice<PlanApprovalResponse['choice']>[] = [
  { id: 'approve', label: 'Approve' },
  { id: 'approve_clear_context', label: 'Approve and compact context' },
  { id: 'reject', label: 'Reject' },
  { id: 'feedback', label: 'Tell Ally what to change…', takesText: true },
];

const SCROLL_HINTS = [hint('request', ['pageUp', 'pageDown']), hint('request', ['first', 'last'])];

export function PlanApprovalPrompt({ request, queueLength = 1, armed = true, onAnswer }: PlanApprovalPromptProps) {
  const terminalRows = useTerminalRows();
  const contentWidth = useContentWidth();
  const compact = terminalRows <= 16 || contentWidth < 60;
  const planLabel = truncateAnsiToWidth(basename(request.planFilePath), Math.max(1, contentWidth - 2));
  const [offset, setOffset] = useState(0);
  const width = Math.max(1, contentWidth - 2);
  // Feedback keystrokes and scrolling must not rewrap the entire plan.
  const planLines = useMemo(() => request.planContent.split('\n')
    .flatMap(line => wrapAnsiText(line, width, { preserveWhitespace: true })), [request.planContent, width]);
  const showPath = terminalRows >= 15;
  const selectedOnly = terminalRows < 12;
  // Everything but the plan: margins, heading, position, choices and hints.
  const chrome = 7 + (showPath ? 2 : 0) + (compact ? 0 : 1) + (selectedOnly ? 1 : CHOICES.length);
  const previewLines = Math.max(1, terminalRows - chrome);
  const maximum = Math.max(0, planLines.length - previewLines);
  const start = Math.min(offset, maximum);
  const displayContent = planLines.slice(start, start + previewLines).join('\n');
  const position = `Lines ${start + 1}–${Math.min(start + previewLines, planLines.length)} of ${planLines.length}`;
  const choices = useRequestChoices(CHOICES, (choice, text) =>
    onAnswer(choice === 'feedback' ? { choice, feedback: text } : { choice }));
  const scrollTo = (target: (current: number) => number) => {
    setOffset(current => Math.max(0, Math.min(maximum, target(Math.min(current, maximum)))));
    return true;
  };
  useKeys('request', (action, press) => {
    switch (action) {
      case 'cancel': onAnswer({ choice: 'reject' }); return true;
      case 'pageUp': return scrollTo(current => current - previewLines);
      case 'pageDown': return scrollTo(current => current + previewLines);
      case 'first': return scrollTo(() => 0);
      case 'last': return scrollTo(() => maximum);
      default: return choices.handle(action, press);
    }
  });

  return (
    <InteractiveSurface
      title="Plan ready for review"
      tone="accent"
      meta={queueLength > 1 ? `${queueLength} pending · ${hintText(hint('request', 'next'))}` : undefined}
      description={showPath ? planLabel : undefined}
      footer={<KeyHints hints={listHints('confirm', 'reject', 'request')} dimmed={!armed}/>}
    >
      <Box flexDirection="column">
        <Text>{displayContent}</Text>
        {maximum > 0 && (
          <Box columnGap={2}>
            <Text dimColor>{position}</Text>
            <KeyHints inline dimmed hints={SCROLL_HINTS} width={width - position.length - 2}/>
          </Box>
        )}
      </Box>
      <Box flexDirection="column" marginTop={compact ? 0 : 1}>
        <RequestChoices state={choices} width={width} selectedOnly={selectedOnly}/>
      </Box>
    </InteractiveSurface>
  );
}
