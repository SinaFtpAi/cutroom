import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutwrightError, finding } from '@cutwright/core';
import type { Asset, NodeContext, NodeKind } from '@cutwright/core';
import {
  lintManifestSemantics,
  loadBlockManifest,
  parseBlockName,
  validateCueVariables,
} from '@cutwright/graphics';
import { run } from '@cutwright/media';
import { captureStills } from '@cutwright/qa';
import type { BlockManifest } from '@cutwright/schema';
import { z } from 'zod';

import { processFailure } from './internal/bridge-helpers.js';
import { hashFileSha256 } from './internal/media-helpers.js';

/**
 * The `cover` node kind (task P6.07, feature F-56): builds one cover PNG
 * from a chosen video frame and a cover block under `blocks/covers/`.
 * The chosen frame is extracted with the shared stills extractor, copied
 * beside a temp project holding the resolved cover block, and rendered
 * by the pinned HyperFrames snapshot at the block's midpoint. Variables
 * come from the block manifest defaults merged with the node's `vars`
 * overrides; the selected frame always supplies the block's `background`
 * variable.
 *
 * The cover layout lives in the block (`blocks/covers/title/`), never in
 * this node, so a preset can choose any cover block by name. Output is
 * staged under `tmpDir` and published atomically to `rendersDir` when
 * given, with the PNG signature verified before any file is renamed into
 * a final name (C4). All child work runs under the node's memory cap
 * (C9).
 *
 * File-size reason (quality section 1): block resolution, variable
 * validation, snapshot invocation and publication share one cover
 * transaction and finding vocabulary; the long `execute` carries its own
 * reason in its docstring.
 */

/** Memory cap for one cover render, in megabytes (C9). */
export const COVER_MEMORY_MB = 2048;

/** Version of the `cover` node kind. */
const COVER_NODE_VERSION = '1' as const;

/** Default built-in blocks folder at the repository root. */
export const DEFAULT_COVER_BLOCKS_DIR = fileURLToPath(new URL('../../../blocks', import.meta.url));

/** Pinned HyperFrames CLI entry inside `@cutwright/render`. */
const HYPERFRAMES_BIN = fileURLToPath(
  new URL('../../render/node_modules/hyperframes/bin/hyperframes.mjs', import.meta.url),
);

/** PNG signature every rendered cover must start with. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Safe output file-name shape for a cover PNG. */
const COVER_FILE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*\.png$/;

/** Primitive variable values a cover block variable may take. */
const CoverVariableValueSchema = z
  .union([z.string(), z.number(), z.boolean()])
  .describe('A cover block variable value: text, number or boolean.');

/** Params of the `cover` node kind. */
export const CoverParamsSchema = z.strictObject({
  frame: z
    .number()
    .int()
    .nonnegative()
    .describe('Zero-based frame of the video used as the cover background.'),
  block: z
    .string()
    .trim()
    .min(1)
    .default('covers/title')
    .describe('Cover block name under blocks/covers, such as covers/title.'),
  vars: z
    .record(z.string(), CoverVariableValueSchema)
    .default({})
    .describe('Cover block variable overrides; defaults come from the block manifest.'),
  blocksDir: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Blocks root folder; defaults to the checkout blocks folder.'),
  rendersDir: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Folder the final cover PNG is published into, when set.'),
  fileName: z
    .string()
    .trim()
    .regex(COVER_FILE_NAME_PATTERN, 'Cover file name must be a lowercase PNG file name.')
    .default('cover.png')
    .describe('File name used when publishing into rendersDir.'),
});

/** Parsed params of the `cover` node kind. */
export type CoverParams = z.infer<typeof CoverParamsSchema>;

/** One request handed to the HyperFrames snapshot runner. */
export interface CoverSnapshotRequest {
  /** Project folder holding the patched block as its root composition. */
  projectDir: string;
  /** Folder the snapshot writes its still into. */
  outputDir: string;
  /** Cancels the browser snapshot. */
  signal: AbortSignal;
  /** Memory cap in megabytes for the snapshot child. */
  memoryMb: number;
}

/** Runs one HyperFrames snapshot and resolves with the PNG still path. */
export type CoverSnapshotRunner = (request: CoverSnapshotRequest) => Promise<string>;

/** Resolved cover block folder, manifest and composition file. */
export interface ResolvedCoverBlock {
  /** Block name, such as covers/title. */
  name: string;
  /** Absolute block folder. */
  directory: string;
  /** Absolute `block.yaml` path. */
  manifestFile: string;
  /** Absolute composition HTML path. */
  compositionFile: string;
  /** Validated manifest. */
  manifest: BlockManifest;
}

/**
 * Builds one registered cover error.
 *
 * @param code - Registered finding code.
 * @param message - One sentence naming what failed.
 * @param hint - One sentence naming the exact fix.
 * @param data - Machine-readable details.
 * @param cause - Underlying error when wrapping one.
 * @returns The error to throw.
 */
function coverFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
  cause?: unknown,
): CutwrightError {
  const built = finding(code, { message, hint, data });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/** Environment overrides applied to every HyperFrames cover snapshot (C15). */
export const COVER_SNAPSHOT_ENV = {
  PRODUCER_DISABLE_GPU: '1',
  HYPERFRAMES_NO_TELEMETRY: '1',
  DO_NOT_TRACK: '1',
} as const;

/**
 * Builds the child environment for a HyperFrames cover snapshot: inherits
 * the host environment, then forces the GPU and telemetry switches off
 * (C15) so a host value cannot re-enable either.
 *
 * @param hostEnv - Parent environment; defaults to `process.env`.
 * @returns A child environment with the Cutwright overrides applied last.
 */
export function buildCoverSnapshotEnv(
  hostEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(hostEnv)) {
    if (value !== undefined) {
      env[name] = value;
    }
  }
  return { ...env, ...COVER_SNAPSHOT_ENV };
}

/**
 * Default snapshot runner: the pinned HyperFrames CLI under the capped
 * media runner, headless without GPU, telemetry disabled (C15), at the
 * block's 0.5 s midpoint.
 *
 * @param request - Project folder, output folder, signal and cap.
 * @returns Path of the produced PNG still.
 */
const defaultCoverSnapshotRunner: CoverSnapshotRunner = async (request) => {
  await run(
    process.execPath,
    [
      HYPERFRAMES_BIN,
      'snapshot',
      request.projectDir,
      '--at',
      '0.5',
      '--no-end',
      '--keep',
      '-o',
      request.outputDir,
      '--no-browser-gpu',
      '--json',
    ],
    {
      memoryMb: request.memoryMb,
      signal: request.signal,
      env: buildCoverSnapshotEnv(),
    },
  );
  const stillPath = join(request.outputDir, 'at-0.5s.png');
  if (!existsSync(stillPath)) {
    throw coverFailure(
      'CR-E2001',
      `HyperFrames snapshot did not write the cover still at ${stillPath}.`,
      'Run the block snapshot command by hand to see the failure, then fix the cover block or HyperFrames setup.',
      { outputDir: request.outputDir, expectedPath: stillPath },
    );
  }
  return stillPath;
};

/**
 * Resolves one cover block under the blocks root: its name must be
 * `covers/<name>`, its manifest must load and pass the Cutwright semantic
 * rules, and its composition file must exist inside the block folder.
 * Runs past 50 lines because name, schema, semantic and containment
 * checks form one ordered refusal flow with precise hints.
 *
 * @param blocksDir - Blocks root folder.
 * @param blockName - Cover block name, such as covers/title.
 * @returns The resolved block paths and manifest.
 * @throws {CutwrightError} CR-E1104 when the name, manifest or composition
 *   is invalid; CR-E8002 when the block or composition file is missing.
 */
export function resolveCoverBlock(blocksDir: string, blockName: string): ResolvedCoverBlock {
  const parsed = parseBlockName(blockName);
  if (parsed?.segments.length !== 2 || parsed.segments[0] !== 'covers') {
    throw coverFailure(
      'CR-E1104',
      `Cover block '${blockName}' is not a covers/<name> block name.`,
      'Use a cover block such as covers/title from the blocks/covers folder.',
      { block: blockName },
    );
  }
  const directory = resolve(blocksDir, ...parsed.segments);
  const manifestFile = join(directory, 'block.yaml');
  if (!existsSync(manifestFile)) {
    throw coverFailure(
      'CR-E8002',
      `Cover block '${blockName}' was not found under ${blocksDir}.`,
      `Add a block at blocks/${blockName}/block.yaml or choose an existing cover block name.`,
      { block: blockName, blocksDir, manifestFile },
    );
  }
  const loaded = loadBlockManifest(manifestFile, {});
  if (!loaded.ok) {
    const first = loaded.findings[0];
    throw first === undefined
      ? coverFailure(
          'CR-E1104',
          `Cover block manifest could not be loaded: ${manifestFile}.`,
          'Fix the block manifest, then run the cover node again.',
          { block: blockName, manifestFile },
        )
      : new CutwrightError(first);
  }
  const semanticFindings = lintManifestSemantics(loaded.manifest, manifestFile, parsed.name);
  const firstSemantic = semanticFindings[0];
  if (firstSemantic !== undefined) {
    throw new CutwrightError(firstSemantic);
  }
  const compositionFile = resolve(directory, loaded.manifest.composition);
  const inside = relative(directory, compositionFile);
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || inside.startsWith(sep)) {
    throw coverFailure(
      'CR-E1104',
      `Cover block '${blockName}' composition escapes its block folder.`,
      `Point composition at an HTML file inside blocks/${blockName}/.`,
      { block: blockName, composition: loaded.manifest.composition },
    );
  }
  if (!existsSync(compositionFile)) {
    throw coverFailure(
      'CR-E8002',
      `Cover block '${blockName}' has no composition file at ${compositionFile}.`,
      `Create ${compositionFile} or fix the composition key in ${manifestFile}.`,
      { block: blockName, manifestFile, compositionFile },
    );
  }
  return {
    name: loaded.manifest.name,
    directory,
    manifestFile,
    compositionFile,
    manifest: loaded.manifest,
  };
}

/**
 * Merges manifest variable defaults with caller overrides, sets the
 * node-owned `background` value before validation (C4), validates the
 * merged values through the graphics cue-variable validator and returns
 * the validated map. Runs past 50 lines because default merging, shared
 * validation and background pinning share one ordered variable resolution.
 *
 * @param manifest - Cover block manifest.
 * @param overrides - Variable values from node params.
 * @returns The final variable map, with `background` set to `background.png`.
 * @throws {CutwrightError} CR-E1104 when a variable is unknown, has the
 *   wrong type, misses a required value, or is not representable as text.
 */
export function resolveCoverVars(
  manifest: BlockManifest,
  overrides: Readonly<Record<string, string | number | boolean>>,
): Record<string, string | number | boolean> {
  const merged: Record<string, unknown> = {};
  for (const variable of manifest.variables) {
    if (Object.hasOwn(variable, 'default') && variable.default !== undefined) {
      merged[variable.id] = variable.default;
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    merged[key] = value;
  }
  // The block's background variable always means the frame extracted by
  // this node. Set it before validation so a required background passes
  // and a caller override is replaced, not validated and then discarded.
  const declaresBackground = manifest.variables.some((variable) => variable.id === 'background');
  if (declaresBackground) {
    merged.background = 'background.png';
  }
  const firstLayer = manifest.layer[0] ?? 'full';
  const findings = validateCueVariables(
    {
      block: manifest.name,
      layer: firstLayer,
      at: { frame: 0 },
      vars: merged,
    },
    manifest,
    0,
  );
  const first = findings[0];
  if (first !== undefined) {
    throw coverFailure(
      'CR-E1104',
      first.message.replace('Cue variable', 'Cover variable'),
      first.hint.replaceAll('cues[0].vars', 'vars'),
      { ...(first.data ?? {}), block: manifest.name },
    );
  }
  const finalVars: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      finalVars[key] = value;
    }
  }
  if (!declaresBackground) {
    // Blocks without a background variable still receive the chosen frame
    // path; adding it before validation would report an unknown variable.
    finalVars.background = 'background.png';
  }
  return finalVars;
}

/**
 * Patches the copied block composition to carry the resolved variables
 * as `window.__CUTWRIGHT__.vars` before the block script runs, escaping `<`
 * so text can never close the script element.
 *
 * @param html - Block composition HTML text.
 * @param vars - Resolved variable values.
 * @returns Patched HTML text.
 */
export function injectCoverVars(
  html: string,
  vars: Readonly<Record<string, string | number | boolean>>,
): string {
  const payload = JSON.stringify(vars).replaceAll('<', '\\u003c');
  const script = `<script>window.__CUTWRIGHT__ = { vars: ${payload} };</script>\n`;
  const headMatch = /<head\b[^>]*>/i.exec(html);
  if (headMatch !== null) {
    const insertAt = headMatch.index + headMatch[0].length;
    return html.slice(0, insertAt) + '\n' + script + html.slice(insertAt);
  }
  return script + html;
}

/**
 * Verifies the rendered cover still starts with the PNG signature.
 *
 * @param filePath - Rendered PNG path.
 * @throws {CutwrightError} CR-E4303 when the file is unreadable or not a PNG.
 */
async function verifyCoverPng(filePath: string): Promise<void> {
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
    throw coverFailure(
      'CR-E4303',
      `Could not read the rendered cover image ${filePath}.`,
      'Check that the cover output folder is writable and has enough free space, then run again.',
      { path: filePath },
      error,
    );
  }
  if (!header.equals(PNG_SIGNATURE)) {
    throw coverFailure(
      'CR-E4303',
      `The rendered cover is not a PNG image: ${filePath}.`,
      'Re-run the cover node so HyperFrames writes a complete PNG still.',
      { path: filePath },
    );
  }
}

/**
 * Creates the `cover` node kind around an injected snapshot runner.
 *
 * @param snapshotRunner - HyperFrames snapshot runner; defaults to the
 *   pinned CLI under the capped media runner.
 * @returns The `cover` node kind.
 */
export function createCoverNode(
  snapshotRunner: CoverSnapshotRunner = defaultCoverSnapshotRunner,
): NodeKind<CoverParams, { cover: 'image' }> {
  return {
    kind: 'cover',
    version: COVER_NODE_VERSION,
    params: CoverParamsSchema,
    inputs: { video: 'video' },
    outputs: { cover: 'image' },
    resources: { heavy: true, memoryMb: COVER_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    /**
     * Runs past 50 lines on purpose: the node-kind interface is this one
     * `execute` method, which validates the block and vars, extracts the
     * frame, stages the temp project, snapshots it, publishes the PNG and
     * stamps the asset in one ordered transaction (constitution C4).
     */
    async execute(ctx: NodeContext<CoverParams>): Promise<Record<'cover', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw processFailure(
          'The cover node has no video input.',
          'Connect the finished video asset to the video input of the cover node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const blocksDir = ctx.params.blocksDir ?? DEFAULT_COVER_BLOCKS_DIR;
      const block = resolveCoverBlock(blocksDir, ctx.params.block);
      const vars = resolveCoverVars(block.manifest, ctx.params.vars);
      const projectDir = join(ctx.tmpDir, 'cover-project');
      const frameDir = join(ctx.tmpDir, 'cover-frame');
      const outputDir = join(ctx.tmpDir, 'cover-out');
      let renderedPath: string;
      try {
        await mkdir(projectDir, { recursive: true });
        await cp(block.directory, projectDir, { recursive: true });
        const stills = await captureStills({
          inputPath: video.path,
          outputDir: frameDir,
          frames: [ctx.params.frame],
          memoryMb: COVER_MEMORY_MB,
          signal: ctx.signal,
        });
        const still = stills[0];
        if (still === undefined) {
          throw coverFailure(
            'CR-E3002',
            `Could not extract frame ${String(ctx.params.frame)} from ${video.path} for the cover.`,
            'Choose a frame inside the video and run the cover node again.',
            { frame: ctx.params.frame, videoPath: video.path },
          );
        }
        await copyFile(still.path, join(projectDir, 'background.png'));
        // HyperFrames snapshots the project root index.html, so read the
        // manifest's composition (for example cover.html) and stage the
        // patched copy under that fixed entry name.
        const compositionRelative = relative(block.directory, block.compositionFile);
        const compositionText = await readFile(join(projectDir, compositionRelative), 'utf8');
        await writeFile(
          join(projectDir, 'index.html'),
          injectCoverVars(compositionText, vars),
          'utf8',
        );
        await mkdir(outputDir, { recursive: true });
      } catch (error) {
        if (error instanceof CutwrightError) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw coverFailure(
          'CR-E4303',
          `Could not prepare the cover project in ${projectDir}: ${detail}`,
          'Check that the node temporary folder is writable and has enough free space, then run again.',
          { projectDir },
          error,
        );
      }
      try {
        renderedPath = await snapshotRunner({
          projectDir,
          outputDir,
          signal: ctx.signal,
          memoryMb: COVER_MEMORY_MB,
        });
      } catch (error) {
        if (error instanceof CutwrightError) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw coverFailure(
          'CR-E2001',
          `Cover snapshot failed for block '${block.name}': ${detail}`,
          'Run the cover block snapshot by hand to see the failure, then fix the block or HyperFrames setup.',
          { block: block.name, projectDir },
          error,
        );
      }
      await verifyCoverPng(renderedPath);
      const stagedPath = join(ctx.tmpDir, 'cover', ctx.params.fileName);
      try {
        await mkdir(join(ctx.tmpDir, 'cover'), { recursive: true });
        await copyFile(renderedPath, stagedPath);
      } catch (error) {
        throw coverFailure(
          'CR-E4303',
          `Could not stage the rendered cover at ${stagedPath}.`,
          'Check that the node temporary folder is writable and has enough free space, then run again.',
          { stagedPath },
          error,
        );
      }
      if (ctx.params.rendersDir !== undefined) {
        const renderPath = join(ctx.params.rendersDir, ctx.params.fileName);
        const tempRenderPath = join(
          ctx.params.rendersDir,
          `.${ctx.params.fileName}.${String(process.pid)}.tmp.png`,
        );
        try {
          await mkdir(ctx.params.rendersDir, { recursive: true });
          await copyFile(stagedPath, tempRenderPath);
          await rename(tempRenderPath, renderPath);
        } catch (error) {
          await rm(tempRenderPath, { force: true }).catch(() => undefined);
          throw coverFailure(
            'CR-E4303',
            `Could not publish the cover to ${renderPath}.`,
            'Check that the renders folder is writable and has enough free space, then run again.',
            { renderPath },
            error,
          );
        }
      }
      let sha256: string;
      let bytes: number;
      try {
        ({ sha256, bytes } = await hashFileSha256(stagedPath));
      } catch (error) {
        throw coverFailure(
          'CR-E4303',
          `Could not read the finished cover image: ${stagedPath}.`,
          'Check that the cover output exists and is readable, then run again.',
          { path: stagedPath },
          error,
        );
      }
      return {
        cover: {
          key: sha256,
          type: 'image',
          path: stagedPath,
          sha256,
          bytes,
          producedBy: {
            node: 'cover',
            kind: 'cover',
            kindVersion: COVER_NODE_VERSION,
            inputs: [video.key],
          },
        },
      };
    },
  };
}

/** The shared `cover` node kind with the real HyperFrames snapshot runner. */
export const coverNode: NodeKind<CoverParams, { cover: 'image' }> = createCoverNode();
