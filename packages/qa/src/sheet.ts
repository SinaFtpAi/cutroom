import { existsSync } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutwrightError, finding } from '@cutwright/core';
import { escapeFilterPath, escapeFilterValue, probeMedia, run } from '@cutwright/media';

/**
 * Contact sheets (task P6.07, feature F-55): builds one labelled PNG
 * grid of selected frames from a rendered video under a memory cap,
 * using one FFmpeg decoder and a streamed tile pass (C9). The filter
 * scales and pads each decoded frame to the tile size, burns the
 * source frame number into a label band with `drawtext`, selects only
 * the requested frames, and tiles them into one sheet. No full-size
 * frames are held in Node memory and no per-tile decoder is spawned,
 * so a full-reel sheet stays far below the 2 GB peak RSS limit.
 *
 * The sheet is written to a pid-stamped temp sibling and renamed only
 * after FFmpeg succeeds and the PNG header verifies (C4). All child
 * processes run through `@cutwright/media`'s capped runner.
 *
 * File-size reason (quality section 1): layout constants, argument
 * builder, PNG verification and orchestration share one sheet geometry
 * and finding vocabulary; splitting them would thread the same options
 * through several modules.
 */

/** Default memory cap for one contact sheet render, in megabytes (C9). */
export const CONTACT_SHEET_MEMORY_MB = 1024;

/** Default grid column count. */
export const DEFAULT_SHEET_COLUMNS = 6;

/** Default tile width in pixels. */
export const DEFAULT_SHEET_TILE_WIDTH = 270;

/** Default label band height under each tile, in pixels. */
export const DEFAULT_SHEET_LABEL_HEIGHT = 32;

/** Default label font size in pixels. */
export const DEFAULT_SHEET_FONT_SIZE = 18;

/** Default gap between tiles and around the grid, in pixels. */
export const DEFAULT_SHEET_PADDING = 8;

/** Default sheet background colour in FFmpeg colour syntax. */
export const DEFAULT_SHEET_BACKGROUND = '0x111111';

/** Default label colour in FFmpeg colour syntax. */
export const DEFAULT_SHEET_LABEL_COLOR = 'white';

/**
 * Bundled label font (Vazirmatn Bold, OFL) fetched by `setup.sh` into
 * `assets/fonts/`; resolves from `packages/qa/src/` to the repo root.
 */
export const DEFAULT_SHEET_FONT_FILE = fileURLToPath(
  new URL('../../../assets/fonts/Vazirmatn-Bold.ttf', import.meta.url),
);

/** PNG signature every encoded sheet must start with. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Finding code for invalid option values. */
const INVALID_VALUE_CODE = 'CR-E1104';

/** Finding code for an output file that cannot be written. */
const OUTPUT_IO_CODE = 'CR-E4303';

/** Options passed to one injected sheet render command. */
export interface SheetCommandOptions {
  /** Cancels the FFmpeg child. */
  signal?: AbortSignal | undefined;
  /** Memory cap in megabytes applied to the child. */
  memoryMb: number;
}

/** Runs one contact sheet command to completion. */
export type SheetCommandRunner = (
  command: string,
  args: readonly string[],
  options: SheetCommandOptions,
) => Promise<void>;

/** Options for {@link buildContactSheetArgs}. */
export interface BuildContactSheetArgsOptions {
  /** Source video file. */
  inputPath: string;
  /** PNG output path (the temp path when called from render). */
  outputPath: string;
  /** Unique selected frames in ascending order, at least one. */
  frames: readonly number[];
  /** Grid columns. */
  columns: number;
  /** Tile picture width in pixels. */
  tileWidth: number;
  /** Tile picture height in pixels. */
  tileHeight: number;
  /** Label band height under each tile in pixels. */
  labelHeight: number;
  /** Label font size in pixels. */
  labelFontSize: number;
  /** Gap between tiles and around the grid in pixels. */
  padding: number;
  /** Outer margin around the grid in pixels. */
  margin: number;
  /** Sheet background colour in FFmpeg colour syntax. */
  backgroundColor: string;
  /** Label text colour in FFmpeg colour syntax. */
  labelColor: string;
  /** Font file used by `drawtext`. */
  fontFile: string;
  /** Probed coded width, for the 4K thread cap, or null when unknown. */
  inputWidth?: number | null | undefined;
  /** Probed coded height, for the 4K thread cap, or null when unknown. */
  inputHeight?: number | null | undefined;
}

/** Options for {@link renderContactSheet}. */
export interface ContactSheetOptions {
  /** Source video file. */
  inputPath: string;
  /** Final PNG output path. */
  outputPath: string;
  /** Frames to show; duplicates are dropped and the rest sorted ascending for sheet order. */
  frames: readonly number[];
  /** Grid columns; default {@link DEFAULT_SHEET_COLUMNS}. */
  columns?: number | undefined;
  /** Tile width in pixels; default {@link DEFAULT_SHEET_TILE_WIDTH}. */
  tileWidth?: number | undefined;
  /** Tile height in pixels; defaults to the source aspect at `tileWidth`. */
  tileHeight?: number | undefined;
  /** Label band height in pixels; default {@link DEFAULT_SHEET_LABEL_HEIGHT}. */
  labelHeight?: number | undefined;
  /** Label font size in pixels; default {@link DEFAULT_SHEET_FONT_SIZE}. */
  labelFontSize?: number | undefined;
  /** Gap between tiles and around the grid; default {@link DEFAULT_SHEET_PADDING}. */
  padding?: number | undefined;
  /** Outer margin around the grid; defaults to `padding`. */
  margin?: number | undefined;
  /** Sheet background colour in FFmpeg colour syntax. */
  backgroundColor?: string | undefined;
  /** Label text colour in FFmpeg colour syntax. */
  labelColor?: string | undefined;
  /** Label font file; defaults to {@link DEFAULT_SHEET_FONT_FILE}. */
  fontFile?: string | undefined;
  /** Cancels probing and rendering. */
  signal?: AbortSignal | undefined;
  /** Memory cap in megabytes; defaults to {@link CONTACT_SHEET_MEMORY_MB}. */
  memoryMb?: number | undefined;
  /** Injected render runner for tests; capped FFmpeg by default. */
  runner?: SheetCommandRunner | undefined;
}

/** Result of one rendered contact sheet. */
export interface ContactSheetResult {
  /** Final PNG path written. */
  path: string;
  /** Unique frames shown, in ascending sheet order. */
  frames: readonly number[];
  /** Grid columns. */
  columns: number;
  /** Grid rows (`ceil(frames / columns)`). */
  rows: number;
  /** Tile picture width in pixels. */
  tileWidth: number;
  /** Tile picture height in pixels (label band excluded). */
  tileHeight: number;
  /** Label band height in pixels. */
  labelHeight: number;
  /** Whole sheet width in pixels. */
  width: number;
  /** Whole sheet height in pixels. */
  height: number;
  /** Memory cap the FFmpeg child ran under, in megabytes. */
  memoryMb: number;
}

/** Default runner: the capped media process runner. */
const defaultSheetRunner: SheetCommandRunner = async (command, args, options) => {
  await run(command, args, {
    memoryMb: options.memoryMb,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
};

/**
 * Builds one registered contact sheet error.
 *
 * @param code - Registered finding code.
 * @param message - One sentence naming what failed.
 * @param hint - One sentence naming the exact fix.
 * @param data - Machine-readable details.
 * @param cause - Underlying error when wrapping one.
 * @returns The error to throw.
 */
function sheetFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
  cause?: unknown,
): CutwrightError {
  const built = finding(code, { message, hint, data });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Validates one positive whole option.
 *
 * @param value - Value supplied by the caller.
 * @param label - Option name for messages.
 * @returns The validated value.
 */
function requirePositiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw sheetFailure(
      INVALID_VALUE_CODE,
      `Invalid contact sheet ${label} ${String(value)}: it must be a positive whole number.`,
      `Pass a whole ${label} of at least 1.`,
      { option: label, value },
    );
  }
  return value;
}

/**
 * Validates one non-negative whole option.
 *
 * @param value - Value supplied by the caller.
 * @param label - Option name for messages.
 * @returns The validated value.
 */
function requireNonNegativeInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw sheetFailure(
      INVALID_VALUE_CODE,
      `Invalid contact sheet ${label} ${String(value)}: it must be a whole number at or after 0.`,
      `Pass a whole ${label} of at least 0.`,
      { option: label, value },
    );
  }
  return value;
}

/**
 * Builds the FFmpeg arguments for one contact sheet: one input, one
 * decoder, a streamed scale/pad/drawtext/select/tile filter chain and a
 * single PNG output. Pure: the same options always give the same argv.
 *
 * @param options - Paths, frame list, grid geometry, fonts and 4K dims.
 * @returns FFmpeg arguments in spawn order.
 */
export function buildContactSheetArgs(options: BuildContactSheetArgsOptions): string[] {
  const tileFullHeight = options.tileHeight + options.labelHeight;
  const escapedFont = escapeFilterPath(options.fontFile);
  const escapedBackground = escapeFilterValue(options.backgroundColor, 'sheet background');
  const escapedLabelColor = escapeFilterValue(options.labelColor, 'sheet label colour');
  const frameExpression = options.frames.map((frame) => `eq(n\\,${String(frame)})`).join('+');
  const filter = [
    `scale=${String(options.tileWidth)}:${String(options.tileHeight)}:force_original_aspect_ratio=decrease:flags=lanczos`,
    `pad=${String(options.tileWidth)}:${String(options.tileHeight)}:(ow-iw)/2:(oh-ih)/2:color=${escapedBackground}`,
    `pad=${String(options.tileWidth)}:${String(tileFullHeight)}:0:0:color=${escapedBackground}`,
    `drawtext=fontfile=${escapedFont}:text='f %{n}':fontcolor=${escapedLabelColor}:fontsize=${String(options.labelFontSize)}:x=(w-text_w)/2:y=${String(options.tileHeight)}+(${String(options.labelHeight)}-text_h)/2`,
    `select='${frameExpression}'`,
    `tile=${String(options.columns)}x${String(Math.ceil(options.frames.length / options.columns))}:padding=${String(options.padding)}:margin=${String(options.margin)}:color=${escapedBackground}`,
  ].join(',');
  const fourK =
    (options.inputWidth != null && options.inputWidth >= 3840) ||
    (options.inputHeight != null && options.inputHeight >= 2160);
  const args: string[] = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y'];
  if (fourK) {
    // Decode side of the 4K rule: cap threads before the input.
    args.push('-threads', '2');
  }
  args.push('-i', options.inputPath, '-vf', filter, '-frames:v', '1');
  if (fourK) {
    args.push('-threads', '2');
  }
  args.push(options.outputPath);
  return args;
}

/**
 * Computes the displayed picture size of a probed source, swapping the
 * coded sides for a quarter-turn rotation as FFmpeg does before filters.
 *
 * @param width - Coded width in pixels.
 * @param height - Coded height in pixels.
 * @param rotation - Display rotation in degrees.
 * @returns Displayed width and height.
 */
function displayedDimensions(
  width: number,
  height: number,
  rotation: number,
): { width: number; height: number } {
  const normalised = ((rotation % 360) + 360) % 360;
  return normalised === 90 || normalised === 270
    ? { width: height, height: width }
    : { width, height };
}

/**
 * Checks that a written file exists, is non-empty and starts with the
 * PNG signature, returning its byte size.
 *
 * @param filePath - Output PNG path.
 * @returns Size in bytes.
 * @throws {CutwrightError} CR-E4303 when the file is missing or not a PNG.
 */
async function verifySheetPng(filePath: string): Promise<void> {
  let header: Buffer;
  try {
    const handle = await open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(PNG_SIGNATURE.length);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      header = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw sheetFailure(
      OUTPUT_IO_CODE,
      `Could not read the contact sheet output ${filePath}.`,
      'Check that the output folder is writable and has enough free space, then try again.',
      { path: filePath },
      error,
    );
  }
  if (!header.equals(PNG_SIGNATURE)) {
    throw sheetFailure(
      OUTPUT_IO_CODE,
      `The contact sheet output is not a PNG file: ${filePath}.`,
      'Re-run the contact sheet so FFmpeg writes a complete PNG image.',
      { path: filePath },
    );
  }
}

/**
 * Renders one labelled contact sheet PNG from a rendered video under a
 * memory cap, using one decoder and the streamed tile filter (C9). The
 * source is probed to validate every frame and to derive the tile
 * aspect when `tileHeight` is omitted; the sheet is written atomically.
 * Runs past 50 lines because validation, geometry, capped render and
 * atomic publication share one cleanup path.
 *
 * @param options - Input, output, frames, layout, font, cap and runner.
 * @returns Grid geometry and the final PNG path.
 * @throws {CutwrightError} CR-E3001/CR-E3002 from probing; CR-E1104 for an
 *   invalid option or out-of-range frame; CR-E4303 for write failures;
 *   CR-E3002 when FFmpeg fails.
 */
export async function renderContactSheet(
  options: ContactSheetOptions,
): Promise<ContactSheetResult> {
  if (options.frames.length === 0) {
    throw sheetFailure(
      INVALID_VALUE_CODE,
      'Contact sheet needs at least one frame.',
      'Pass at least one frame number to place in the sheet.',
      { frames: 0 },
    );
  }
  // FFmpeg's select filter emits frames in ascending source order, so the
  // sheet order is unique frames sorted ascending; returning caller order
  // would label the sheet with the wrong frame numbers.
  const uniqueFrames = [...new Set(options.frames)].sort((left, right) => left - right);
  const columns = requirePositiveInteger(options.columns ?? DEFAULT_SHEET_COLUMNS, 'columns');
  const tileWidth = requirePositiveInteger(
    options.tileWidth ?? DEFAULT_SHEET_TILE_WIDTH,
    'tileWidth',
  );
  const labelHeight = requireNonNegativeInteger(
    options.labelHeight ?? DEFAULT_SHEET_LABEL_HEIGHT,
    'labelHeight',
  );
  const labelFontSize = requirePositiveInteger(
    options.labelFontSize ?? DEFAULT_SHEET_FONT_SIZE,
    'labelFontSize',
  );
  const padding = requireNonNegativeInteger(options.padding ?? DEFAULT_SHEET_PADDING, 'padding');
  const margin = requireNonNegativeInteger(options.margin ?? padding, 'margin');
  const memoryMb = options.memoryMb ?? CONTACT_SHEET_MEMORY_MB;
  if (!Number.isFinite(memoryMb) || memoryMb <= 0) {
    throw sheetFailure(
      INVALID_VALUE_CODE,
      `Invalid contact sheet memory cap ${String(memoryMb)} MB: it must be a positive number.`,
      'Pass a positive memory cap in megabytes, for example 1024.',
      { memoryMb },
    );
  }
  const fontFile = options.fontFile ?? DEFAULT_SHEET_FONT_FILE;
  if (!existsSync(fontFile)) {
    throw sheetFailure(
      'CR-E8002',
      `Contact sheet label font file not found: ${fontFile}.`,
      'Run setup.sh to fetch the bundled fonts into assets/fonts, or pass fontFile explicitly.',
      { path: fontFile },
    );
  }
  const probe = await probeMedia(options.inputPath, {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (probe.width === null || probe.height === null || probe.durationFrames < 1) {
    throw sheetFailure(
      'CR-E3002',
      `Media file has no usable video stream for a contact sheet: ${options.inputPath}.`,
      'Check that the file is a complete video file, or re-render it, then try again.',
      { path: options.inputPath },
    );
  }
  const totalFrames = Number(probe.durationFrames);
  for (const frame of uniqueFrames) {
    if (!Number.isInteger(frame) || frame < 0 || frame >= totalFrames) {
      throw sheetFailure(
        INVALID_VALUE_CODE,
        `Contact sheet frame ${String(frame)} is outside the final (${String(totalFrames)} frames).`,
        `Choose whole frames between 0 and ${String(totalFrames - 1)}.`,
        { frame, totalFrames },
      );
    }
  }
  const displayed = displayedDimensions(probe.width, probe.height, probe.rotation);
  const tileHeight =
    options.tileHeight ??
    Math.max(2, Math.round((tileWidth * displayed.height) / displayed.width / 2) * 2);
  requirePositiveInteger(tileHeight, 'tileHeight');
  const rows = Math.ceil(uniqueFrames.length / columns);
  const width = columns * tileWidth + (columns - 1) * padding + 2 * margin;
  const height = rows * (tileHeight + labelHeight) + (rows - 1) * padding + 2 * margin;

  try {
    await mkdir(dirname(options.outputPath), { recursive: true });
  } catch (error) {
    throw sheetFailure(
      OUTPUT_IO_CODE,
      `Could not create the contact sheet folder for ${options.outputPath}.`,
      'Check that the output folder is writable and has enough free space, then try again.',
      { outputPath: options.outputPath },
      error,
    );
  }
  const extension = '.png';
  const stem = options.outputPath.endsWith(extension)
    ? options.outputPath.slice(0, -extension.length)
    : options.outputPath;
  const tempPath = `${stem}.${String(process.pid)}.tmp${extension}`;
  const runner = options.runner ?? defaultSheetRunner;
  const args = buildContactSheetArgs({
    inputPath: options.inputPath,
    outputPath: tempPath,
    frames: uniqueFrames,
    columns,
    tileWidth,
    tileHeight,
    labelHeight,
    labelFontSize,
    padding,
    margin,
    backgroundColor: options.backgroundColor ?? DEFAULT_SHEET_BACKGROUND,
    labelColor: options.labelColor ?? DEFAULT_SHEET_LABEL_COLOR,
    fontFile,
    inputWidth: probe.width,
    inputHeight: probe.height,
  });
  try {
    try {
      await runner('ffmpeg', args, {
        memoryMb,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error) {
      if (error instanceof CutwrightError && error.finding.code === 'CR-E9101') {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw sheetFailure(
        'CR-E3002',
        `Could not render the contact sheet for ${options.inputPath}: ${detail}`,
        'Check that the media is a complete video file and ffmpeg is installed, then try again.',
        { inputPath: options.inputPath, outputPath: options.outputPath },
        error,
      );
    }
    await verifySheetPng(tempPath);
    await rename(tempPath, options.outputPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    if (error instanceof CutwrightError) {
      throw error;
    }
    throw sheetFailure(
      OUTPUT_IO_CODE,
      `Could not write the contact sheet ${options.outputPath}.`,
      'Check that the output folder is writable and has enough free space, then try again.',
      { outputPath: options.outputPath },
      error,
    );
  }
  return {
    path: options.outputPath,
    frames: uniqueFrames,
    columns,
    rows,
    tileWidth,
    tileHeight,
    labelHeight,
    width,
    height,
    memoryMb,
  };
}
