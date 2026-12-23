/** What went wrong, in one place so that every such line looks alike. The glyph says so where there are no colors. */
import React from 'react';
import { Box, Text } from 'ink';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';

/** Columns in front of the text. */
export const ERROR_GUTTER = GLYPHS.failed.length + 1;

export function ErrorText({ children, wrap }: Pick<React.ComponentProps<typeof Text>, 'children' | 'wrap'>) {
  const { danger } = useTheme();
  return (
    <Box>
      <Box width={ERROR_GUTTER} flexShrink={0}><Text {...danger}>{GLYPHS.failed}</Text></Box>
      <Text {...danger} wrap={wrap}>{children}</Text>
    </Box>
  );
}
