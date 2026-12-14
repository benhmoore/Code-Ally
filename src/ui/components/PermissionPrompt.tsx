/** Inspect the complete proposed operation and its reason before answering. */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { PermissionChoice, SensitivityTier } from '@agent/TrustManager.js';
import type { PermissionPhase, PermissionPresentation } from '../../types/index.js';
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
import { visiblePermissionText } from '../utils/permissionPresentation.js';
import { stripAnsi, truncateAnsiToWidth, wrapAnsiText } from '@utils/terminalText.js';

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
  autoApproveAt?: number;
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
  onPresentation?: (requestId: string, presentation: PermissionPresentation) => void;
}

const PHASE_NOTES: Record<PermissionPhase, string> = {
  reconsidering: 'Ally is looking for another way.',
  waiting: 'Ally is waiting on your answer.',
};
const CHANGE_WARNING = 'May make changes';

function operationDetails(request: PermissionRequest, hasCommand: boolean): { settings: string; details: string } {
  const args = request.arguments ?? {};
  const settings: string[] = [];
  const details: string[] = [];
  if (typeof args.working_dir === 'string') {
    (hasCommand ? settings : details).push(`In: ${visiblePermissionText(args.working_dir)}`);
  }
  if (request.path) details.push(`Target: ${visiblePermissionText(request.path)}`);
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
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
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
  onPresentation,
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
  const explanationModel = visible && request.toolName === 'bash' ? modelClient : undefined;
  const canExplain = Boolean(explanationModel && request.requestId && command);
  const explanation = useCommandExplanation(explanationModel, request.requestId, command, workingDirectory);
  const gutter = width >= 4 ? '│ ' : '';
  const commandWidth = width - gutter.length;
  const commandLines = useMemo(
    () => command ? wrapAnsiText(visiblePermissionText(command), commandWidth, { preserveWhitespace: true }) : [],
    [command, commandWidth]
  );
  const { settingLines, detailLines } = useMemo(() => {
    const { settings, details } = operationDetails(request, Boolean(command));
    return {
      settingLines: settings ? wrapAnsiText(settings, commandWidth, { preserveWhitespace: true }) : [],
      detailLines: details || !command
        ? wrapAnsiText(details || request.toolName, width, { preserveWhitespace: true })
        : [],
    };
  }, [request, command, width, commandWidth]);

  // Leave room for the status, prompt headings, choices, and keyboard hints.
  const contentRows = rows - request.options.length - 9 - Number(Boolean(request.phase)) - Number(modeChanged);
  const sectionGap = command && contentRows >= 8 ? 1 : 0;
  const availableRows = Math.max(1, contentRows - 2 * sectionGap);
  const explanationWidth = Math.min(88, width);
  const explanationBodyRows = explanationWidth >= 80 ? 2 : 3;
  const explanationRows = 1 + explanationBodyRows + sectionGap;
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
    ? wrapAnsiText(`${mayMakeChanges ? CHANGE_WARNING : 'Likely effect'} · ${explanationText}`, width)
    : [];
  const explanationStart = commandLines.length + settingLines.length + detailLines.length;
  const lines = [...commandLines, ...settingLines, ...detailLines, ...pagedExplanation];
  const [offset, setOffset] = useState(0);
  const previewRows = Math.min(7, availableRows - (pinExplanation ? explanationRows : 0));
  const maximum = Math.max(0, lines.length - previewRows);
  const start = Math.min(offset, maximum);
  const requestIdentity = request.requestId ?? request;
  useEffect(() => {
    setOffset(0);
  }, [requestIdentity]);
  const requestId = request.requestId;
  const canPresentCountdown = visible && width >= 28 && rows >= request.options.length + 9;
  useEffect(() => {
    if (!canPresentCountdown || !requestId || !onPresentation) return;
    onPresentation(requestId, 'visible');
    return () => onPresentation(requestId, 'hidden');
  }, [canPresentCountdown, requestId, onPresentation]);
  const deadline = modeChanged ? undefined : request.autoApproveAt;
  const [, updateCountdown] = useState(0);
  useEffect(() => {
    if (deadline === undefined) return;
    const timer = setInterval(() => updateCountdown(tick => tick + 1), 200);
    return () => clearInterval(timer);
  }, [deadline]);
  const seconds = deadline === undefined ? undefined : Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  useInput((_input, key) => {
    if (!visible || key.eventType === 'release') return;
    if (requestId) onPresentation?.(requestId, 'interacted');
    if (key.pageUp) setOffset(current => Math.max(0, Math.min(current, maximum) - previewRows));
    if (key.pageDown) setOffset(current => Math.min(maximum, current + previewRows));
  });
  if (!visible) return null;
  const selected = Math.max(0, Math.min(request.options.length - 1, selectedIndex));
  return (
    <InteractiveSurface
      title={`Permission · ${request.toolName}`}
      tone={UI_COLORS.PRIMARY}
      meta={queueLength && queueLength > 1 ? `${queueLength} pending` : undefined}
      footer={<KeyboardHintFooter action="confirm" cancelText="deny" permissionMode={permissionMode} />}
    >
      <Text dimColor={Boolean(command)} wrap="truncate-end">
        {visiblePermissionText(request.decisionReason || 'This operation needs your approval.').replace(/\s+/g, ' ')}
      </Text>
      {request.phase && <Text color={UI_COLORS.WARNING}>{PHASE_NOTES[request.phase]}</Text>}
      {modeChanged && <Text dimColor>Approve or deny this request; the new mode applies next.</Text>}
      <Box flexDirection="column" marginTop={sectionGap}>
        {(command || maximum > 0) && (
          <Text wrap="truncate-end">
            <Text bold>{command ? 'Command' : 'Details'}</Text>
            {maximum > 0 && <Text dimColor> · {start + 1}–{Math.min(lines.length, start + previewRows)}/{lines.length} · PgUp/PgDn</Text>}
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
          <Clickable key={option} flexDirection="row" onPress={onOptionPress && (() => onOptionPress(index))}>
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
                  placeholder={option}
                />
              </>
            ) : (
              <SelectionIndicator isSelected={index === selected}>
                {option}
                {option === PermissionChoice.ALLOW && seconds !== undefined && (
                  <Text color={UI_COLORS.WARNING}> · Auto-allow in {seconds}s</Text>
                )}
              </SelectionIndicator>
            )}
          </Clickable>
        ))}
      </Box>
    </InteractiveSurface>
  );
}
