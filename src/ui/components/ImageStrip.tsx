import { Clickable } from './Clickable.js';
import React from 'react';
import { Box, Text } from 'ink';
import { IMAGE_PREVIEW } from '@config/constants.js';
import type { ImageBox, TerminalImages } from '@services/TerminalImages.js';
import { MAX_PLACEHOLDER_CELLS } from '@utils/terminalGraphics.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import { useBottomLayout } from './BottomAlignedLayout.js';
import { useEntryResize } from '../contexts/EntryResizeContext.js';
import { useTerminalImages, useThumbnail } from '../contexts/TerminalImagesContext.js';
import { plural } from '@utils/format.js';
import { useTheme } from '../theme/ThemeProvider.js';

const GAP = 1;
/** Room for "+999 more" after the last preview. */
const COUNT_COLUMNS = 10;
const UNAVAILABLE = 'no preview';
/** Rows of the transcript left free for its pinned prompt and hints around an expanded image. */
const EXPANDED_MARGIN_ROWS = 3;

const ImageTile: React.FC<{ images: TerminalImages; data: string | undefined; box?: ImageBox; onPress?: () => void }> = ({ images, data, box, onPress }) => {
  const theme = useTheme();
  const thumbnail = useThumbnail(images, data, box);
  // Expanding and collapsing replace the tile, and an expanded one grows once it has loaded.
  const height = thumbnail.status === 'ready' ? thumbnail.rows : IMAGE_PREVIEW.ROWS;
  useEntryResize(height);
  if (thumbnail.status === 'ready') {
    return <Clickable onPress={onPress} width={thumbnail.columns} height={thumbnail.rows} flexShrink={0}><Text>{thumbnail.text}</Text></Clickable>;
  }
  return (
    <Clickable onPress={box ? onPress : undefined} width={UNAVAILABLE.length} height={height} flexShrink={0}>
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
  const terminalRows = useTerminalRows();
  const viewportRows = useBottomLayout()?.liveRows ?? terminalRows;
  const box = {
    columns: Math.min(MAX_PLACEHOLDER_CELLS, width - paddingLeft),
    rows: Math.min(MAX_PLACEHOLDER_CELLS, viewportRows - EXPANDED_MARGIN_ROWS),
  };
  const canExpand = expandable && box.columns > IMAGE_PREVIEW.MAX_COLUMNS && box.rows > IMAGE_PREVIEW.ROWS;
  const theme = useTheme();
  const terminalImages = useTerminalImages();
  // Sized for the widest preview, so the selection does not change as images load.
  const fitting = Math.floor((width - paddingLeft - COUNT_COLUMNS) / (IMAGE_PREVIEW.MAX_COLUMNS + GAP));
  if (!terminalImages || fitting < 1 || images.length + hidden === 0) return null;

  const shown = images.slice(0, Math.min(IMAGE_PREVIEW.MAX_PER_ROW, fitting));
  const remaining = images.length - shown.length + hidden;
  const expanded = canExpand && selected && images.includes(selected);
  return (
    <Box paddingLeft={paddingLeft} marginTop={marginTop} marginBottom={marginBottom} gap={GAP} alignItems="flex-end" flexShrink={0}>
      {expanded ? <ImageTile images={terminalImages} data={selected} box={box} onPress={() => select(undefined)}/> :
        shown.map((data, index) => <ImageTile key={index} images={terminalImages} data={data} onPress={canExpand ? () => select(data) : undefined}/>)}
      {!expanded && remaining > 0 && (
        <Text {...theme.muted}>{shown.length ? `+${remaining} more` : `+${plural(remaining, 'image')}`}</Text>
      )}
    </Box>
  );
};
