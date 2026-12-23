/** Compact permission mode, independent of the editor. */
import React from 'react';
import { Box, Text } from 'ink';
import type { PermissionMode } from '../../security/PermissionMode.js';
import { useInnerWidth } from '../hooks/useInnerWidth.js';
import { usePermissionSnapshot } from '../hooks/usePermissionPolicy.js';
import { permissionModeLabel } from '../utils/permissionPresentation.js';
import { Clickable } from './Clickable.js';
import { hint, hintText } from '../keys/KeyHints.js';
import { useKeyGuard } from '../keys/KeyRouter.js';
import { useTheme } from '../theme/ThemeProvider.js';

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
  const theme = useTheme();
  const snapshot = usePermissionSnapshot(requestedMode);
  // Ahead of the editor, which may have a use for Tab.
  useKeyGuard('composer', action => {
    if (action !== 'mode') return false;
    onCycle();
    return true;
  });
  const unrestricted = snapshot.effectiveMode === 'allow-all';
  return (
    <Box flexDirection="column" paddingLeft={1}>
      <Box justifyContent="space-between" columnGap={2}>
        <Clickable onPress={onCycle} flexShrink={0} maxWidth={Math.max(1, width - 1)}>
          <Text wrap="truncate-end" {...(unrestricted && theme.danger)}>
            <Text bold={unrestricted}>{permissionModeLabel(snapshot.requestedMode)}</Text>
            {snapshot.requestedMode !== snapshot.effectiveMode && ' → ' + permissionModeLabel(snapshot.effectiveMode)}
            {width >= 48 && <Text dimColor> · {hintText(hint('composer', 'mode'))}</Text>}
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
