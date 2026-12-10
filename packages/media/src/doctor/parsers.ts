import { z } from 'zod';

import type { TorchCudaProbe } from './types.js';

/**
 * Pure parsers for doctor probe output (task P2.11): dotted versions,
 * ffmpeg encoder lines, the HyperFrames version line and the torch
 * CUDA probe JSON. Kept free of process and file access so every
 * awkward shape (git snapshots, `libx264rgb`, missing components) is
 * testable without the machine that produced it.
 */

/** First dotted-numeric version in a line of tool output. */
const DOTTED_VERSION = /(\d+\.\d+(?:\.\d+)*)/;

/** Boundary schema for the one-line JSON the torch probe prints. */
const TorchProbeOutputSchema = z.looseObject({
  torchVersion: z.string().min(1),
  cudaAvailable: z.boolean(),
  cudaVersion: z.string().min(1).nullable().optional(),
});

/**
 * Extracts the first dotted-numeric version from tool output, for
 * example `22.22.3` from `v22.22.3` or `0.13.5` from
 * `uv 0.13.5 (x86_64-unknown-linux-gnu)`. Returns null when the text
 * carries no dotted version (an ffmpeg git snapshot, say), which the
 * ffmpeg check treats specially.
 *
 * @param text - Raw first line (or whole output) of a version command.
 * @returns The dotted version, or null when there is none.
 */
export function parseDottedVersion(text: string): string | null {
  const match = DOTTED_VERSION.exec(text);
  return match?.[1] ?? null;
}

/**
 * Compares two dotted versions component by component, missing
 * components counting as 0 (`8.0` equals `8.0.0`). Non-numeric
 * components count as 0, matching `setup.sh` behaviour.
 *
 * @param actual - Observed dotted version.
 * @param minimum - Required dotted version.
 * @returns Negative when actual is older, 0 when equal, positive when newer.
 */
export function compareDottedVersions(actual: string, minimum: string): number {
  const actualParts = actual.split('.');
  const minimumParts = minimum.split('.');
  const length = Math.max(actualParts.length, minimumParts.length);
  for (let index = 0; index < length; index += 1) {
    const actualPart = Number.parseInt(actualParts[index] ?? '0', 10);
    const minimumPart = Number.parseInt(minimumParts[index] ?? '0', 10);
    const difference =
      (Number.isNaN(actualPart) ? 0 : actualPart) - (Number.isNaN(minimumPart) ? 0 : minimumPart);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

/**
 * Tests whether a version found in tool output meets a minimum,
 * tolerating a leading `v` and suffix text by parsing first.
 *
 * @param actualText - Raw version text from a probe.
 * @param minimum - Required dotted version.
 * @returns True when a dotted version was found and is at least the minimum.
 */
export function versionAtLeast(actualText: string, minimum: string): boolean {
  const parsed = parseDottedVersion(actualText);
  return parsed !== null && compareDottedVersions(parsed, minimum) >= 0;
}

/**
 * Parses `ffmpeg -encoders` output into exact encoder names: the
 * second whitespace-separated column of each flag line. Legend and
 * header lines (whose second column is `=` or absent) are skipped, so
 * `libx264rgb` stays a distinct name from `libx264`.
 *
 * @param text - Full stdout of `ffmpeg -encoders`.
 * @returns Encoder names in output order.
 */
export function parseEncoderList(text: string): string[] {
  const encoders: string[] = [];
  for (const line of text.split('\n')) {
    const parts = line
      .trim()
      .split(/\s+/)
      .filter((part) => part.length > 0);
    const flagColumn = parts[0];
    const encoderName = parts[1];
    if (flagColumn === undefined || encoderName === undefined) {
      continue;
    }
    if (!/^[A-Z][A-Za-z.]*$/.test(flagColumn) || encoderName === '=') {
      continue;
    }
    encoders.push(encoderName);
  }
  return encoders;
}

/**
 * Parses the HyperFrames version from `hyperframes --version` output
 * (`0.10.27`, optionally prefixed, for example `hyperframes v0.10.27`).
 *
 * @param text - Raw stdout of the version command.
 * @returns The dotted version, or null when there is none.
 */
export function parseHyperframesVersion(text: string): string | null {
  return parseDottedVersion(text);
}

/**
 * Parses the torch probe's one-line JSON into a {@link TorchCudaProbe}.
 * Any other output (a traceback tail, a uv error, empty text) becomes
 * `probe-failed` with the first non-empty line as the detail, so a
 * broken probe is reported as a warning instead of crashing doctor.
 *
 * @param text - Stdout captured from the mattehq python probe.
 * @returns The parsed probe outcome.
 */
export function parseTorchCudaOutput(text: string): TorchCudaProbe {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text.trim()) as unknown;
  } catch {
    const firstLine = text
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return {
      status: 'probe-failed',
      ...(firstLine === undefined ? {} : { detail: firstLine }),
    };
  }
  const parsed = TorchProbeOutputSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return { status: 'probe-failed', detail: 'torch probe output was not the expected JSON' };
  }
  if (!parsed.data.cudaAvailable) {
    return { status: 'cuda-unavailable', torchVersion: parsed.data.torchVersion };
  }
  return {
    status: 'available',
    torchVersion: parsed.data.torchVersion,
    ...(parsed.data.cudaVersion === null || parsed.data.cudaVersion === undefined
      ? {}
      : { cudaVersion: parsed.data.cudaVersion }),
  };
}
