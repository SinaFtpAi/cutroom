import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

/**
 * Shared media-encoding helpers for the `ingest` and `proxy` node
 * kinds (task P2.12), kept here so the two nodes cannot drift apart
 * on the small conventions they share: ffmpeg `-t` values are written
 * to microsecond precision, and every encode first writes a
 * pid-stamped temp sibling of its output (same directory, so the
 * rename stays on one filesystem) that is only renamed into place
 * once the output has been verified.
 */

/** Decimal places of the `-t` value: ffmpeg times are microseconds. */
export const DURATION_DECIMALS = 6;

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
