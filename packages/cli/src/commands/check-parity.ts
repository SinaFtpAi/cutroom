import type { Rate } from '@cutwright/core';
import { run } from '@cutwright/media';
import { buildCompositeArgs } from '@cutwright/nodes';

import { CHECK_FFMPEG_MEMORY_MB } from './check-shared.js';

/** Bottom-to-top order of the graphic layer stills in the compositor. */
const PARITY_LAYER_ORDER: readonly string[] = ['wall', 'back', 'full', 'front'];

/**
 * Composites every captured layer still of one frame over a base still
 * through the shared compositor builder (`buildCompositeArgs`), using
 * the persisted matte, so the parity still is the full picture the
 * render path promises instead of one narrow layer page.
 *
 * @param options - Frame stills, base and matte stills, output path, rate and size.
 * @returns Candidate still path, or undefined when a behind layer has no matte still.
 */
export async function compositeParityWithBase(options: {
  layerStills: ReadonlyMap<string, string>;
  baseStillPath: string;
  matteStillPath?: string;
  outputPath: string;
  rate: Rate;
  width: number;
  height: number;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const behindLayer = options.layerStills.has('back') || options.layerStills.has('wall');
  if (behindLayer && options.matteStillPath === undefined) {
    return undefined;
  }
  const wallPath = options.layerStills.get('wall');
  const backPath = options.layerStills.get('back');
  const fullPath = options.layerStills.get('full');
  const frontPath = options.layerStills.get('front');
  const args = buildCompositeArgs({
    basePath: options.baseStillPath,
    ...(options.matteStillPath === undefined ? {} : { mattePath: options.matteStillPath }),
    ...(wallPath === undefined ? {} : { wallPath }),
    ...(backPath === undefined ? {} : { backPath }),
    ...(fullPath === undefined ? {} : { fullPath }),
    ...(frontPath === undefined ? {} : { frontPath }),
    outputPath: options.outputPath,
    matteRanges: options.matteStillPath === undefined ? [] : [{ startFrame: 0, endFrame: 1 }],
    ...(fullPath === undefined ? {} : { fullRanges: [{ startFrame: 0, endFrame: 1 }] }),
    frameCount: 1,
    frameRate: options.rate,
    inputWidth: options.width,
    inputHeight: options.height,
  });
  await run('ffmpeg', args, {
    memoryMb: CHECK_FFMPEG_MEMORY_MB,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  return options.outputPath;
}

/**
 * Composites every captured layer still of one frame over the extracted
 * final frame when no persisted base still exists. Transparent layer
 * areas keep the final frame, so unlisted footage never reads as a
 * parity mismatch.
 *
 * @param options - Final frame still, layer stills and output path.
 * @returns The composited candidate still path.
 */
export async function compositeParityOverFinal(options: {
  finalFramePath: string;
  layerStills: ReadonlyMap<string, string>;
  outputPath: string;
  signal?: AbortSignal;
}): Promise<string> {
  if (options.layerStills.size === 0) {
    return options.finalFramePath;
  }
  const ordered = PARITY_LAYER_ORDER.map((label) => ({
    label,
    path: options.layerStills.get(label),
  })).filter((entry): entry is { label: string; path: string } => entry.path !== undefined);
  if (ordered.length === 0) {
    return options.finalFramePath;
  }
  const args: string[] = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    options.finalFramePath,
  ];
  for (const entry of ordered) {
    args.push('-i', entry.path);
  }
  const chain = ['[0:v]format=rgba[base]'];
  let current = 'base';
  ordered.forEach((entry, index) => {
    const next = `overlay${String(index)}`;
    chain.push(`[${current}][${String(index + 1)}:v]overlay=format=auto:shortest=1[${next}]`);
    current = next;
  });
  args.push(
    '-filter_complex',
    chain.join(';'),
    '-map',
    `[${current}]`,
    '-frames:v',
    '1',
    options.outputPath,
  );
  await run('ffmpeg', args, {
    memoryMb: CHECK_FFMPEG_MEMORY_MB,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  return options.outputPath;
}
