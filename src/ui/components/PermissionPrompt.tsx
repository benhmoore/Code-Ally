/** Inspect the complete proposed operation and its reason before answering. */
import React, { useMemo, useRef } from 'react';
import { Box, Text } from 'ink';
import { PermissionChoice, SensitivityTier } from '@agent/TrustManager.js';
import type { Config, PermissionDecision, PermissionPhase } from '../../types/index.js';
import { PERMISSION_MODE_LABELS, type PermissionMode } from '../../security/PermissionMode.js';
import type { ModelClient } from '../../llm/ModelClient.js';
import { SyntaxHighlighter } from '@services/SyntaxHighlighter.js';
import { footerHints, hint } from '../keys/KeyHints.js';
import { useTheme } from '../theme/ThemeProvider.js';
import { ProgressIndicator } from './ProgressIndicator.js';
import { InteractiveSurface } from './InteractiveSurface.js';
import { TextLines } from './TextLines.js';
import { ReportBodyView } from '../pages/ReportBodyView.js';
import { DiscardQuestion } from '../dialogs/DiscardQuestion.js';
import { queueFacts } from '../dialogs/requestInbox.js';
import { READABLE_ROWS, RequestChoices, shownChoices, useRequestChoices } from '../dialogs/RequestChoices.js';
import { useKeys } from '../keys/KeyRouter.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { useCommandExplanation } from '../hooks/useCommandExplanation.js';
import { surfaceFrame } from '../utils/layout.js';
import { commandSummary, permissionChoiceLabel, permissionChoiceVerb } from '../utils/permissionPresentation.js';
import { selectorText } from '../utils/formatters.js';
import { carryStyles, showControls, stripAnsi, visibleLength, wrapAnsiText } from '@utils/terminalText.js';
import type { FileDiff } from '@utils/diffUtils.js';
import { displayPath } from '@utils/pathUtils.js';
import { joined, SEPARATOR } from '@utils/format.js';

export interface PermissionRequest {
  requestId?: string;
  toolName: string;
  path?: string;
  command?: string;
  arguments?: Record<string, unknown>;
  /** What the operation does to files. It says all that the arguments do, and is shown instead. */
  change?: readonly FileDiff[];
  sensitivity: SensitivityTier;
  options: PermissionChoice[];
  decisionReason?: string;
  /** Set once the agent has been told the user has not answered. */
  phase?: PermissionPhase;
  explanation?: PermissionDecision['explanation'];
  /** An agent working for Ally asks, not Ally itself. */
  delegated?: boolean;
  /** Instance id of the agent that is asking. */
  agentId?: string;
}

export interface PermissionPromptProps {
  request: PermissionRequest;
  /** The agent that asks, as it is called in the list of agents. Ally itself has no need to say so. */
  asker?: string;
  modelClient?: ModelClient;
  config?: Partial<Config>;
  /** False while another request is in front of this one. */
  visible?: boolean;
  /** Whether answers are taken yet; see useArmed. */
  armed?: boolean;
  permissionMode?: PermissionMode;
  requestedPermissionMode?: PermissionMode;
  onPermissionModeCycle?: () => void;
  /** Agent requests waiting, this one included. */
  queueLength?: number;
  /** `instruction` accompanies the choice to say what to do instead. */
  onAnswer: (choice: PermissionChoice, instruction: string) => void;
}

const PHASE_NOTES: Partial<Record<PermissionPhase, string>> = {
  reconsidering: 'Ally is looking for another way',
};
const MODE_NOTE = 'Approve or deny this request. The new mode applies next.';
const CHANGE_WARNING = 'May make changes';
const EFFECT = 'Likely effect';
/** Long lines of prose are hard to read. */
const EFFECT_COLUMNS = 88;

/** What the request would do, apart from the command and the target. */
function operationDetails(request: PermissionRequest, hasCommand: boolean): { settings: string; details: string } {
  const args = request.arguments ?? {};
  const settings: string[] = [];
  const details: string[] = [];
  if (typeof args.working_dir === 'string') {
    (hasCommand ? settings : details).push(`In: ${showControls(args.working_dir)}`);
  }
  for (const [key, value] of Object.entries(args)) {
    if ((key === 'command' && hasCommand) || (key === 'working_dir' && typeof value === 'string')) continue;
    if (key === 'file_path' && value === request.path) continue;
    if (hasCommand && request.toolName === 'bash') {
      if (key === 'timeout' && typeof value === 'number') {
        settings.push(`Wait: ${value === -1 ? 'unlimited' : `${value}s`}`);
        continue;
      }
    }
    const label = key.replace(/_/g, ' ').replace(/^./, character => character.toUpperCase());
    const text = typeof value === 'string' ? value
      // Without a preview, each file's patch still reads as a diff and not as an escaped string.
      : key === 'files' && request.toolName === 'apply-patch' && Array.isArray(value)
        ? value.map(file => `\n${file?.file_path}\n${file?.patch}`).join('\n')
        : JSON.stringify(value, null, 2);
    details.push(`${showControls(label)}: ${showControls(text ?? String(value))}`);
  }
  return { settings: settings.join(joined(' ', ' ')), details: details.join('\n') };
}

/** The command as it will run, highlighted. */
const Command = React.memo(function Command({ command, width }: { command: string; width: number }) {
  const theme = useTheme();
  const gutter = width >= 4 ? '│ ' : '';
  const text = showControls(command);
  const highlighted = SyntaxHighlighter.getInstance().highlight(text, { language: 'bash' });
  const source = stripAnsi(highlighted) === text ? highlighted : text;
  return carryStyles(source.split('\n')).map((line, index) => (
    <Box key={index} flexDirection="column">
      {wrapAnsiText(line, width - gutter.length, { preserveWhitespace: true }).map((part, row) => (
        <Text key={row}><Text {...theme.muted}>{gutter}</Text>{part || ' '}</Text>
      ))}
    </Box>
  ));
});

export function PermissionPrompt({
  request,
  asker,
  modelClient,
  config,
  visible = true,
  armed = true,
  permissionMode = 'manual',
  requestedPermissionMode = permissionMode,
  onPermissionModeCycle,
  queueLength = 1,
  onAnswer,
}: PermissionPromptProps) {
  const theme = useTheme();
  const deny = () => onAnswer(PermissionChoice.DENY, '');
  const choices = useRequestChoices(request.options.map(id => ({
    id,
    label: permissionChoiceLabel(id, request.delegated),
    verb: permissionChoiceVerb(id),
    takesText: id === PermissionChoice.INSTRUCT,
  })), onAnswer, deny);
  const admission = useRef({ request, id: request.requestId, mode: requestedPermissionMode });
  if (request.requestId ? admission.current.id !== request.requestId : admission.current.request !== request) {
    admission.current = { request, id: request.requestId, mode: requestedPermissionMode };
  }
  const width = Math.max(1, useContentWidth() - 2);
  const tool = showControls(request.toolName);
  // Which tool asks says more than that this is a permission, which the choices show too.
  const title = joined('Permission', tool);
  const frame = surfaceFrame(useTerminalRows());
  const args = request.arguments;
  const command = request.command ?? (typeof args?.command === 'string' ? args.command : undefined);
  const workingDirectory = typeof args?.working_dir === 'string' ? args.working_dir : undefined;
  const explanationModel = visible && !request.explanation && request.toolName === 'bash' ? modelClient : undefined;
  const canExplain = Boolean((request.explanation && request.explanation !== 'unavailable') || (explanationModel && request.requestId && command));
  const manualExplanation = useCommandExplanation(explanationModel, request.requestId, command, workingDirectory);
  const explanation = typeof request.explanation === 'object'
    ? { ...request.explanation, text: commandSummary(request.explanation) ?? 'Unavailable' }
    : request.explanation ?? manualExplanation;
  const target = request.path && showControls(displayPath(request.path)).replace(/\n/g, '\\n').replace(/\t/g, '\\t');
  // The end of a long path says at a glance which file it is. The whole path is in front of the details then.
  const longTarget = Boolean(target && visibleLength(target) > width);
  const targetLabel = longTarget ? target?.split(/[\\/]/).filter(Boolean).at(-1) || target : target;
  const namesFile = request.change?.length === 1 && Boolean(request.path) && displayPath(request.change[0]!.path) === displayPath(request.path!);
  const { settings, details } = useMemo(() => {
    const { settings, details } = request.change ? { settings: '', details: '' } : operationDetails(request, Boolean(command));
    return {
      settings,
      details: [longTarget && target, details || (!command && !target && !request.change && tool)].filter(Boolean).join('\n'),
    };
  }, [request, tool, command, target, longTarget]);

  // The choices and the target come first, then a line to read, then as much of the rest as there are rows for.
  const rows = frame.rows(true) - Number(Boolean(target));
  let spare = rows - shownChoices(request.options.length, rows) - READABLE_ROWS;
  const fits = (needed: number) => {
    if (needed > spare) return false;
    spare -= needed;
    return true;
  };
  const showMode = admission.current.mode !== requestedPermissionMode && fits(wrapAnsiText(MODE_NOTE, width).length);
  const reason = showControls(request.decisionReason ?? '');
  const reasonHeight = reason ? wrapAnsiText(reason, width).length : 0;
  const reasonRows = reasonHeight <= 3 && fits(reasonHeight) ? reasonHeight : 0;
  const phaseNote = request.phase && PHASE_NOTES[request.phase];
  const showPhase = phaseNote !== undefined && fits(1);
  const effectWidth = Math.min(EFFECT_COLUMNS, width);
  const effectRows = effectWidth >= 80 ? 2 : 3;
  // Where it cannot stay in view it is read after the command.
  const pinEffect = canExplain && fits(1 + effectRows + frame.gap);
  const showHeading = command !== undefined && frame.gap > 0 && fits(1);
  const choiceRows = rows - Number(showMode) - reasonRows - Number(showPhase);

  const ready = typeof explanation === 'object';
  const mayMakeChanges = ready && explanation.mayMakeChanges;
  const effect = ready ? explanation.text : explanation === 'unavailable' ? 'Unavailable' : 'Summarizing…';
  const summarizing = canExplain && !ready && explanation !== 'unavailable';
  const summaryMark = summarizing && effectWidth >= visibleLength(effect) + 2 && <> <ProgressIndicator kind="thinking" role="muted"/></>;
  const warning = mayMakeChanges && <Text {...theme.warning} bold>{CHANGE_WARNING}</Text>;

  useKeys('request', (action, press) => {
    // As in the composer: there is no previous field to return to here.
    if (action === 'previous') onPermissionModeCycle?.();
    else return choices.handle(action, press);
    return true;
  }, !choices.leaving);
  if (choices.leaving) return <DiscardQuestion effect="The request is denied." verb="Deny" onStay={choices.stay} onDiscard={deny}/>;
  return (
    <InteractiveSurface
      indicator={canExplain ? undefined : 'attention'}
      title={visibleLength(title) <= width ? title : tool}
      tone="warning"
      meta={[asker && showControls(asker), ...queueFacts(queueLength)]}
      head={<>
        {target && <Text bold wrap="truncate-start">{targetLabel}</Text>}
        {reasonRows > 0 && <Text {...(command && theme.muted)}>{selectorText(reason, width, reasonRows)}</Text>}
        {showPhase && <Text {...theme.warning} wrap="truncate-end">{phaseNote}</Text>}
        {showMode && <Text {...theme.muted}>{MODE_NOTE}</Text>}
      </>}
      heading={showHeading ? scrolled => (
        <Text bold wrap="truncate-end">{scrolled ? showControls(command).split('\n')[0] : 'Command'}</Text>
      ) : undefined}
      choices={<>
        {pinEffect && (
          <Box flexDirection="column" marginBottom={frame.gap}>
            <Text wrap="truncate-end"><Text bold>{EFFECT}</Text>{warning && <>{SEPARATOR}{warning}</>}</Text>
            <Box height={effectRows}><Text {...(!ready && theme.muted)}>{selectorText(effect, effectWidth, effectRows)}{summaryMark}</Text></Box>
          </Box>
        )}
        <RequestChoices state={choices} rows={choiceRows}/>
      </>}
      dimmed={!armed}
      hints={footerHints('request', {
        move: true,
        enter: choices.verb,
        // The mode has no other place on screen while this is open.
        keys: [hint('request', 'previous', `mode (${PERMISSION_MODE_LABELS[permissionMode]})`)],
        leave: choices.hasBack ? 'back' : 'deny',
      })}
    >
      {reason && !reasonRows && <Text {...theme.warning}>{reason}</Text>}
      {command !== undefined && <Command command={command} width={width}/>}
      {settings && <Box paddingLeft={command !== undefined ? 2 : 0}><Text {...theme.muted}>{settings}</Text></Box>}
      {details && <TextLines text={details} width={width} preserveWhitespace/>}
      {request.change && <ReportBodyView body={{ diffs: request.change }} config={config} width={width} named={namesFile}/>}
      {canExplain && !pinEffect && (
        <Text {...(!ready && theme.muted)}>{warning || EFFECT}{SEPARATOR}{effect}{summaryMark}</Text>
      )}
    </InteractiveSurface>
  );
}
