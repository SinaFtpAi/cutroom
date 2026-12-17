import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import {
  buildBlockMount,
  compositionIdOf,
  manifestDurationSeconds,
  sampleVariableValues,
} from './generator.js';
import { compositionPathInsideBlock } from './registry-discovery.js';
import { hyperframesProcessFinding } from './registry-lint.js';
import { removeCreatedBlockDir, writeFileAtomic } from './registry-scaffold.js';
import type {
  BlockDevMode,
  BlockDevOutcome,
  BlockDevRunner,
  DevPreviewStaging,
  HyperframesCheckFinding,
  HyperframesCheckOutcome,
  HyperframesCheckRunner,
  LoadedBlock,
  RunBlockDevResult,
} from './registry-types.js';
import { FILE_IO_CODE, INVALID_VALUE_CODE, PATH_NOT_FOUND_CODE } from './registry-types.js';

/** Fallback preview host width in pixels: the reel format the scaffold uses. */
const DEV_HOST_DEFAULT_WIDTH = 1080;
/** Fallback preview host height in pixels: the reel format the scaffold uses. */
const DEV_HOST_DEFAULT_HEIGHT = 1920;

/**
 * Reads the first `data-width` or `data-height` declaration in one
 * composition text, so a preview host sizes itself to the block it
 * mounts instead of forcing the reel format on every block.
 *
 * @param compositionText - Composition source text.
 * @param attribute - Attribute name, `data-width` or `data-height`.
 * @param fallback - Size when the composition declares none.
 * @returns The declared size in pixels, or the fallback.
 */
function compositionSizeOf(
  compositionText: string,
  attribute: 'data-width' | 'data-height',
  fallback: number,
): number {
  const match = new RegExp(`\\b${attribute}\\s*=\\s*["'](\\d+)["']`).exec(compositionText);
  const parsed = match?.[1] === undefined ? Number.NaN : Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Stages one block as a standalone previewable HyperFrames project
 * (task P5.14): the whole block folder is copied into the staging
 * folder, and — unless the composition already is the project root
 * `index.html` — a host page is written beside it that mounts the
 * composition with the manifest's sample (default) variable values
 * carried natively in `data-variable-values`, exactly the way a
 * render mount carries cue values. The host is the project root
 * HyperFrames previews, snapshots, and keyframes.
 *
 * Size reason (quality section 1): this stays one function because
 * the copy, the composition sizing, and the host write are one
 * staging sequence over a single block; splitting them would thread
 * the staged paths through several helpers for no clearer reading.
 *
 * @param block - Block to stage; it must carry a loaded manifest.
 * @param stagingDir - Folder to stage into; created when missing.
 * @returns The staged host and composition paths with the sample values used.
 * @throws {CutwrightError} When the block has no manifest, its
 *   composition escapes the block folder or is missing, or the
 *   staging copy cannot be read or written.
 */
export function prepareDevPreviewStaging(
  block: LoadedBlock,
  stagingDir: string,
): DevPreviewStaging {
  if (block.manifest === undefined) {
    throw new CutwrightError(
      finding(INVALID_VALUE_CODE, {
        message: `Block '${block.name}' has no valid manifest, so it cannot be staged for a dev preview.`,
        hint: `Fix ${block.manifestFile} first (cutwright blocks lint names every problem), then run the command again.`,
        location: { file: block.manifestFile },
        data: { block: block.name },
      }),
    );
  }
  const manifest = block.manifest;
  const compositionFileInside = compositionPathInsideBlock(block);
  if (compositionFileInside === undefined) {
    throw new CutwrightError(
      finding(INVALID_VALUE_CODE, {
        message: `Composition '${manifest.composition}' for block '${block.name}' does not resolve inside its block folder.`,
        hint: `Point composition in ${block.manifestFile} at a file inside ${block.directory}.`,
        location: { file: block.manifestFile, keyPath: 'composition' },
        data: { block: block.name, path: manifest.composition },
      }),
    );
  }
  if (!existsSync(compositionFileInside)) {
    throw new CutwrightError(
      finding(PATH_NOT_FOUND_CODE, {
        message: `Composition '${manifest.composition}' for block '${block.name}' was not found.`,
        hint: `Create ${compositionFileInside}, or fix the composition key in ${block.manifestFile}.`,
        location: { file: block.manifestFile, keyPath: 'composition' },
        data: { block: block.name, path: compositionFileInside },
      }),
    );
  }
  try {
    mkdirSync(stagingDir, { recursive: true });
    cpSync(block.directory, stagingDir, { recursive: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutwrightError(
      finding(FILE_IO_CODE, {
        message: `Cannot stage block '${block.name}' into ${stagingDir}: ${detail}`,
        hint: 'Check the block folder path and its permissions, then run the command again.',
        location: { file: stagingDir },
        data: { block: block.name, path: stagingDir },
      }),
    );
  }
  const relativeSegments = manifest.composition
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  const compositionRelativePath = relativeSegments.join('/');
  const compositionFile = join(stagingDir, ...relativeSegments);
  let compositionText: string;
  try {
    compositionText = readFileSync(compositionFile, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutwrightError(
      finding(FILE_IO_CODE, {
        message: `Cannot read staged composition ${compositionFile}: ${detail}`,
        hint: 'Check the block folder and its permissions, then run the command again.',
        location: { file: compositionFile },
        data: { block: block.name, path: compositionFile },
      }),
    );
  }
  const compositionFileNameId =
    relativeSegments
      .at(-1)
      ?.replace(/\.html$/i, '')
      .replace(/[^A-Za-z0-9_-]+/g, '') ?? '';
  const fallbackId =
    compositionFileNameId !== ''
      ? compositionFileNameId
      : (block.expectedName.split('/').at(-1) ?? 'block');
  const compositionId = compositionIdOf(compositionText) ?? fallbackId;
  const sampleVariables = sampleVariableValues(manifest);
  const durationSeconds = manifestDurationSeconds(manifest);
  // A composition that already is the project root needs no host: it
  // declares its own variables and defaults, which is exactly what a
  // preview shows. Any other composition gets a host root that mounts
  // it with the sample values carried natively.
  if (compositionRelativePath === 'index.html') {
    return {
      stagingDir,
      hostFile: compositionFile,
      compositionFile,
      sampleVariables,
      durationSeconds,
      compositionId,
    };
  }
  const hostWidth = compositionSizeOf(compositionText, 'data-width', DEV_HOST_DEFAULT_WIDTH);
  const hostHeight = compositionSizeOf(compositionText, 'data-height', DEV_HOST_DEFAULT_HEIGHT);
  const mount = buildBlockMount({
    compositionSrc: compositionRelativePath,
    compositionId,
    startSeconds: 0,
    durationSeconds,
    variables: sampleVariables,
  });
  const hostText = [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"></head>',
    '<body>',
    `<div id="root" data-composition-id="cutwright-dev-root" data-start="0" data-duration="${String(durationSeconds)}" data-width="${String(hostWidth)}" data-height="${String(hostHeight)}" data-no-timeline>`,
    `  ${mount}`,
    '</div>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
  const hostFile = join(stagingDir, 'index.html');
  writeFileAtomic(hostFile, hostText);
  return {
    stagingDir,
    hostFile,
    compositionFile,
    sampleVariables,
    durationSeconds,
    compositionId,
  };
}

/**
 * Maps one HyperFrames check finding onto a Cutwright finding carrying
 * its `Fix:` line (task P5.14): the severity passes through (unknown
 * severities read as errors, so a check failure never downgrades to a
 * note), the code and section ride along as data, and a file inside
 * the staging project is reported at the same relative path inside
 * the block folder, where the fix belongs. Relative reported paths
 * (the shape check reports use, such as `index.html` for the staging
 * host or `compositions/<name>.html` for the composition) rebase
 * under the block folder the same way, and a finding on the generated
 * staging host maps onto the composition it mounts, because the host
 * is Cutwright's own scaffolding and the fix belongs in the block.
 *
 * @param block - Block being checked.
 * @param item - One HyperFrames check finding.
 * @param stagedDir - Staging folder the check ran against.
 * @returns The mapped Cutwright finding.
 */
function hyperframesCheckFinding(
  block: LoadedBlock,
  item: HyperframesCheckFinding,
  stagedDir: string,
): Finding {
  const severity =
    item.severity === 'warning' ? 'warning' : item.severity === 'info' ? 'info' : 'error';
  const rulePrefix = item.code !== undefined && item.code !== '' ? `[${item.code}] ` : '';
  // The staged host (`index.html` at the staging root) is generated
  // whenever the composition is not itself that root file; findings
  // on it belong to the composition it mounts.
  const compositionSegments = (block.manifest?.composition ?? 'index.html')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  const hasGeneratedHost = compositionSegments.join('/') !== 'index.html';
  const compositionFileInBlock = join(block.directory, ...compositionSegments);
  const rebaseStagedRelative = (stagedRelative: string): string =>
    stagedRelative === 'index.html' && hasGeneratedHost
      ? compositionFileInBlock
      : join(block.directory, ...stagedRelative.split(sep));
  let reportedFile = item.file ?? block.manifestFile;
  if (reportedFile.startsWith(sep) || /^[A-Za-z]:[\\/]/.test(reportedFile)) {
    const stagedRelative = relative(stagedDir, reportedFile);
    if (
      stagedRelative !== '' &&
      stagedRelative !== '..' &&
      !stagedRelative.startsWith(`..${sep}`)
    ) {
      reportedFile = rebaseStagedRelative(stagedRelative);
    }
  } else if (item.file !== undefined && item.file !== '') {
    const relativeReported = item.file.replace(/^\.\//, '');
    if (relativeReported === 'index.html' && hasGeneratedHost) {
      reportedFile = compositionFileInBlock;
    } else if (
      relativeReported !== '..' &&
      !relativeReported.startsWith('../') &&
      !relativeReported.startsWith(sep)
    ) {
      reportedFile = join(block.directory, ...relativeReported.split('/'));
    }
  }
  return finding(INVALID_VALUE_CODE, {
    severity,
    message: `${rulePrefix}${item.message}`,
    hint:
      item.fixHint !== undefined && item.fixHint !== ''
        ? `Fix: ${item.fixHint}`
        : `Fix this in ${reportedFile}, then run cutwright blocks check again.`,
    location: {
      file: reportedFile,
      ...(item.line !== undefined ? { line: item.line } : {}),
      ...(item.column !== undefined ? { column: item.column } : {}),
    },
    data: {
      block: block.name,
      hyperframesSeverity: item.severity,
      ...(item.code !== undefined ? { hyperframesCode: item.code } : {}),
      ...(item.section !== undefined ? { section: item.section } : {}),
    },
  });
}

/**
 * Checks one block with `hyperframes check` (task P5.14): the block
 * is staged as a preview project with sample variables, the injected
 * runner runs the pinned CLI against it, and every finding it
 * reports maps onto a Cutwright finding carrying the `Fix:` line. Only
 * HyperFrames check findings come back; manifest and variable lint
 * stay with {@link lintBlock}, exactly as `blocks lint` and
 * `blocks check` are separate commands.
 *
 * @param block - Block to check; a block without a valid manifest has nothing to stage and yields no findings here.
 * @param runner - HyperFrames check runner; the CLI supplies the real one.
 * @returns The mapped check findings (empty when the check is clean).
 */
export async function checkBlock(
  block: LoadedBlock,
  runner: HyperframesCheckRunner,
): Promise<Finding[]> {
  if (block.manifest === undefined) {
    return [];
  }
  const compositionFile = compositionPathInsideBlock(block) ?? block.manifestFile;
  const stagedDir = mkdtempSync(join(tmpdir(), 'cutwright-blocks-check-'));
  let outcome: HyperframesCheckOutcome;
  try {
    const staging = prepareDevPreviewStaging(block, stagedDir);
    outcome = await runner(staging.stagingDir, block);
  } catch (error) {
    removeCreatedBlockDir(stagedDir);
    if (error instanceof CutwrightError) {
      return [error.finding];
    }
    const detail = error instanceof Error ? error.message : String(error);
    return [
      hyperframesProcessFinding(
        'hyperframes check',
        `for block '${block.name}'`,
        { detail },
        'Run cutwright doctor to fix the local setup, then run cutwright blocks check again.',
        { file: compositionFile },
      ),
    ];
  }
  removeCreatedBlockDir(stagedDir);
  if (outcome.status === 'failed') {
    return [
      hyperframesProcessFinding(
        'hyperframes check',
        `for block '${block.name}'`,
        outcome,
        'Run cutwright doctor to fix the local setup, then run cutwright blocks check again.',
        { file: compositionFile },
      ),
    ];
  }
  const findings = outcome.findings.map((item) => hyperframesCheckFinding(block, item, stagedDir));
  if (!outcome.ok && findings.length === 0) {
    findings.push(
      finding(INVALID_VALUE_CODE, {
        message: `hyperframes check failed for block '${block.name}' without reporting a finding.`,
        hint: `Run cutwright blocks check ${block.name} yourself to see the failure, then fix the composition.`,
        location: { file: compositionFile },
        data: { block: block.name },
      }),
    );
  }
  return findings;
}

/**
 * Shows one block through the dev runner (task P5.14): the block is
 * staged as a preview project with sample variables, then the runner
 * previews it, snapshots it, or lists its keyframes. Preview and
 * snapshot keep their staging folder (the server serves from it; the
 * stills live under it) and report it; a keyframes run answers with
 * text only, so its staging folder is removed afterwards. A failed
 * run always removes its staging folder.
 *
 * @param block - Block to show; it must carry a loaded manifest.
 * @param mode - Preview, snapshot, or keyframes.
 * @param runner - Dev runner; the CLI supplies the real one.
 * @returns The run detail with the kept staging folder, or the findings that stopped it.
 */
export async function runBlockDev(
  block: LoadedBlock,
  mode: BlockDevMode,
  runner: BlockDevRunner,
): Promise<RunBlockDevResult> {
  const compositionFile = compositionPathInsideBlock(block) ?? block.manifestFile;
  const stagedDir = mkdtempSync(join(tmpdir(), 'cutwright-blocks-dev-'));
  let staging: DevPreviewStaging;
  try {
    staging = prepareDevPreviewStaging(block, stagedDir);
  } catch (error) {
    removeCreatedBlockDir(stagedDir);
    if (error instanceof CutwrightError) {
      return { ok: false, findings: [error.finding] };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      findings: [
        hyperframesProcessFinding(
          'hyperframes dev preview',
          `for block '${block.name}'`,
          { detail },
          'Run cutwright doctor to fix the local setup, then run cutwright blocks dev again.',
          { file: compositionFile },
        ),
      ],
    };
  }
  let outcome: BlockDevOutcome;
  try {
    outcome = await runner(mode, staging.stagingDir, block);
  } catch (error) {
    removeCreatedBlockDir(stagedDir);
    if (error instanceof CutwrightError) {
      return { ok: false, findings: [error.finding] };
    }
    const detail = error instanceof Error ? error.message : String(error);
    outcome = { status: 'failed', detail };
  }
  if (outcome.status === 'failed') {
    removeCreatedBlockDir(stagedDir);
    return {
      ok: false,
      findings: [
        hyperframesProcessFinding(
          'hyperframes dev preview',
          `for block '${block.name}'`,
          outcome,
          'Run cutwright doctor to fix the local setup, then run cutwright blocks dev again.',
          { file: compositionFile },
        ),
      ],
    };
  }
  if (mode === 'keyframes') {
    removeCreatedBlockDir(stagedDir);
  }
  return {
    ok: true,
    mode,
    detail: outcome.detail,
    stagingDir: staging.stagingDir,
    hostFile: staging.hostFile,
    // The preview URL and keyframes payload ride along so the CLI
    // surfaces exactly what the user asked `blocks dev` for.
    ...(outcome.previewUrl !== undefined ? { previewUrl: outcome.previewUrl } : {}),
    ...(outcome.keyframes !== undefined ? { keyframes: outcome.keyframes } : {}),
  };
}
