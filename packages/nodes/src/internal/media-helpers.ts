import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

/**
 * Shared media-encoding helpers for the `ingest`, `proxy`, `overlay`,
 * `punch`, `cut-plan`, `voice-clean`, `audio-chain` and `encode-final`
 * node kinds (tasks P2.12, P3.07, P3.08), kept here so the nodes
 * cannot drift apart on the small conventions they share: ffmpeg `-t`
 * values are written to microsecond precision, every encode first
 * writes a pid-stamped temp sibling of its output (same directory, so
 * the rename stays on one filesystem) that is only renamed into
 * place once the output has been verified, and a probed picture's
 * displayed size swaps its coded sides at a quarter-turn rotation.
 */

/** Decimal places of the `-t` value: ffmpeg times are microseconds. */
export const DURATION_DECIMALS = 6;

/**
 * Formats seconds for an ffmpeg trim value at microsecond precision, so
 * every node and CLI command spells trim times alike (fix round, finding
 * 14: this lived as a private copy in `render.ts` and `cut-reel.ts`).
 *
 * @param seconds - Seconds to format.
 * @returns The seconds text.
 */
export function secondsText(seconds: number): string {
  return seconds.toFixed(DURATION_DECIMALS);
}

/**
 * Names the temp sibling a write goes to: same directory (so the
 * rename stays on one filesystem), marked `.tmp` and pid-stamped so
 * parallel encodes cannot share a temp file.
 *
 * @param finalPath - Final output path.
 * @returns The temp path to write first.
 */
export function tempSiblingPath(finalPath: string): string {
  const extension = extname(finalPath);
  const stem = basename(finalPath, extension);
  return join(dirname(finalPath), `${stem}.${String(process.pid)}.tmp${extension}`);
}

/**
 * Streams a file through SHA-256 and stats its byte length without
 * holding the entire file in memory.
 *
 * @param filePath - Path to the file to hash.
 * @param highWaterMark - Optional stream buffer size in bytes.
 * @returns The hex SHA-256 digest and file size in bytes.
 */
export async function hashFileSha256(
  filePath: string,
  highWaterMark = 1024 * 1024,
): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath, { highWaterMark }), hash);
  const { size: bytes } = await stat(filePath);
  return { sha256: hash.digest('hex'), bytes };
}

/**
 * Computes the displayed size of a probed picture: the coded size, or
 * the sides swapped when the display rotation is a quarter turn,
 * because ffmpeg autorotates quarter-turn inputs before any filter
 * runs, so filters see the displayed picture, not the coded one.
 *
 * @param codedWidth - Coded picture width, or null when unknown.
 * @param codedHeight - Coded picture height, or null when unknown.
 * @param rotation - Display rotation in degrees.
 * @returns The displayed size, or null when either side is unknown or
 *   not positive (a corrupt still can probe as a 0x0 picture).
 */
export function displayedSize(
  codedWidth: number | null,
  codedHeight: number | null,
  rotation: number,
): { width: number; height: number } | null {
  if (codedWidth === null || codedHeight === null || codedWidth < 1 || codedHeight < 1) {
    return null;
  }
  const normalized = ((rotation % 360) + 360) % 360;
  return normalized === 90 || normalized === 270
    ? { width: codedHeight, height: codedWidth }
    : { width: codedWidth, height: codedHeight };
}
