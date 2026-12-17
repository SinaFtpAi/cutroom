import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Asset, NodeContext } from '@cutwright/core';
import { buildTakesDocument, renderTakesYaml } from '@cutwright/takes';
import type { MatchedLine } from '@cutwright/takes';

import { errorDetail, processFailure, stampJsonAsset } from './internal/bridge-helpers.js';
import { tempSiblingPath } from './internal/media-helpers.js';
import { MATCH_TAKES_NODE_VERSION } from './match-takes-params.js';
import type { MatchTakesParams } from './match-takes-params.js';
import { matchInputFailure } from './match-takes-silence.js';

/**
 * Presentation of the generated `edit/takes.yaml` (task P4.01): the
 * reel-specific fields the takepick loader requires, resolved from
 * the node params, and the atomic write of the document. Split from
 * `match-takes.ts` so the node kind stays the thin wiring.
 */

/** Default picker port when the edit does not name one: the takepick
 * README example port. */
const DEFAULT_TAKES_PORT = 8768;

/** Default preview handles in seconds (the takepick loader default). */
const DEFAULT_HANDLES_SECONDS = 0.4;

/** Default whole-line region padding in seconds (the takepick default). */
const DEFAULT_REGION_PAD_SECONDS = 2;

/** Default intro text shown above the lines when the edit names none. */
const DEFAULT_INTRO_TEXT =
  'Pick one take for every line. Takes marked words not timed were found from the audio level; listen before picking them.';

/**
 * The resolved presentation fields of one generated takes file: every
 * value the takepick loader requires, named by the edit itself.
 */
export interface ResolvedPresentation {
  /** Page title and header. */
  title: string;
  /** Browser-draft key, unique per reel. */
  key: string;
  /** Local picker port. */
  port: number;
  /** Footage file shown in the intro (relative to the reel folder). */
  source: string;
  /** Proxy video path (relative to the reel folder). */
  proxy: string;
  /** Transcript or aligned-words path (relative to the reel folder). */
  transcript: string;
  /** Seconds added before and after each take in its preview clip. */
  handles: number;
  /** Seconds around all takes of a line in the whole-line clip. */
  regionPad: number;
  /** Free text shown above the lines. */
  intro: string;
}

/**
 * Resolves the presentation fields of one run. Title, key, source,
 * proxy and transcript name this specific reel and its files, so they
 * are never invented here: an invented key collides across reels in
 * the picker's browser drafts, and an invented source or transcript
 * points the picker at the wrong files. A run without them (today
 * every compiler-shaped run, which passes only `scriptPath` and
 * `takes`) fails fast naming the missing fields, before any bridge
 * work, instead of writing a wrong `takes.yaml` that caching could
 * then serve stale. Port, handles, region padding and intro have
 * loader-true defaults and stay optional.
 *
 * @param params - The node params of the run.
 * @returns The resolved presentation fields.
 * @throws {CutwrightError} `CR-E3701` listing every missing required field.
 */
export function resolvePresentation(params: MatchTakesParams): ResolvedPresentation {
  const { title, key, source, proxy, transcript } = params;
  const missing: string[] = [];
  if (title === undefined) {
    missing.push('title');
  }
  if (key === undefined) {
    missing.push('key');
  }
  if (source === undefined) {
    missing.push('source');
  }
  if (proxy === undefined) {
    missing.push('proxy');
  }
  if (transcript === undefined) {
    missing.push('transcript');
  }
  if (
    title === undefined ||
    key === undefined ||
    source === undefined ||
    proxy === undefined ||
    transcript === undefined
  ) {
    // TODO(#P4.01|lane-a): the compiler passes only scriptPath and takes to this kind (compile.ts `match-takes` wiring, planned single-port chain without the audio edge); fix when lane A wires title, key, source, proxy and transcript (and the script content or its hash, so a script file edited in place cannot serve a stale cached output) through the compiler.
    throw matchInputFailure(
      `The match-takes node is missing presentation fields for takes.yaml: ${missing.join(', ')}.`,
      'Pass title, key, source, proxy and transcript with the match-takes params so the generated takes file names this reel and its files.',
      { missing, reason: 'missing-presentation' },
    );
  }
  return {
    title,
    key,
    port: params.port ?? DEFAULT_TAKES_PORT,
    source,
    proxy,
    transcript,
    handles: params.handles ?? DEFAULT_HANDLES_SECONDS,
    regionPad: params.regionPad ?? DEFAULT_REGION_PAD_SECONDS,
    intro: params.intro ?? DEFAULT_INTRO_TEXT,
  };
}

/**
 * Builds the takes document, writes `takes.yaml` atomically (temp
 * sibling, then rename, so no half-written output survives a failure
 * per constitution C4), and stamps the takes asset. The file stages
 * inside `ctx.tmpDir`, never `ctx.outDir`: the executor owns the
 * output folder and only publishes assets returned from the node's
 * temporary directory.
 *
 * @param ctx - The node context of the run.
 * @param presentation - The resolved presentation fields.
 * @param inputAssetKeys - Keys of the words and audio input assets.
 * @param scoredLines - Lines after bridge scoring.
 * @returns The stamped takes asset.
 */
export async function writeTakesAsset(
  ctx: NodeContext<MatchTakesParams>,
  presentation: ResolvedPresentation,
  inputAssetKeys: readonly string[],
  scoredLines: readonly MatchedLine[],
): Promise<Asset> {
  const document = buildTakesDocument(presentation, scoredLines);
  const yamlText = renderTakesYaml(document);

  const takesPath = join(ctx.tmpDir, 'takes.yaml');
  const tempPath = tempSiblingPath(takesPath);
  try {
    await mkdir(ctx.tmpDir, { recursive: true });
    await writeFile(tempPath, yamlText, 'utf8');
    await rename(tempPath, takesPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw processFailure(
      `Could not write the takes file ${takesPath}.`,
      'Check that the output directory exists, is writable and has enough free space.',
      { path: takesPath, detail: errorDetail(error) },
      error,
    );
  }

  return stampJsonAsset({
    outputPath: takesPath,
    assetType: 'report',
    node: 'match-takes',
    kind: 'match-takes',
    kindVersion: MATCH_TAKES_NODE_VERSION,
    inputs: [...inputAssetKeys],
    outputName: 'takes',
    toolName: 'match-takes',
  });
}
