import { Clickable } from './Clickable.js';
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

const ImageTile: React.FC<{ images: TerminalImages; data: string | undefined; scale?: number; onPress?: () => void }> = ({ images, data, scale = 1, onPress }) => {
  const theme = useTheme();
  const thumbnail = useThumbnail(images, data, scale);
  const height = IMAGE_PREVIEW.ROWS * scale;
  if (thumbnail.status === 'ready') {
    return <Clickable onPress={onPress} width={thumbnail.columns} height={height} flexShrink={0}><Text>{thumbnail.text}</Text></Clickable>;
  }
  return (
    <Clickable onPress={scale > 1 ? onPress : undefined} width={UNAVAILABLE.length} height={height} flexShrink={0}>
      {thumbnail.status === 'failed' && <Text {...theme.muted}>{UNAVAILABLE}</Text>}
    </Clickable>
  );
};

export interface ImageStripProps {
  /** Base64 images; undefined holds the place of one still being read. */
  images: readonly (string | undefined)[];
  /** Further images to count without showing. */
  expandable?: boolean;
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
export const ImageStrip: React.FC<ImageStripProps> = ({ images, expandable = true, hidden = 0, width, paddingLeft = 0, marginTop, marginBottom }) => {
  const [selected, select] = React.useState<string>();
  const scale = Math.min(4, Math.floor((width - paddingLeft) / IMAGE_PREVIEW.MAX_COLUMNS));
  const theme = useTheme();
  const terminalImages = useTerminalImages();
  // Sized for the widest preview, so the selection does not change as images load.
  const fitting = Math.floor((width - paddingLeft - COUNT_COLUMNS) / (IMAGE_PREVIEW.MAX_COLUMNS + GAP));
  if (!terminalImages || fitting < 1 || images.length + hidden === 0) return null;

  const shown = images.slice(0, Math.min(IMAGE_PREVIEW.MAX_PER_ROW, fitting));
  const remaining = images.length - shown.length + hidden;
  const expanded = expandable && scale > 1 && selected && images.includes(selected);
  return (
    <Box paddingLeft={paddingLeft} marginTop={marginTop} marginBottom={marginBottom} gap={GAP} alignItems="flex-end" flexShrink={0}>
      {expanded ? <ImageTile images={terminalImages} data={selected} scale={scale} onPress={() => select(undefined)}/> :
        shown.map((data, index) => <ImageTile key={index} images={terminalImages} data={data} onPress={expandable && scale > 1 ? () => select(data) : undefined}/>)}
      {!expanded && remaining > 0 && (
        <Text {...theme.muted}>{shown.length ? `+${remaining} more` : `+${plural(remaining, 'image')}`}</Text>
      )}
    </Box>
  );
};
