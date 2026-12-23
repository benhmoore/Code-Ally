import React from 'react';
import { Box, Text } from 'ink';
import { IMAGE_PREVIEW } from '@config/constants.js';
import type { TerminalImages } from '@services/TerminalImages.js';
import { useTerminalImages, useThumbnail } from '../contexts/TerminalImagesContext.js';
import { plural } from '@utils/format.js';
import { useTheme } from '../theme/ThemeProvider.js';

const GAP = 1;
/** Room for "+999 more" after the last preview. */
const COUNT_COLUMNS = 10;
const UNAVAILABLE = 'no preview';

const ImageTile: React.FC<{ images: TerminalImages; data: string | undefined }> = ({ images, data }) => {
  const theme = useTheme();
  const thumbnail = useThumbnail(images, data);
  if (thumbnail.status === 'ready') {
    return <Box width={thumbnail.columns} height={IMAGE_PREVIEW.ROWS} flexShrink={0}><Text>{thumbnail.text}</Text></Box>;
  }
  return (
    <Box width={UNAVAILABLE.length} height={IMAGE_PREVIEW.ROWS} flexShrink={0}>
      {thumbnail.status === 'failed' && <Text {...theme.muted}>{UNAVAILABLE}</Text>}
    </Box>
  );
};

export interface ImageStripProps {
  /** Base64 images; undefined holds the place of one still being read. */
  images: readonly (string | undefined)[];
  /** Further images to count without showing. */
  hidden?: number;
  /** Columns available, including `paddingLeft`. */
  width: number;
  paddingLeft?: number;
  marginTop?: number;
  marginBottom?: number;
}

/**
 * One row of image previews, with a count of any that do not fit.
 * Renders nothing in terminals that cannot draw images.
 */
export const ImageStrip: React.FC<ImageStripProps> = ({ images, hidden = 0, width, paddingLeft = 0, marginTop, marginBottom }) => {
  const theme = useTheme();
  const terminalImages = useTerminalImages();
  // Sized for the widest preview, so the selection does not change as images load.
  const fitting = Math.floor((width - paddingLeft - COUNT_COLUMNS) / (IMAGE_PREVIEW.MAX_COLUMNS + GAP));
  if (!terminalImages || fitting < 1 || images.length + hidden === 0) return null;

  const shown = images.slice(0, Math.min(IMAGE_PREVIEW.MAX_PER_ROW, fitting));
  const remaining = images.length - shown.length + hidden;
  return (
    <Box paddingLeft={paddingLeft} marginTop={marginTop} marginBottom={marginBottom} gap={GAP} alignItems="flex-end" flexShrink={0}>
      {shown.map((data, index) => <ImageTile key={index} images={terminalImages} data={data}/>)}
      {remaining > 0 && (
        <Text {...theme.muted}>{shown.length ? `+${remaining} more` : `+${plural(remaining, 'image')}`}</Text>
      )}
    </Box>
  );
};
