import React from 'react';
import { Box, Text } from 'ink';
import { useTheme } from '../theme/ThemeProvider.js';
import type { Notice } from './notices.js';

/** A notice at the right edge of the line it is put on. */
export function NoticeLine({ notice }: { notice: Notice }) {
  const theme = useTheme();
  return (
    <Box flexShrink={1} flexGrow={1} justifyContent="flex-end" paddingRight={1}>
      <Text {...(notice.failed ? theme.danger : theme.info)} wrap="truncate-end">{notice.text}</Text>
    </Box>
  );
}
