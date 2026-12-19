/** Compact permission mode, independent of the editor. */
import React from 'react';
import { Box, Text } from 'ink';
import type { PermissionMode } from '../../security/PermissionMode.js';
import { useInnerWidth } from '../hooks/useInnerWidth.js';
import { usePermissionSnapshot } from '../hooks/usePermissionPolicy.js';
import { permissionModeLabel } from '../utils/permissionPresentation.js';
import { Clickable } from './Clickable.js';
import { UI_COLORS } from '../constants/colors.js';

export function PermissionModeStatus({
  requestedMode,
  onCycle,
  children,
}: {
  requestedMode: PermissionMode;
  onCycle: () => void;
  children?: React.ReactNode;
}) {
  const width = useInnerWidth();
  const snapshot = usePermissionSnapshot(requestedMode);
  return (
    <Box flexDirection="column" paddingLeft={1}>
      <Box justifyContent="space-between" columnGap={2}>
        <Clickable onPress={onCycle} flexShrink={0} maxWidth={Math.max(1, width - 1)}>
          <Text wrap="truncate-end" color={snapshot.effectiveMode === 'allow-all' ? UI_COLORS.ERROR : undefined}>
            <Text bold={snapshot.effectiveMode === 'allow-all'}>{permissionModeLabel(snapshot.requestedMode)}</Text>
            {snapshot.requestedMode !== snapshot.effectiveMode && " → " + permissionModeLabel(snapshot.effectiveMode)}
            {width >= 48 && <Text dimColor> · shift+tab</Text>}
          </Text>
        </Clickable>
        {children}
      </Box>
      {snapshot.fallbackReason && (
        <Text dimColor wrap="truncate-end">
          {snapshot.fallbackReason}
        </Text>
      )}
    </Box>
  );
}
