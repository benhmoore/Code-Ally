/**
 * Image utility functions for handling image files in messages
 */

import { promises as fs } from 'fs';
import * as path from 'path';
import sharp, { type Metadata, type OutputInfo } from 'sharp';
import { IMAGE_PREVIEW, IMAGE_PROCESSING } from '@config/constants.js';

/**
 * Supported image file extensions and their MIME types
 */
const IMAGE_EXTENSIONS: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

/**
 * Check if a file path points to a supported image file
 * @param filePath - Path to the file to check
 * @returns True if the file extension matches a supported image format
 */
export function isImageFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext in IMAGE_EXTENSIONS;
}

/**
 * Resize and optimize an image to reduce file size while maintaining quality
 * - Resizes based on IMAGE_PROCESSING.MAX_DIMENSION (maintaining aspect ratio)
 * - Compresses to target IMAGE_PROCESSING.TARGET_SIZE_KB file size
 * - Converts PNG to JPEG if needed for size optimization
 *
 * @param input - Path to the image file, or its contents
 * @returns The optimized image data and its encoded dimensions and format
 */
async function resizeAndOptimizeImage(input: string | Buffer): Promise<{ data: Buffer; info: OutputInfo; source: Metadata }> {
  // Load image and get metadata
  const image = sharp(input);
  const metadata = await image.metadata();

  // Calculate resize dimensions (maintain aspect ratio)
  let width = metadata.width || IMAGE_PROCESSING.MAX_DIMENSION;
  let height = metadata.height || IMAGE_PROCESSING.MAX_DIMENSION;

  if (width > IMAGE_PROCESSING.MAX_DIMENSION || height > IMAGE_PROCESSING.MAX_DIMENSION) {
    if (width > height) {
      height = Math.round((height * IMAGE_PROCESSING.MAX_DIMENSION) / width);
      width = IMAGE_PROCESSING.MAX_DIMENSION;
    } else {
      width = Math.round((width * IMAGE_PROCESSING.MAX_DIMENSION) / height);
      height = IMAGE_PROCESSING.MAX_DIMENSION;
    }
  }

  // Resize image
  let resized = image.resize(width, height, {
    fit: 'inside',
    withoutEnlargement: true,
  });

  // Try different quality settings to get under target size
  // Start with format preference: keep original if JPEG/WebP, otherwise convert to JPEG
  const format = metadata.format === 'jpeg' || metadata.format === 'webp'
    ? metadata.format
    : 'jpeg';

  // Try quality levels from QUALITY_START down to QUALITY_MIN
  for (let quality = IMAGE_PROCESSING.QUALITY_START; quality >= IMAGE_PROCESSING.QUALITY_MIN; quality -= IMAGE_PROCESSING.QUALITY_STEP) {
    let output: { data: Buffer; info: OutputInfo };

    if (format === 'jpeg') {
      output = await resized.jpeg({ quality }).toBuffer({ resolveWithObject: true });
    } else if (format === 'webp') {
      output = await resized.webp({ quality }).toBuffer({ resolveWithObject: true });
    } else {
      output = await resized.toBuffer({ resolveWithObject: true });
    }

    // If under target size, return it
    if (output.data.length <= IMAGE_PROCESSING.TARGET_SIZE_BYTES) {
      return { ...output, source: metadata };
    }

    // Reset for next iteration
    resized = image.resize(width, height, {
      fit: 'inside',
      withoutEnlargement: true,
    });
  }

  // If still too large, return the lowest quality version
  const encoded = format === 'jpeg'
    ? resized.jpeg({ quality: IMAGE_PROCESSING.QUALITY_MIN })
    : format === 'webp'
      ? resized.webp({ quality: IMAGE_PROCESSING.QUALITY_MIN })
      : resized;
  return { ...(await encoded.toBuffer({ resolveWithObject: true })), source: metadata };
}

export interface ModelImage {
  /** Base64-encoded image data, as Message.images carries it. */
  base64: string;
  original: { width?: number; height?: number; format?: string; bytes: number };
  delivered: { width: number; height: number; format: string; bytes: number };
}

/**
 * Convert an image file to a base64-encoded string
 * Automatically resizes and optimizes the image before encoding
 *
 * @param filePath - Path to the image file
 * @returns Base64-encoded string of the optimized image data
 * @throws Error if file doesn't exist, cannot be read, or is not an image
 */
export async function fileToBase64(filePath: string): Promise<string> {
  return (await loadImageForModel(filePath)).base64;
}

/**
 * Load an image for model input: downscale (keeping aspect ratio) and
 * re-encode it to fit IMAGE_PROCESSING limits, reporting both the source and
 * the delivered size so callers can tell the model what it is looking at.
 *
 * @param data - Contents already read from `filePath`, for a file that may be gone
 */
export async function loadImageForModel(filePath: string, data?: Buffer): Promise<ModelImage> {
  // Validate that it's an image file
  if (!isImageFile(filePath)) {
    throw new Error(`File is not a supported image format: ${filePath}`);
  }

  try {
    const { data: encoded, info, source } = await resizeAndOptimizeImage(data ?? filePath);
    return {
      base64: encoded.toString('base64'),
      original: {
        width: source.width,
        height: source.height,
        format: source.format,
        bytes: source.size ?? data?.length ?? (await fs.stat(filePath)).size,
      },
      delivered: { width: info.width, height: info.height, format: info.format, bytes: encoded.length },
    };
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      throw new Error(`Image file not found: ${filePath}`, { cause: error });
    } else if (error.code === 'EACCES') {
      throw new Error(`Permission denied reading image file: ${filePath}`, { cause: error });
    } else {
      throw new Error(`Failed to process image file ${filePath}: ${error.message}`, { cause: error });
    }
  }
}

/** Scale an image to the preview box, keeping its aspect ratio, and frame it. */
export async function renderThumbnail(
  base64: string,
  box: { columns: number; rows: number } = { columns: IMAGE_PREVIEW.MAX_COLUMNS, rows: IMAGE_PREVIEW.ROWS },
): Promise<{ png: Buffer; width: number; height: number }> {
  const { MAX_WIDTH_PX, MAX_COLUMNS, HEIGHT_PX, ROWS, FRAME_PX, FRAME_COLOR } = IMAGE_PREVIEW;
  const { data, info } = await sharp(Buffer.from(base64, 'base64'))
    .resize(Math.round(box.columns * MAX_WIDTH_PX / MAX_COLUMNS) - FRAME_PX * 2,
      Math.round(box.rows * HEIGHT_PX / ROWS) - FRAME_PX * 2, { fit: 'inside' })
    .extend({ top: FRAME_PX, bottom: FRAME_PX, left: FRAME_PX, right: FRAME_PX, background: FRAME_COLOR })
    .png()
    .toBuffer({ resolveWithObject: true });
  return { png: data, width: info.width, height: info.height };
}
