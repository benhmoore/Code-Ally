/** Inspect the complete proposed operation and its reason before answering. */
import React, { useMemo, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { PermissionChoice, SensitivityTier } from '@agent/TrustManager.js';
import type { PermissionDecision, PermissionPhase } from '../../types/index.js';
import type { PermissionMode } from '../../security/PermissionMode.js';
import type { ModelClient } from '../../llm/ModelClient.js';
import { SyntaxHighlighter } from '@services/SyntaxHighlighter.js';
import { SelectionIndicator } from './SelectionIndicator.js';
import { KeyboardHintFooter } from './KeyboardHintFooter.js';
import { UI_COLORS } from '../constants/colors.js';
import { UI_SYMBOLS } from '@config/uiSymbols.js';
import { TextInput } from './TextInput.js';
import { InteractiveSurface } from './InteractiveSurface.js';
import { Clickable } from './Clickable.js';
import { useContentWidth } from '../hooks/useContentWidth.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { useCommandExplanation } from '../hooks/useCommandExplanation.js';
import { isInstructOption } from '../hooks/useModalActivation.js';
import { commandSummary, visiblePermissionText } from '../utils/permissionPresentation.js';
import { stripAnsi, truncateAnsiToWidth, visibleLength, wrapAnsiText } from '@utils/terminalText.js';

export interface PermissionRequest {
  requestId?: string;
  toolName: string;
  path?: string;
  command?: string;
  arguments?: Record<string, unknown>;
  sensitivity: SensitivityTier;
  options: PermissionChoice[];
  decisionReason?: string;
  /** Set once the agent has been told the user has not answered. */
  phase?: PermissionPhase;
  explanation?: PermissionDecision['explanation'];
}

export interface PermissionPromptProps {
  request: PermissionRequest;
  modelClient?: ModelClient;
  selectedIndex: number;
  visible?: boolean;
  permissionMode?: PermissionMode;
  requestedPermissionMode?: PermissionMode;
  instructText: string;
  onInstructTextChange: (text: string) => void;
  cursorPosition?: number;
  onCursorChange?: (position: number) => void;
  queueLength?: number;
  onOptionPress?: (index: number) => void;
}

const PHASE_NOTES: Partial<Record<PermissionPhase, string>> = {
  reconsidering: 'Ally is looking for another way.',
};
const CHANGE_WARNING = 'May make changes';

function operationDetails(request: PermissionRequest, hasCommand: boolean): { settings: string; details: string } {
  const args = request.arguments ?? {};
  const settings: string[] = [];
  const details: string[] = [];
  if (typeof args.working_dir === 'string') {
    (hasCommand ? settings : details).push(`In: ${visiblePermissionText(args.working_dir)}`);
  }
  for (const [key, value] of Object.entries(args)) {
    if ((key === 'command' && hasCommand) || (key === 'working_dir' && typeof value === 'string')) continue;
    if (key === 'file_path' && value === request.path) continue;
    if (hasCommand && request.toolName === 'bash') {
      if (key === 'timeout' && typeof value === 'number') {
        settings.push(`Wait: ${value === -1 ? 'unlimited' : `${value}s`}`);
        continue;
      }
      if (key === 'output_mode' && typeof value === 'string') {
        settings.push(`Output: ${visiblePermissionText(value)}`);
        continue;
      }
    }
    const label = key.replace(/_/g, ' ').replace(/^./, character => character.toUpperCase());
    const text = typeof value === 'string' ? value
      // Each file's patch reads as a diff, not as an escaped string.
      : key === 'files' && request.toolName === 'apply-patch' && Array.isArray(value)
        ? value.map(file => `\n${file?.file_path}\n${file?.patch}`).join('\n')
        : JSON.stringify(value, null, 2);
    details.push(`${visiblePermissionText(label)}: ${visiblePermissionText(text ?? String(value))}`);
  }
  return { settings: settings.join('  ·  '), details: details.join('\n') };
}

export function PermissionPrompt({
  request,
  modelClient,
  selectedIndex,
  visible = true,
  permissionMode = 'manual',
  requestedPermissionMode = permissionMode,
  instructText,
  onInstructTextChange,
  cursorPosition = 0,
  onCursorChange = () => {},
  queueLength,
  onOptionPress,
}: PermissionPromptProps) {
  const admission = useRef({ request, id: request.requestId, mode: requestedPermissionMode });
  if (request.requestId ? admission.current.id !== request.requestId : admission.current.request !== request) {
    admission.current = { request, id: request.requestId, mode: requestedPermissionMode };
  }
  const modeChanged = admission.current.mode !== requestedPermissionMode;
  const width = Math.max(1, useContentWidth() - 2);
  const rows = useTerminalRows();
  const args = request.arguments;
  const command = request.command ?? (typeof args?.command === 'string' ? args.command : undefined);
  const workingDirectory = typeof args?.working_dir === 'string' ? args.working_dir : undefined;
  const explanationModel = visible && !request.explanation && request.toolName === 'bash' ? modelClient : undefined;
  const canExplain = Boolean((request.explanation && request.explanation !== 'unavailable') || (explanationModel && request.requestId && command));
  const manualExplanation = useCommandExplanation(explanationModel, request.requestId, command, workingDirectory);
  const explanation = typeof request.explanation === 'object'
    ? { ...request.explanation, text: commandSummary(request.explanation) ?? 'Unavailable' }
    : request.explanation ?? manualExplanation;
  const gutter = width >= 4 ? '│ ' : '';
  const commandWidth = width - gutter.length;
  const commandLines = useMemo(
    () => command ? wrapAnsiText(visiblePermissionText(command), commandWidth, { preserveWhitespace: true }) : [],
    [command, commandWidth]
  );
  const target = request.path && visiblePermissionText(request.path).replace(/\n/g, '\\n').replace(/\t/g, '\\t');
  // The pinned suffix identifies long paths at a glance. Keep the full path
  // inspectable before the arguments when it doesn't fit on a single line.
  const inspectTarget = Boolean(target && visibleLength(target) > width);
  const targetLabel = inspectTarget ? target?.split(/[\\/]/).filter(Boolean).at(-1) || target : target;
  const { settingLines, detailLines } = useMemo(() => {
    const { settings, details } = operationDetails(request, Boolean(command));
    return {
      settingLines: settings ? wrapAnsiText(settings, commandWidth, { preserveWhitespace: true }) : [],
      detailLines: [
        ...(target && inspectTarget ? wrapAnsiText(target, width, { preserveWhitespace: true }) : []),
        ...(details || (!command && !target)
          ? wrapAnsiText(details || visiblePermissionText(request.toolName), width, { preserveWhitespace: true })
          : []),
      ],
    };
  }, [request, command, width, commandWidth, target, inspectTarget]);

  // Reserve the status and Ink newline first. Keep the decision and target
  // visible before spending additional rows on context or decoration.
  const compact = rows < 18 || width < 60;
  const hideDivider = rows < 11;
  const phaseNote = request.phase && PHASE_NOTES[request.phase];
  const modeNote = 'Approve or deny this request. The new mode applies next.';
  const showHints = rows >= 8;
  const showHeading = rows >= 9 && (Boolean(command) || detailLines.length > 1 || canExplain);
  const chrome = 2 + Number(!hideDivider) + 1 + (showHints ? (compact ? 1 : 2) : 0)
    + Number(showHeading) + Number(Boolean(target));
  const selectedOnly = rows - chrome <= request.options.length;
  const choices = selectedOnly ? 1 : request.options.length;
  let contentRows = rows - chrome - choices;
  const modeRows = modeChanged ? wrapAnsiText(modeNote, width).length : 0;
  const showMode = modeChanged && contentRows > modeRows;
  if (showMode) contentRows -= modeRows;
  const showReason = Boolean(request.decisionReason) && contentRows > 1;
  if (showReason) contentRows--;
  const showPhase = phaseNote && contentRows > 1;
  if (showPhase) contentRows--;
  const sectionGap = contentRows >= 8 ? 1 : 0;
  const availableRows = Math.max(1, contentRows - 3 * sectionGap);
  const explanationWidth = Math.min(88, width);
  const explanationBodyRows = explanationWidth >= 80 ? 2 : 3;
  const explanationRows = 1 + explanationBodyRows;
  const pinExplanation = canExplain && explanationRows <= availableRows - 2;
  const explanationReady = typeof explanation === 'object';
  const mayMakeChanges = explanationReady && explanation.mayMakeChanges;
  const explanationText = explanationReady ? explanation.text : explanation === 'unavailable' ? 'Unavailable' : 'Summarizing…';
  const explanationLines = wrapAnsiText(explanationText, explanationWidth);
  const explanationBody = explanationLines.slice(0, explanationBodyRows);
  if (explanationLines.length > explanationBodyRows) {
    const last = explanationBodyRows - 1;
    explanationBody[last] = truncateAnsiToWidth(`${explanationBody[last]}…`, explanationWidth, '…');
  }
  const pagedExplanation = canExplain && !pinExplanation
    ? wrapAnsiText(`${mayMakeChanges ? CHANGE_WARNING : 'Likely effect'} · ${explanationText}`, width, { preserveWhitespace: true })
    : [];
  const explanationStart = commandLines.length + settingLines.length + detailLines.length;
  const lines = [...commandLines, ...settingLines, ...detailLines, ...pagedExplanation];
  // Anchor inspection to the source character, independent of soft wraps.
  // Preserve blank hard lines as a single position. A resize never mutates
  // the anchor, so a round trip also restores the original page.
  const requestIdentity = request.requestId ?? request;
  const [anchor, setAnchor] = useState({ requestIdentity, position: 0 });
  let position = 0;
  const positions = lines.map((line, index) => {
    // Account for the unwrapped path even when it fits in the pinned row.
    if (target && !inspectTarget && index === commandLines.length + settingLines.length) {
      position += target.length;
    }
    const start = position;
    position += Math.max(1, line.length);
    return start;
  });
  const previewRows = Math.min(7, availableRows - (pinExplanation ? explanationRows : 0));
  const maximum = Math.max(0, lines.length - previewRows);
  const pageStart = (current: typeof anchor) => current.requestIdentity === requestIdentity
    ? Math.min(maximum, Math.max(0, positions.findLastIndex(value => value <= current.position)))
    : 0;
  const start = pageStart(anchor);
  useInput((_input, key) => {
    if (!visible || key.eventType === 'release') return;
    if (!key.pageUp && !key.pageDown) return;
    setAnchor(current => {
      const next = Math.max(0, Math.min(maximum, pageStart(current) + (key.pageUp ? -previewRows : previewRows)));
      return { requestIdentity, position: positions[next] ?? 0 };
    });
  });
  if (!visible) return null;
  const selected = Math.max(0, Math.min(request.options.length - 1, selectedIndex));
  return (
    <InteractiveSurface
      hideDivider={hideDivider}
      title={`Permission · ${visiblePermissionText(request.toolName)}`}
      tone={UI_COLORS.PRIMARY}
      meta={queueLength && queueLength > 1 ? `${queueLength} pending · Tab next` : undefined}
      footer={showHints && (compact
        ? <Text dimColor wrap="truncate-end">↑↓ · enter confirm · esc deny</Text>
        : <KeyboardHintFooter action="confirm" cancelText="deny" permissionMode={permissionMode} />)}
    >
      {target && <Text bold wrap="truncate-start">{targetLabel}</Text>}
      {showReason && <Text dimColor={Boolean(command)} wrap="truncate-end">
        {visiblePermissionText(request.decisionReason ?? '').replace(/\s+/g, ' ')}
      </Text>}
      {showPhase && <Text color={UI_COLORS.WARNING} wrap="truncate-end">{phaseNote}</Text>}
      {showMode && <Text dimColor>{modeNote}</Text>}
      <Box flexDirection="column" marginTop={sectionGap}>
        {showHeading && (command || maximum > 0) && (
          <Text wrap="truncate-end">
            {maximum > 0 && <Text dimColor>PgUp/PgDn · </Text>}
            <Text bold>{command && start > 0 ? commandLines[0] : command ? 'Command' : 'Details'}</Text>
            {maximum > 0 && <Text dimColor> · {start + 1}–{Math.min(lines.length, start + previewRows)}/{lines.length}</Text>}
          </Text>
        )}
        <Box flexDirection="column" height={canExplain && !pinExplanation ? previewRows : undefined}>
          {lines.slice(start, start + previewRows).map((line, index) => {
            const lineIndex = start + index;
            if (lineIndex < commandLines.length) {
              const highlighted = SyntaxHighlighter.getInstance().highlight(line, { language: 'bash' });
              return (
                <Text key={lineIndex}>
                  <Text dimColor>{gutter}</Text>
                  {stripAnsi(highlighted) === line ? highlighted : line}
                </Text>
              );
            }
            if (lineIndex < commandLines.length + settingLines.length) {
              return <Text key={lineIndex} dimColor>{' '.repeat(gutter.length)}{line}</Text>;
            }
            return (
              <Text key={lineIndex} dimColor={lineIndex >= explanationStart && !explanationReady}>
                {lineIndex === explanationStart && mayMakeChanges && line.startsWith(CHANGE_WARNING)
                  ? <><Text bold color={UI_COLORS.WARNING}>{CHANGE_WARNING}</Text>{line.slice(CHANGE_WARNING.length)}</>
                  : line}
              </Text>
            );
          })}
        </Box>
      </Box>
      {pinExplanation && (
        <Box flexDirection="column" marginTop={sectionGap}>
          <Text wrap="truncate-end">
            <Text bold>Likely effect</Text>
            {mayMakeChanges && <Text bold color={UI_COLORS.WARNING}> · {CHANGE_WARNING}</Text>}
          </Text>
          <Box height={explanationBodyRows} flexDirection="column">
            <Text dimColor={!explanationReady}>{explanationBody.join('\n')}</Text>
          </Box>
        </Box>
      )}
      <Box flexDirection="column" marginTop={sectionGap}>
        {request.options.map((option, index) => (
          (!selectedOnly || index === selected) && <Clickable key={option} flexDirection="row" onPress={onOptionPress && (() => onOptionPress(index))}>
            {isInstructOption(option) && index === selected ? (
              <>
                <Text color={UI_COLORS.PRIMARY}>{UI_SYMBOLS.NAVIGATION.CHEVRON_RIGHT} </Text>
                <TextInput
                  value={instructText}
                  onValueChange={onInstructTextChange}
                  cursorPosition={cursorPosition}
                  onCursorChange={onCursorChange}
                  onSubmit={() => {}}
                  isActive
                  bordered={false}
                  maxVisibleRows={1}
                  availableWidth={width - 2}
                  placeholder={option}
                />
              </>
            ) : (
              <SelectionIndicator isSelected={index === selected}>
                {truncateAnsiToWidth(option, width - 2, '…')}
              </SelectionIndicator>
            )}
          </Clickable>
        ))}
      </Box>
    </InteractiveSurface>
  );
}
