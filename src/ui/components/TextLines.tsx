/** Text to scroll through. Each line is a block of its own, so the place in it is kept when it wraps differently. */
import React from 'react';
import { Text } from 'ink';
import { wrapAnsiText } from '@utils/terminalText.js';

export const TextLines = React.memo(function TextLines({ text, width, preserveWhitespace = false }: {
  text: string;
  width: number;
  preserveWhitespace?: boolean;
}) {
  // The end of a file is not a line of its own.
  return text.replace(/\n+$/, '').split('\n').map((line, index) => (
    // Ink gives a row without characters no height.
    <Text key={index}>{wrapAnsiText(line, width, { preserveWhitespace }).join('\n') || ' '}</Text>
  ));
});
