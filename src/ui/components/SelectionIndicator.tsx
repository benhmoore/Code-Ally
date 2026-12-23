/** One row of a list. The selected row has a marker and bold text, so it shows without color. */
import React from 'react';
import { Box, Text } from 'ink';
import { useSurfaceFocus } from '../contexts/SurfaceViewportContext.js';
import { GLYPHS } from '../theme/glyphs.js';
import { useTheme } from '../theme/ThemeProvider.js';

export interface SelectionIndicatorProps {
  isSelected: boolean;
  children: React.ReactNode;
}

export const SelectionIndicator = React.memo(function SelectionIndicator({ isSelected, children }: SelectionIndicatorProps) {
  const theme = useTheme();
  const focusRef = useSurfaceFocus(isSelected);
  return (
    <Box ref={focusRef}>
      <Text>
        <Text {...theme.focus}>{isSelected ? GLYPHS.selected : ' '} </Text>
        <Text bold={isSelected}>{children}</Text>
      </Text>
    </Box>
  );
});
