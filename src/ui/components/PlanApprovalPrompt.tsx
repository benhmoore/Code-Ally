/** Read the proposed plan and approve it, send it back with feedback, or reject it. */
import { basename } from 'node:path';
import React from 'react';
import { Text } from 'ink';
import type { PlanApprovalResponse } from '@services/PlanModeManager.js';
import type { Config } from '@shared/index.js';
import { footerHints } from '../keys/KeyHints.js';
import { InteractiveSurface } from './InteractiveSurface.js';
import { ReportBodyView } from '../pages/ReportBodyView.js';
import { DiscardQuestion } from '../dialogs/DiscardQuestion.js';
import { queueFacts } from '../dialogs/requestInbox.js';
import { READABLE_ROWS, RequestChoices, shownChoices, useRequestChoices, type RequestChoice } from '../dialogs/RequestChoices.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { useKeys } from '../keys/KeyRouter.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { surfaceFrame } from '../utils/layout.js';

/** Plan approval request data (from the PLAN_APPROVAL_REQUEST event) */
export interface PlanApprovalRequest {
  requestId: string;
  planFilePath: string;
  planContent: string;
}

export interface PlanApprovalPromptProps {
  request: PlanApprovalRequest;
  config?: Partial<Config>;
  /** Agent requests waiting, this one included. */
  queueLength?: number;
  /** Whether answers are taken yet; see useArmed. */
  armed?: boolean;
  onAnswer: (answer: PlanApprovalResponse) => void;
}

const CHOICES: readonly RequestChoice<PlanApprovalResponse['choice']>[] = [
  { id: 'approve', label: 'Approve', verb: 'approve' },
  { id: 'approve_clear_context', label: 'Approve and compact context', verb: 'approve' },
  { id: 'reject', label: 'Reject', verb: 'reject' },
  { id: 'feedback', label: 'Tell Ally what to change…', verb: 'send', takesText: true },
];

export function PlanApprovalPrompt({ request, config, queueLength = 1, armed = true, onAnswer }: PlanApprovalPromptProps) {
  const theme = useTheme();
  const width = Math.max(1, useContentWidth() - 2);
  const rows = surfaceFrame(useTerminalRows()).rows(true);
  const showPath = rows - shownChoices(CHOICES.length, rows) > READABLE_ROWS;
  const reject = () => onAnswer({ choice: 'reject' });
  const choices = useRequestChoices(CHOICES, (choice, text) =>
    onAnswer(choice === 'feedback' ? { choice, feedback: text } : { choice }), reject);
  useKeys('request', choices.handle, !choices.leaving);

  if (choices.leaving) return <DiscardQuestion effect="The plan is rejected." verb="Reject" onStay={choices.stay} onDiscard={reject}/>;
  return (
    <InteractiveSurface
      indicator="attention"
      title="Plan ready for review"
      tone="accent"
      meta={queueFacts(queueLength)}
      head={showPath && <Text {...theme.muted} wrap="truncate-end">{basename(request.planFilePath)}</Text>}
      choices={<RequestChoices state={choices} rows={rows - Number(showPath)}/>}
      dimmed={!armed}
      hints={footerHints('request', { move: true, enter: choices.verb, leave: choices.hasBack ? 'back' : 'reject' })}
    >
      <ReportBodyView body={{ markdown: request.planContent }} config={config} width={width}/>
    </InteractiveSurface>
  );
}
