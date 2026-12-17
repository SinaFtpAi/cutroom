import { z } from 'zod';

import type { Rate } from '@cutwright/core';
import type { Layer } from '@cutwright/schema';

import type { CleanupReport } from './cleanup.js';

/**
 * Transparent layer output kinds: ProRes 4444 MOV, VP9 WebM with
 * alpha, or an RGBA PNG sequence in the spool.
 */
export type LayerRenderFormat = 'prores4444' | 'webm-alpha' | 'png-sequence';

/**
 * The captured outcome of one HyperFrames child run. Failures
 * are data, never throws, so the caller maps each onto its own
 * finding code with the `@hf-diagnostic` line attached.
 */
export interface HyperframesRunOutcome {
  /** Exit code, or null when the child died by signal. */
  exitCode: number | null;
  /** Captured stdout (progress plus `@hf-` machine lines). */
  stdout: string;
  /** Last stderr lines, oldest first. */
  stderrTail: readonly string[];
  /** True when the wall-clock timeout killed the child. */
  timedOut: boolean;
  /** True when the memory cap killed the child. */
  memoryExceeded: boolean;
  /** Killing signal, when the child died by one. */
  signal: string | null;
}

/**
 * Runs one HyperFrames CLI invocation to completion. The seam
 * tests fake; {@link createSystemHyperframesRunner} is the real
 * capped spawn.
 */
export type HyperframesRunner = (
  executable: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs: number;
    memoryMb: number;
  },
) => Promise<HyperframesRunOutcome>;

/**
 * One `@hf-result` machine line from a render, validated at the
 * stdout boundary. Extra upstream fields ride along `passthrough`
 * so a newer pinned CLI cannot break the parse.
 */
export const HfResultLineSchema = z.looseObject({
  version: z.literal(1),
  operation: z.literal('render'),
  motion_blur: z.unknown().optional(),
});
export type HfResultLine = z.infer<typeof HfResultLineSchema>;

/**
 * One `@hf-diagnostic` machine line from a failed render.
 */
export const HfDiagnosticLineSchema = z.looseObject({
  version: z.literal(1),
  operation: z.literal('render'),
  code: z.string().optional(),
  audioFailures: z.array(z.unknown()).optional(),
});
export type HfDiagnosticLine = z.infer<typeof HfDiagnosticLineSchema>;

/**
 * The `@hf-` machine lines parsed from one child's stdout.
 */
export interface HfLines {
  /** `@hf-result` records, in output order. */
  results: HfResultLine[];
  /** `@hf-diagnostic` records, in output order. */
  diagnostics: HfDiagnosticLine[];
}

/**
 * Request for {@link renderLayer}.
 */
export interface LayerRenderRequest {
  /** Materialised layer project folder to render. */
  projectDir: string;
  /** Graphics layer being rendered. */
  layer: Layer;
  /** Output movie path (or spool-relative folder for PNG). */
  outputPath: string;
  /** Bounded spool folder for frames and caches. */
  spoolDir: string;
  /** Total timeline frames the composition holds. */
  totalFrames: number;
  /** Timeline rate. */
  rate: Rate;
  /** Transparent output kind; defaults to ProRes 4444. */
  format?: LayerRenderFormat;
  /** Explicit worker count; absent sizes via hyperframes/api. */
  workers?: number;
  /** Frame range to render; absent renders everything. */
  frameRange?: { startFrame: number; endFrame: number };
  /** Front keyframes to render instead of every frame. */
  frontKeyframes?: readonly number[];
  /** Motion blur: `off` disables; absent keeps authored. */
  motionBlur?: 'on' | 'off';
  /** True forces HDR passthrough. */
  hdr?: boolean;
  /** Byte cap for the spool; defaults to {@link SPOOL_MAX_BYTES}. */
  spoolMaxBytes?: number;
  /** HyperFrames runner seam (tests fake it). */
  runner: HyperframesRunner;
  /** Cancellation signal. */
  signal?: AbortSignal;
  /** Per-invocation wall-clock timeout in milliseconds. */
  timeoutMs?: number;
  /** Memory cap per HyperFrames invocation in megabytes. */
  memoryMb?: number;
}

/**
 * Outcome of {@link renderLayer}: the run record a caller stamps
 * onto its asset and logs.
 */
export interface LayerRenderResult {
  /** Output movie path (or PNG folder for `png-sequence`). */
  outputPath: string;
  /** Layer that rendered. */
  layer: Layer;
  /** Output kind rendered. */
  format: LayerRenderFormat;
  /** Workers the render ran with. */
  workers: number;
  /** Frames in the finished output. */
  framesRendered: number;
  /** Keyframes rendered for the front path, when taken. */
  keyframeCount?: number;
  /** Spool folder the frames passed through. */
  spoolDir: string;
  /** Spool high-water bytes (the task bound is 2 GB). */
  spoolPeakBytes: number;
  /** Cleanup report for this layer's caches. */
  cleanup: CleanupReport;
  /** `@hf-result` machine records from the render. */
  hfResults: HfResultLine[];
  /** `@hf-diagnostic` records (empty on success). */
  hfDiagnostics: HfDiagnosticLine[];
}
