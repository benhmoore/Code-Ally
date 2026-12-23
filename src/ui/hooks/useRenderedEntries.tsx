/** The text of entries as they are drawn, for what works on text rather than on the screen: selecting, copying and finding. */
import React, { useContext, useRef, useState } from 'react';
import { Box, renderToString } from 'ink';
import { logger } from '@services/Logger.js';
import { CopyMarksContext, createCopyMarks } from '../contexts/CopyMarksContext.js';
import { TerminalContext, useTerminalDimensions } from '../contexts/TerminalContext.js';
import { TerminalImagesContext } from '../contexts/TerminalImagesContext.js';
import { parseRendered, type RenderedText } from '../utils/textSelection.js';

/** An entry as it is drawn, whether or not it is on screen. Must not run during a React commit. */
export type TextOf<T> = (entry: T) => RenderedText;

export function useRenderedEntries<T extends object>(width: number, renderItem: (entry: T) => React.ReactNode): TextOf<T> {
  const terminal = useTerminalDimensions();
  const images = useContext(TerminalImagesContext);
  const latest = useRef({ width, renderItem, terminal, images });
  latest.current = { width, renderItem, terminal, images };
  const [textOf] = useState((): TextOf<T> => {
    const rendered = new WeakMap<T, { text: RenderedText; width: number; renderItem: unknown }>();
    return entry => {
      const { width, renderItem, terminal, images } = latest.current;
      const known = rendered.get(entry);
      if (known && known.width === width && known.renderItem === renderItem) return known.text;
      let text: RenderedText = { rows: [], indent: 0 };
      try {
        text = parseRendered(renderToString(
          <TerminalContext.Provider value={terminal}>
            <TerminalImagesContext.Provider value={images}>
              <CopyMarksContext.Provider value={createCopyMarks()}>
                <Box width={width} flexDirection="column">{renderItem(entry)}</Box>
              </CopyMarksContext.Provider>
            </TerminalImagesContext.Provider>
          </TerminalContext.Provider>, { columns: width }));
      } catch (error) {
        logger.warn('[TRANSCRIPT] Could not read the text of an entry:', error);
      }
      rendered.set(entry, { text, width, renderItem });
      return text;
    };
  });
  return textOf;
}
