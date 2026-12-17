import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';

import { CutwrightError, FindingSchema, finding, parsedFindingToFinding } from '@cutwright/core';
import type { Asset, Finding, NodeContext, NodeKind } from '@cutwright/core';
import { z } from 'zod';

import {
  REVIEW_PACK_IO_CODE,
  emptyReviewNotesDocument,
  readReviewNotesDocument,
} from '../../qa/src/review-notes.js';
import type { ReviewNotesDocument } from '../../qa/src/review-notes.js';
import { hashFileSha256 } from './internal/media-helpers.js';

/**
 * Review pack node (task P6.08): packages everything the review page
 * needs into one folder: the final video, the stills, the findings JSON
 * and the review notes JSON, with a manifest returned as the `report`
 * asset. The notes document is the format `@cutwright/qa`'s review notes
 * store writes, so a note saved at a frame travels into the pack with
 * its frame map binding and stale flag intact.
 *
 * The node imports the review-notes helpers from the sibling package by
 * relative path on purpose: P6.06 adds the `@cutwright/qa` workspace
 * dependency to `@cutwright/nodes` in its own change, and this task's
 * files may not touch `package.json`, so the relative source import is
 * the one path that typechecks both before and after that merge.
 *
 * The pack folder is written to `outputDir` (default
 * `<ctx.outDir>/review-pack`, or a caller-supplied durable folder such
 * as `renders/review-pack`), swapped in atomically through a staged
 * sibling folder so an interrupted write never leaves a half pack. The
 * manifest is also written under `ctx.tmpDir` so the executor publishes
 * it as the node's `report` asset; the manifest carries only paths
 * relative to the pack folder, so its bytes stay deterministic across
 * work folders.
 */

/**
 * Memory cap for one review pack run, in megabytes. Copying and hashing
 * files is streaming; the cap matches the compiler's planned 512 MB
 * declaration for the kind.
 */
export const REVIEW_PACK_MEMORY_MB = 512;

/** Version of this node kind; bumped when its output can change. */
const REVIEW_PACK_NODE_VERSION = '1' as const;

/** Image file extensions collected into the pack's `stills/` folder. */
const STILL_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

/** Zod schema for one requested still spec from the preset. */
const StillSpecSchema = z.union([z.string().min(1), z.number().nonnegative()]);

/**
 * Params of the `review-pack` node kind: the compiler's preset review
 * values (`critic`, `stills`), plus optional direct-call fields for the
 * stills folder, findings, notes file and pack destination. Relative
 * `stillsDir` and `notesPath` values resolve against the process working
 * directory in both `execute` and the cache-key hooks, because the
 * frozen hooks receive no `ctx.outDir`; `outputDir` resolves against
 * `ctx.outDir`.
 */
export const ReviewPackParamsSchema = z.strictObject({
  critic: z.boolean().default(false),
  stills: z.array(StillSpecSchema).default([]),
  stillsDir: z.string().min(1).optional(),
  findings: z.array(FindingSchema).default([]),
  notesPath: z.string().min(1).optional(),
  outputDir: z.string().min(1).optional(),
});

/** Parsed params of the `review-pack` node kind. */
export type ReviewPackParams = z.infer<typeof ReviewPackParamsSchema>;

/** One still copied into the pack folder and recorded in the manifest. */
export interface ReviewPackStillEntry {
  /** File path inside the pack folder, such as `stills/still-0.png`. */
  file: string;
  /** SHA-256 of the still file. */
  sha256: string;
  /** Byte size of the still file. */
  bytes: number;
}

/** Manifest of one review pack, returned as the node's report asset. */
export interface ReviewPackManifest {
  /** Manifest format version. */
  version: 1;
  /** Whether the preset asked for the critic pass. */
  critic: boolean;
  /** Requested still specs from the preset, kept for the review page. */
  requestedStills: (string | number)[];
  /** The copied final video inside the pack folder. */
  final: {
    /** File path inside the pack folder. */
    file: string;
    /** SHA-256 of the copied final video. */
    sha256: string;
    /** Byte size of the copied final video. */
    bytes: number;
  };
  /** Stills copied into the pack folder, in copy order. */
  stills: ReviewPackStillEntry[];
  /** Findings JSON descriptor inside the pack folder. */
  findings: {
    /** File path inside the pack folder. */
    file: string;
    /** Number of findings stored. */
    count: number;
  };
  /** Notes JSON descriptor inside the pack folder. */
  notes: {
    /** File path inside the pack folder. */
    file: string;
    /** Number of drafts stored. */
    drafts: number;
    /** Number of notes stored. */
    notes: number;
    /** Number of stale notes stored. */
    staleNotes: number;
  };
}

/** One still source waiting to be copied into the pack folder. */
interface StillSource {
  /** Source file path. */
  sourcePath: string;
  /** Destination file name inside the pack's stills folder. */
  fileName: string;
}

/**
 * Builds a throwable review pack finding with the registered code.
 *
 * @param message - One sentence naming what is wrong.
 * @param hint - One sentence naming the fix.
 * @param data - Machine-readable detail.
 * @param cause - Underlying error, when wrapping one.
 * @returns The CutwrightError to throw.
 */
function packError(
  message: string,
  hint: string,
  data: Record<string, unknown>,
  cause?: unknown,
): CutwrightError {
  const built = finding(REVIEW_PACK_IO_CODE, { message, hint, data });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Checks whether a value is a plain JSON object.
 *
 * @param value - Value to inspect.
 * @returns True for a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Checks whether a path exists.
 *
 * @param path - Path to test.
 * @returns True when the path can be statted.
 */
async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves an optional path against a base folder.
 *
 * @param baseDirectory - Folder relative paths resolve against.
 * @param value - Absolute or relative path.
 * @returns The resolved absolute path.
 */
function resolveFrom(baseDirectory: string, value: string): string {
  return isAbsolute(value) ? value : resolve(baseDirectory, value);
}

/**
 * Reads findings from the optional `findings` report input: either a
 * bare JSON array or an object carrying a `findings` array.
 *
 * @param path - Report asset file path.
 * @returns The validated findings.
 * @throws {CutwrightError} CR-E7403 when the report cannot be read or
 *   parsed as findings.
 */
async function readFindingsReport(path: string): Promise<Finding[]> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw packError(
      `The findings report could not be read: ${path}.`,
      'Connect a readable findings report JSON asset to the findings input, or omit the input.',
      { path, reason: 'findings-unreadable' },
      error,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    throw packError(
      `The findings report is not valid JSON: ${path}.`,
      'Pass a findings report written as a JSON array or an object with a findings array.',
      { path, reason: 'findings-invalid-json' },
      error,
    );
  }
  const candidate = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.findings)
      ? raw.findings
      : null;
  if (candidate === null) {
    throw packError(
      `The findings report has no findings array: ${path}.`,
      'Pass a findings report written as a JSON array or an object with a findings array.',
      { path, reason: 'findings-shape' },
    );
  }
  const parsed = z.array(FindingSchema).safeParse(candidate);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    throw packError(
      `The findings report at ${path} is invalid at ${firstIssue?.path.join('.') ?? 'findings'}: ${firstIssue?.message ?? 'unknown problem'}.`,
      'Keep every finding in the report to the registered Finding shape.',
      { path, reason: 'findings-invalid', field: firstIssue?.path.join('.') ?? 'findings' },
    );
  }
  return parsed.data.map(parsedFindingToFinding);
}

/**
 * Lists the still image file names of one folder in sorted order,
 * skipping non-image files exactly as the pack copy does.
 *
 * @param directory - Folder to list.
 * @returns Sorted still file names.
 */
async function listStillFileNames(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && STILL_EXTENSIONS.has(extname(entry.name).toLowerCase()))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
}

/**
 * Collects the still files copied into the pack folder: the optional
 * stills image input first, then every image file of `stillsDir` in
 * sorted name order.
 *
 * @param ctx - Node context with optional wired inputs.
 * @param params - Parsed params naming an optional stills folder.
 * @returns Still sources in copy order.
 * @throws {CutwrightError} CR-E7403 when the stills folder is missing or
 *   not a directory.
 */
async function collectStillSources(
  ctx: NodeContext<ReviewPackParams>,
  params: ReviewPackParams,
): Promise<StillSource[]> {
  const sources: StillSource[] = [];
  const usedNames = new Set<string>();
  const stillsAsset = ctx.inputs.stills;
  if (stillsAsset !== undefined) {
    const extension = extname(stillsAsset.path) === '' ? '.png' : extname(stillsAsset.path);
    const fileName = `contact-sheet${extension}`;
    usedNames.add(fileName);
    sources.push({ sourcePath: stillsAsset.path, fileName });
  }
  if (params.stillsDir !== undefined) {
    // The cache-key hooks get no ctx.outDir, so relative stills paths
    // resolve against process.cwd() in both hooks and execute.
    const directory = resolve(params.stillsDir);
    let info;
    try {
      info = await stat(directory);
    } catch (error) {
      throw packError(
        `The stills folder could not be read: ${directory}.`,
        'Set stillsDir to an existing folder of still images, or capture stills before building the review pack.',
        { path: directory, reason: 'stills-dir-missing' },
        error,
      );
    }
    if (!info.isDirectory()) {
      throw packError(
        `The stills path is not a folder: ${directory}.`,
        'Set stillsDir to the folder holding the still images.',
        { path: directory, reason: 'stills-dir-not-directory' },
      );
    }
    let names: string[];
    try {
      names = await listStillFileNames(directory);
    } catch (error) {
      throw packError(
        `The stills folder could not be listed: ${directory}.`,
        'Check the stills folder permissions and run again.',
        { path: directory, reason: 'stills-dir-unreadable' },
        error,
      );
    }
    for (const name of names) {
      let fileName = basename(name);
      if (usedNames.has(fileName)) {
        const extension = extname(fileName);
        fileName = `${basename(fileName, extension)}-input${extension}`;
      }
      usedNames.add(fileName);
      sources.push({ sourcePath: join(directory, name), fileName });
    }
  }
  return sources;
}

/**
 * Writes one JSON file with pretty formatting and a trailing newline.
 *
 * @param path - Destination path.
 * @param payload - JSON value to write.
 */
async function writeJsonFile(path: string, payload: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

/**
 * Runs a filesystem step, wrapping failures in CR-E7403 naming the
 * pack operation and the path.
 *
 * @param operation - What failed, in plain words.
 * @param path - Path named in the finding.
 * @param action - Async step to run.
 * @returns The step's result.
 */
async function packIoStep<T>(
  operation: string,
  path: string,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof CutwrightError) {
      throw error;
    }
    throw packError(
      `${operation}: ${path}.`,
      'Check the output folder is writable and has enough free space, then run again.',
      { path, reason: 'pack-io' },
      error,
    );
  }
}

/**
 * Extracts the params-named notes file for the executor's cache key.
 * Params arrive unvalidated while explaining a plan, so anything
 * unexpected yields no path instead of throwing.
 *
 * @param params - Raw spec params.
 * @returns The notes path when present.
 */
function reviewPackParamFilePaths(params: unknown): string[] {
  if (typeof params !== 'object' || params === null) {
    return [];
  }
  const notesPath: unknown = (params as { notesPath?: unknown }).notesPath;
  return typeof notesPath === 'string' && notesPath !== '' ? [notesPath] : [];
}

/**
 * Creates the `review-pack` node kind.
 *
 * @returns The review-pack node kind.
 */
export function createReviewPackNode(): NodeKind<ReviewPackParams, { report: 'report' }> {
  return {
    kind: 'review-pack',
    version: REVIEW_PACK_NODE_VERSION,
    params: ReviewPackParamsSchema,
    inputs: { video: 'video' },
    optionalInputs: { stills: 'image', findings: 'report' },
    outputs: { report: 'report' },
    resources: { memoryMb: REVIEW_PACK_MEMORY_MB },
    deterministic: true,
    // review_notes.json is named only by the notesPath param, so its
    // bytes join the cache key; editing notes at the same path must
    // rebuild the pack instead of reusing the stale one. The executor
    // hashes a relative notesPath against process.cwd(), the same base
    // execute resolves it against.
    paramFilePaths: reviewPackParamFilePaths,
    /**
     * Hashes the stills folder manifest for the cache key: every image
     * file name and its content hash in sorted order. Replacing,
     * renaming, adding or removing a still changes the key even though
     * the directory path string stays the same.
     *
     * @param params - Parsed review-pack params.
     * @returns One combined name-and-content digest per still.
     */
    async cacheInputHashes(params: ReviewPackParams): Promise<readonly string[]> {
      if (typeof params.stillsDir !== 'string' || params.stillsDir === '') {
        return [];
      }
      // Same cwd base as execute: a relative stillsDir must key the
      // exact folder the pack copies from.
      const directory = resolve(params.stillsDir);
      let names: string[];
      try {
        names = await listStillFileNames(directory);
      } catch {
        // A missing or unreadable folder yields no extras; execute
        // reports the actionable CR-E7403 finding for it.
        return [];
      }
      const hashes: string[] = [];
      for (const name of names) {
        const digest = await hashFileSha256(join(directory, name));
        hashes.push(createHash('sha256').update(`${name}\0${digest.sha256}`, 'utf8').digest('hex'));
      }
      return hashes;
    },
    async execute(ctx: NodeContext<ReviewPackParams>): Promise<Record<'report', Asset>> {
      const params = ctx.params;
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw packError(
          'The review-pack node has no video input.',
          'Connect the finished video asset to the video input of the review-pack node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      // Read every external input before creating or replacing the pack
      // folder, so a bad findings report or notes file never removes the
      // previous good pack (constitution C4).
      const findings: Finding[] = params.findings.map((item) => parsedFindingToFinding(item));
      const findingsAsset = ctx.inputs.findings;
      if (findingsAsset !== undefined) {
        findings.push(...(await readFindingsReport(findingsAsset.path)));
      }
      // notesPath and stillsDir resolve against process.cwd() so execute
      // reads the same files the cache-key hooks hash; only outputDir is
      // relative to ctx.outDir.
      const notes: ReviewNotesDocument =
        params.notesPath === undefined
          ? emptyReviewNotesDocument()
          : await readReviewNotesDocument(resolve(params.notesPath));
      const stillSources = await collectStillSources(ctx, params);
      const outputDir =
        params.outputDir === undefined
          ? join(ctx.outDir, 'review-pack')
          : resolveFrom(ctx.outDir, params.outputDir);
      const parentDirectory = dirname(outputDir);
      const stagingDir = `${outputDir}.${String(process.pid)}.${randomUUID()}.tmp`;
      const backupDir = `${outputDir}.${String(process.pid)}.${randomUUID()}.old`;
      let manifestText = '';
      try {
        await packIoStep('Could not create the review pack folder', parentDirectory, async () => {
          await mkdir(parentDirectory, { recursive: true });
          await mkdir(stagingDir, { recursive: true });
        });
        const finalExtension = extname(video.path) === '' ? '' : extname(video.path);
        const finalFile = `final${finalExtension}`;
        const finalTarget = join(stagingDir, finalFile);
        await packIoStep('Could not copy the final video into the review pack', outputDir, () =>
          copyFile(video.path, finalTarget),
        );
        const finalHash = await packIoStep(
          'Could not hash the copied final video',
          finalTarget,
          () => hashFileSha256(finalTarget),
        );
        await packIoStep('Could not create the stills folder', join(stagingDir, 'stills'), () =>
          mkdir(join(stagingDir, 'stills'), { recursive: true }),
        );
        const stillEntries: ReviewPackStillEntry[] = [];
        for (const source of stillSources) {
          const target = join(stagingDir, 'stills', source.fileName);
          await packIoStep('Could not copy one still into the review pack', target, () =>
            copyFile(source.sourcePath, target),
          );
          const stillHash = await packIoStep(
            'Could not hash one still in the review pack',
            target,
            () => hashFileSha256(target),
          );
          stillEntries.push({
            file: `stills/${source.fileName}`,
            sha256: stillHash.sha256,
            bytes: stillHash.bytes,
          });
        }
        await packIoStep('Could not write findings.json in the review pack', outputDir, () =>
          writeJsonFile(join(stagingDir, 'findings.json'), findings),
        );
        await packIoStep('Could not write notes.json in the review pack', outputDir, () =>
          writeJsonFile(join(stagingDir, 'notes.json'), notes),
        );
        const manifest: ReviewPackManifest = {
          version: 1,
          critic: params.critic,
          requestedStills: [...params.stills],
          final: { file: finalFile, sha256: finalHash.sha256, bytes: finalHash.bytes },
          stills: stillEntries,
          findings: { file: 'findings.json', count: findings.length },
          notes: {
            file: 'notes.json',
            drafts: Object.keys(notes.drafts).length,
            notes: notes.notes.length,
            staleNotes: notes.notes.filter((note) => note.stale).length,
          },
        };
        manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
        await packIoStep('Could not write manifest.json in the review pack', outputDir, () =>
          writeFile(join(stagingDir, 'manifest.json'), manifestText, 'utf8'),
        );
        await packIoStep('Could not replace the previous review pack', outputDir, async () => {
          if (await pathExists(outputDir)) {
            await rename(outputDir, backupDir);
          }
          await rename(stagingDir, outputDir);
        });
        if (await pathExists(backupDir)) {
          await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
        }
      } catch (error) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        if (await pathExists(backupDir)) {
          await rename(backupDir, outputDir).catch(() => undefined);
        }
        if (error instanceof CutwrightError) {
          throw error;
        }
        throw packError(
          `Could not write the review pack to ${outputDir}.`,
          'Check the output folder is writable and has enough free space, then run again.',
          { path: outputDir, reason: 'pack-write' },
          error,
        );
      }
      const reportPath = join(ctx.tmpDir, 'review-pack.json');
      await packIoStep('Could not write the review pack report', reportPath, () =>
        writeFile(reportPath, manifestText, 'utf8'),
      );
      const reportHash = await packIoStep('Could not hash the review pack report', reportPath, () =>
        hashFileSha256(reportPath),
      );
      const provenanceInputs = [video.key];
      const stillsInput = ctx.inputs.stills;
      if (stillsInput !== undefined) {
        provenanceInputs.push(stillsInput.key);
      }
      if (findingsAsset !== undefined) {
        provenanceInputs.push(findingsAsset.key);
      }
      ctx.log.info(
        `Wrote review pack to ${outputDir} with ${String(findings.length)} finding(s), ${String(notes.notes.length)} note(s) and ${String(stillSources.length)} still(s).`,
      );
      return {
        report: {
          key: reportHash.sha256,
          type: 'report',
          path: reportPath,
          sha256: reportHash.sha256,
          bytes: reportHash.bytes,
          producedBy: {
            node: 'review-pack',
            kind: 'review-pack',
            kindVersion: REVIEW_PACK_NODE_VERSION,
            inputs: provenanceInputs,
          },
        },
      };
    },
  };
}

/**
 * The `review-pack` node kind: the shared instance planners and
 * executors register it when the review pack is wired into a run.
 */
export const reviewPackNode: NodeKind<ReviewPackParams, { report: 'report' }> =
  createReviewPackNode();
