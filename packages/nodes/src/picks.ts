import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { probeMedia } from '@cutroom/media';
import type { Asset, NodeContext, NodeKind } from '@cutroom/core';
import {
  buildPicksManifest,
  parseAlignedWords,
  parseTakesYaml,
  validateChoices,
} from '@cutroom/takes';
import type { TimedWord } from '@cutroom/takes';
import { z } from 'zod';

import { errorDetail, processFailure, stampJsonAsset } from './internal/bridge-helpers.js';
import { tempSiblingPath } from './internal/media-helpers.js';
import { matchInputFailure } from './match-takes-silence.js';

/**
 * The `picks` node kind (task P4.02): the human gate of the reel
 * pipeline. The executor stops at this kind (`humanGate: true`)
 * until the owner has picked takes on the picks page; when the run
 * continues past the gate, `execute` re-validates the saved
 * `edit/choices.json` against `takes.yaml` (the same checks
 * `cutroom picks --read` runs) and stamps it as the run's choices
 * asset, so a stale or hand-broken choices file can never flow into
 * the cut unnoticed.
 *
 * Params follow the compiler's picks wiring (`compile.ts`): the
 * absolute `choicesPath` it resolves from `edit.choices` (default
 * `edit/choices.json`). `takesPath` defaults to the takes asset's
 * file, and `durationSeconds` overrides the proxy probe.
 */

/**
 * Version of the `picks` node kind; part of every cache key and
 * produced asset's provenance. Bumped when the output can change.
 */
export const PICKS_NODE_VERSION = '1' as const;

/** Per-process memory budget of the gate in megabytes (the compiler's picks budget). */
export const PICKS_MEMORY_MB = 256;

/**
 * Params of the `picks` node kind.
 */
export const PicksParamsSchema = z.strictObject({
  /** Absolute path of the saved choices file the owner writes on the page. */
  choicesPath: z.string().trim().min(1),
  /** Takes document to validate against; defaults to the takes input asset. */
  takesPath: z.string().trim().min(1).optional(),
  /** Proxy duration in seconds; probed from the document proxy when absent. */
  durationSeconds: z.number().positive().optional(),
});

/**
 * Parsed params of the `picks` node kind.
 */
export type PicksParams = z.infer<typeof PicksParamsSchema>;

/**
 * Reads the proxy duration in seconds for one proxy file.
 *
 * @param proxyPath - Absolute proxy video path.
 * @param signal - Cancellation signal for the probe.
 * @returns The duration in seconds.
 */
export type PicksDurationProbe = (proxyPath: string, signal: AbortSignal) => Promise<number>;

/**
 * Injectable seams of the `picks` node kind.
 */
export interface PicksNodeDeps {
  /** Proxy duration probe; defaults to ffprobe through `@cutroom/media`. */
  probeDurationSeconds?: PicksDurationProbe;
}

/**
 * The default duration probe: ffprobe through the media package.
 *
 * @param proxyPath - Absolute proxy video path.
 * @param signal - Cancellation signal for the probe.
 * @returns The probed duration in seconds.
 * @throws {CutroomError} `CR-E3002` when the proxy has no duration.
 */
async function probeDurationWithMedia(proxyPath: string, signal: AbortSignal): Promise<number> {
  const probe = await probeMedia(proxyPath, { signal });
  if (probe.durationSeconds === null) {
    throw processFailure(
      `The proxy ${proxyPath} has no readable duration.`,
      'Rebuild the proxy video, then run cutroom picks --read to validate the choices again.',
      { reason: 'proxy-duration-missing', path: proxyPath },
    );
  }
  return probe.durationSeconds;
}

/**
 * Reads the transcript words a takes document names, relative to the
 * reel folder. A missing transcript yields no words: the gate checks
 * times and answers, and the page excerpts are the only consumer of
 * the words, so an absent transcript must not block a saved choice.
 *
 * @param transcriptPath - Absolute transcript path.
 * @returns The timed words, empty when the file is missing or unreadable as JSON.
 */
async function readTranscriptWords(transcriptPath: string): Promise<TimedWord[]> {
  if (!existsSync(transcriptPath)) {
    return [];
  }
  try {
    const text = await readFile(transcriptPath, 'utf8');
    return parseAlignedWords(JSON.parse(text) as unknown);
  } catch {
    return [];
  }
}

/**
 * Creates the `picks` node kind around its injected seams.
 *
 * @param deps - Duration probe override for tests.
 * @returns The `picks` node kind.
 */
export function createPicksNode(
  deps: PicksNodeDeps = {},
): NodeKind<PicksParams, { choices: 'json' }> {
  const probeDurationSeconds = deps.probeDurationSeconds ?? probeDurationWithMedia;
  return {
    kind: 'picks',
    version: PICKS_NODE_VERSION,
    params: PicksParamsSchema,
    inputs: { takes: 'report' },
    outputs: { choices: 'json' },
    resources: { memoryMb: PICKS_MEMORY_MB },
    deterministic: true,
    humanGate: true,
    /**
     * Validates the saved choices and stamps the asset. Runs past
     * the usual helper split on purpose: the node-kind interface is
     * this one `execute` method, which must refuse a missing takes
     * input, an unsaved gate and an invalid choices file, resolve
     * the takes document and its reel-relative files, probe the
     * proxy duration, then validate, write and stamp in one
     * dispatch (the same shape as `match-takes`).
     */
    async execute(ctx: NodeContext<PicksParams>): Promise<Record<'choices', Asset>> {
      const takesAsset = ctx.inputs.takes;
      if (takesAsset === undefined) {
        throw processFailure(
          'The picks node has no takes input.',
          'Connect the takes asset from match-takes to the takes input of the picks node.',
          { reason: 'missing-input', input: 'takes' },
        );
      }
      const choicesPath = ctx.params.choicesPath;
      if (!existsSync(choicesPath)) {
        throw matchInputFailure(
          'No choices are saved yet, so the picks gate is still waiting.',
          'Run cutroom picks --open, pick one take per line and save, then run cutroom picks --read to validate the choices.',
          { reason: 'gate-waiting', choicesPath },
        );
      }
      const takesPath = ctx.params.takesPath ?? takesAsset.path;
      let documentText: string;
      try {
        documentText = await readFile(takesPath, 'utf8');
      } catch (error) {
        throw processFailure(
          `The takes file ${takesPath} could not be read.`,
          'Run the match-takes node again so takes.yaml exists, then validate the choices with cutroom picks --read.',
          { path: takesPath, detail: errorDetail(error) },
          error,
        );
      }
      const document = parseTakesYaml(documentText);
      // The reel folder is the parent of the folder holding takes.yaml
      // (the takepick layout: edit/ inside the reel folder).
      const reelDir = dirname(dirname(takesPath));
      const words = await readTranscriptWords(join(reelDir, document.transcript));
      const durationSeconds =
        ctx.params.durationSeconds ??
        (await probeDurationSeconds(join(reelDir, document.proxy), ctx.signal));
      const manifest = buildPicksManifest(document, words, durationSeconds);

      let choicesText: string;
      try {
        choicesText = await readFile(choicesPath, 'utf8');
      } catch (error) {
        throw processFailure(
          `The choices file ${choicesPath} could not be read.`,
          'Check that the choices file exists and is readable, then run cutroom picks --read.',
          { path: choicesPath, detail: errorDetail(error) },
          error,
        );
      }
      let parsedChoices: unknown;
      try {
        parsedChoices = JSON.parse(choicesText) as unknown;
      } catch (error) {
        throw matchInputFailure(
          `The choices file ${choicesPath} is not valid JSON.`,
          'Save the choices again on the picks page, or fix the JSON, then run cutroom picks --read.',
          { path: choicesPath, detail: errorDetail(error) },
          error,
        );
      }
      // Throws CR-E3701 naming the first field that disagrees with takes.yaml.
      const choices = validateChoices(parsedChoices, manifest);

      const outputPath = join(ctx.outDir, 'choices.json');
      const tempPath = tempSiblingPath(outputPath);
      try {
        await mkdir(ctx.outDir, { recursive: true });
        await writeFile(tempPath, `${JSON.stringify(choices, null, 2)}\n`, 'utf8');
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        throw processFailure(
          `Could not write the choices file ${outputPath}.`,
          'Check that the output directory exists, is writable and has enough free space.',
          { path: outputPath, detail: errorDetail(error) },
          error,
        );
      }
      ctx.log.info(`Validated choices for ${String(manifest.lines.length)} lines.`, {
        choicesPath,
        lines: manifest.lines.length,
      });
      const asset = await stampJsonAsset({
        outputPath,
        assetType: 'json',
        node: 'picks',
        kind: 'picks',
        kindVersion: PICKS_NODE_VERSION,
        inputs: [takesAsset.key],
        outputName: 'choices',
        toolName: 'picks',
      });
      return { choices: asset };
    },
  };
}

/**
 * The `picks` node kind with the real ffprobe duration probe: the
 * shared instance planners and executors register.
 */
export const picksNode: NodeKind<PicksParams, { choices: 'json' }> = createPicksNode();
