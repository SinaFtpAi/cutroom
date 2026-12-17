import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import {
  CutwrightError,
  finding,
  rateFromFps,
  resolveFontsDir,
  secondsToFrame,
  toFrame,
} from '@cutwright/core';
import type { Finding, Rate } from '@cutwright/core';
import { generateLayerPage, resolveCues } from '@cutwright/graphics';
import type { CueResolutionContext, LayerBlockSource } from '@cutwright/graphics';
import { discoverBlockSources } from '@cutwright/nodes';
import {
  CHECK_BROWSER_FAILED_CODE,
  REVIEW_NOTES_FILENAME,
  assertStillsCaptured,
  auditCaptionHighlights,
  auditCuesBeforeCuts,
  auditLayersFollowPicture,
  auditReelLineCompleteness,
  auditReelLocalRenderers,
  auditReviewSignoff,
  auditSameZoomSplice,
  auditUnspokenNumbers,
  browserCrashToFinding,
  captureStills,
  checkStillParity,
  readReviewNotesDocument,
  resolveChromeExecutable,
  resolveExportSafeZones,
  runPageAudits,
} from '@cutwright/qa';
import type {
  ExportEntryLike,
  RunPageAuditsResult,
  ScopedTranscriptWord,
  UnspokenNumberLine,
} from '@cutwright/qa';
import type { Edit, Preset } from '@cutwright/schema';

import type { CommandContext, CommandOutcome } from '../render.js';
import { resolveFinalGeneration, sortFindings } from '../render.js';
import { loadPersistedTimelineArtifacts } from './check-artifacts.js';
import {
  attachMatteAlpha,
  buildProductionFramingData,
  captionLinesHtmlFor,
  publishFramingFactsOnPage,
  readPersistedCamera,
} from './check-framing.js';
import { framingAuditFindings, loadLineAudioWindows } from './check-framing-audit.js';
import { hashFileSha256, mediaAuditFindings } from './check-media.js';
import { compositeParityOverFinal, compositeParityWithBase } from './check-parity.js';
import { cueIsCaption, lineIdAtFrame, reelLinesForEdit } from './check-reel.js';
import {
  FILE_IO_CODE,
  FRAME_AT_PATTERN,
  LAYERS,
  PATH_NOT_FOUND_CODE,
  SECONDS_AT_PATTERN,
  USAGE_FINDING_CODE,
} from './check-shared.js';
import { snapshotStillStamps, stillFramesWrittenSince } from './check-stills.js';
import { lintCommand, loadEditWithSegments, locateEditTarget } from './lint.js';
import { findWorkspace, resolveNamedPreset } from './preset.js';
import { declaredSegmentSpans } from './stills.js';

/**
 * `cutwright check` (task P7.01, feature F-60): runs the static lint
 * stage, then one browser session over generated layer pages at cue
 * start and end frames (plus `--at` frames) for the text overflow,
 * safe-zone, caption contrast, Persian run order, caption overlap and
 * missing-font audits, then media audits on an existing rendered final
 * (black or frozen head and tail, loudness pre-check). `--snapshots`
 * writes one PNG per audited frame under `renders/check/`.
 *
 * The function runs long on purpose: lint findings, page generation,
 * one browser session and the render media measurements share one
 * ordered finding list and one staging folder, so splitting them would
 * only thread that state through helpers.
 */

/**
 * Resolves the pinned HyperFrames browser runtime script from the render
 * package that owns the HyperFrames dependency. Generated layer pages
 * mount their blocks by `data-composition-src`; the check browser needs
 * this script to fetch and render those mounts before auditing a frame.
 *
 * @param repoRoot - Cutwright checkout root.
 * @returns Absolute runtime script path, or undefined when unavailable.
 */
function resolveHyperframesRuntimeScript(repoRoot: string): string | undefined {
  try {
    const requireFromRender = createRequire(join(repoRoot, 'packages', 'render', 'package.json'));
    const packageJsonPath = requireFromRender.resolve('hyperframes/package.json');
    const scriptPath = join(dirname(packageJsonPath), 'dist', 'hyperframe.runtime.iife.js');
    return existsSync(scriptPath) ? scriptPath : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves the export safe zones a check enforces: the edit's export
 * list when present, else the preset's graphics safe zone and export
 * profile, so a story or YouTube edit with no explicit export list is
 * not audited against the reel safe zone.
 *
 * @param edit - Loaded edit.
 * @param preset - Resolved preset.
 * @returns Export entries to resolve safe zones from.
 */
function exportEntriesForCheck(edit: Edit, preset: Preset): readonly ExportEntryLike[] {
  if (edit.export !== undefined && edit.export.length > 0) {
    return edit.export;
  }
  const fallback = preset.graphics?.safe_zone ?? preset.format?.export;
  return fallback === undefined ? [] : [fallback];
}

/**
 * Parses one `--at` value to a timeline frame: `f<frame>` names a whole
 * frame directly, decimal seconds convert at the timeline rate.
 *
 * @param value - Raw `--at` token.
 * @param rate - Timeline rate.
 * @returns The frame, or undefined when the token is malformed.
 */
function parseAtFrame(value: string, rate: Rate): number | undefined {
  const frameMatch = FRAME_AT_PATTERN.exec(value);
  if (frameMatch !== null) {
    return Number(frameMatch[1]);
  }
  if (SECONDS_AT_PATTERN.test(value)) {
    return Number(secondsToFrame(Number(value), rate, 'nearest'));
  }
  return undefined;
}

/**
 * Discovers the blocks one preset can mount through the shared
 * {@link discoverBlockSources} helper, so the check command admits the
 * same blocks as the compose node: an omitted `graphics.blocks` list
 * admits every block, and an explicit empty list admits none.
 *
 * @param preset - Resolved preset.
 * @param workspaceBlocksDir - Workspace blocks folder when a workspace was found.
 * @param repoRoot - Cutwright checkout root holding built-in blocks.
 * @param env - Environment for block manifest ${VAR} expansion.
 * @returns Block sources by manifest name.
 */
function discoverPresetBlocks(
  preset: Preset,
  workspaceBlocksDir: string | undefined,
  repoRoot: string,
  env: Readonly<Record<string, string | undefined>>,
): Map<string, LayerBlockSource> {
  return discoverBlockSources({
    builtinBlocksDir: join(repoRoot, 'blocks'),
    ...(workspaceBlocksDir === undefined ? {} : { workspaceBlocksDir }),
    ...(preset.graphics?.blocks === undefined ? {} : { blocks: preset.graphics.blocks }),
    env,
  });
}
/**
 * Lists every file under the edit folder for the reel-local
 * renderer scan, skipping version control, installed packages and
 * Cutwright run state where a stray `render.mjs` is not reel code the
 * author shipped. The list is sorted so findings are deterministic.
 *
 * @param editDir - Edit folder to walk.
 * @returns Absolute file paths under the edit folder.
 */
function collectEditFiles(editDir: string): { files: string[]; findings: Finding[] } {
  const files: string[] = [];
  const findings: Finding[] = [];
  const pendingDirs = [editDir];
  while (pendingDirs.length > 0) {
    const currentDir = pendingDirs.pop();
    if (currentDir === undefined) {
      continue;
    }
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch (error) {
      // An unreadable folder can hide a reel-local render.mjs, so the
      // scan reports the failed directory instead of skipping it.
      const detail = error instanceof Error ? error.message : String(error);
      findings.push(
        finding(FILE_IO_CODE, {
          message: `Check could not read the edit folder ${currentDir}: ${detail}`,
          hint: 'Check the folder and file permissions, then run cutwright check again.',
          location: { file: currentDir },
          data: { path: currentDir, reason: 'edit-scan-unreadable' },
        }),
      );
      continue;
    }
    for (const entry of entries) {
      const entryPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '.git' && entry.name !== 'node_modules' && entry.name !== '.cutwright') {
          pendingDirs.push(entryPath);
        }
      } else if (entry.isFile()) {
        files.push(entryPath);
      }
    }
  }
  return { files: files.sort(), findings };
}
/**
 * Runs `cutwright check [path] [--at <t>...] [--snapshots]`.
 *
 * @param args - Target path, optional frames and snapshot switch.
 * @param context - Run context.
 * @returns The check outcome: audited pages/frames, snapshots and findings.
 */
export async function checkCommand(
  args: { path?: string; at?: readonly string[]; snapshots?: boolean },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'check';
  const targetPath = resolve(context.cwd, args.path ?? '.');
  if (!existsSync(targetPath)) {
    return {
      command,
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `Check path ${targetPath} does not exist.`,
          hint: 'Check the path, or pass --workspace <dir> for the workspace folder.',
          location: { file: targetPath },
          data: { path: targetPath },
        }),
      ],
    };
  }
  const lintOutcome = lintCommand({ path: args.path ?? '.' }, context);
  const findings: Finding[] = [...lintOutcome.findings];
  const located = locateEditTarget(targetPath, 'check');
  if (!located.ok) {
    return { command, findings: sortFindings(located.findings) };
  }
  const loadedEdit = loadEditWithSegments(located.editFile, context.env);
  if (!loadedEdit.ok) {
    return {
      command,
      findings: sortFindings(findings.length > 0 ? findings : loadedEdit.findings),
    };
  }
  const { edit, editDir } = loadedEdit;
  const resolution = resolveNamedPreset(edit.preset, {
    startDir: editDir,
    cwd: context.cwd,
    repoRoot: context.repoRoot,
    env: context.env,
    ...(context.workspaceDir !== undefined ? { workspaceDir: context.workspaceDir } : {}),
    ...(edit.overrides === undefined ? {} : { overrides: edit.overrides }),
  });
  if (!resolution.ok) {
    return { command, findings: sortFindings([...findings, ...resolution.findings]) };
  }
  const preset = resolution.resolved.value;
  const rate = rateFromFps(preset.format?.fps ?? 30);
  const explicitWorkspaceDir =
    context.workspaceDir === undefined ? undefined : resolve(context.cwd, context.workspaceDir);
  const workspaceLoad = findWorkspace(editDir, explicitWorkspaceDir, context.env);
  const workspaceBlocksDir = workspaceLoad.ok
    ? resolve(workspaceLoad.workspace.dir, workspaceLoad.workspace.data.paths.blocks)
    : undefined;
  const blocks = discoverPresetBlocks(preset, workspaceBlocksDir, context.repoRoot, context.env);
  const manifests = new Map<string, NonNullable<LayerBlockSource['manifest']>>();
  for (const [name, source] of blocks) {
    manifests.set(name, source.manifest);
  }
  // The declared segment spans come from the shared helper `stills`
  // uses, so cue anchors and sample frames match every other command.
  const declared = Array.isArray(edit.segments) ? edit.segments : [];
  const spans = declaredSegmentSpans(declared, rate);
  const segments = spans.map((span) => ({
    id: span.id,
    startFrame: span.timelineStartFrame,
    endFrame: span.timelineEndFrame,
  }));
  const lastSpan = spans[spans.length - 1];
  const totalFrames = lastSpan === undefined ? 0 : lastSpan.timelineEndFrame;
  const markers = (edit.markers ?? []).map((marker) => ({
    name: marker.name,
    frame: toFrame(Number(secondsToFrame(marker.at, rate, 'nearest'))),
  }));
  const artifacts = await loadPersistedTimelineArtifacts(editDir, spans, rate);
  const editCues = edit.cues ?? [];
  const resolutionContext: CueResolutionContext = {
    segments: segments.map((segment) => ({
      id: segment.id,
      startFrame: toFrame(segment.startFrame),
      endFrame: toFrame(segment.endFrame),
    })),
    words: artifacts.words,
    markers,
    rate,
  };
  const resolutionCues = resolveCues(editCues, manifests, resolutionContext);
  const generation = await resolveFinalGeneration(editDir);
  const finalPath = generation.finalPath;
  const finalAvailable = existsSync(finalPath);
  const timelinePath = generation.timelinePath ?? join(editDir, 'edit', 'timeline.json');
  const audioLoad = await loadLineAudioWindows(timelinePath);
  findings.push(...audioLoad.findings);
  // Render resolves word anchors from the align output; when no
  // persisted align artifact exists, a word match failure would be a
  // false error, so those anchors are deferred rather than reported.
  const deferredWordKeyPaths = new Set<string>();
  if (!artifacts.wordsAvailable) {
    editCues.forEach((cue, index) => {
      if (cue.at.word !== undefined) {
        deferredWordKeyPaths.add(`cues[${String(index)}].at.word`);
      }
    });
  }
  for (const item of resolutionCues.findings) {
    const keyPath = item.location?.keyPath;
    if (
      !artifacts.wordsAvailable &&
      item.code === 'CR-E6105' &&
      typeof keyPath === 'string' &&
      deferredWordKeyPaths.has(keyPath)
    ) {
      continue;
    }
    findings.push(item);
  }
  const cues = resolutionCues.resolved.map((cue) => {
    const manifest = manifests.get(cue.block);
    const currentLines = cue.vars.lines_html;
    const wantsCaptionLines =
      manifest !== undefined &&
      manifest.variables.some((variable) => variable.id === 'lines_html') &&
      (currentLines === undefined || currentLines === '');
    if (!wantsCaptionLines) {
      return {
        block: cue.block,
        layer: cue.layer,
        startFrame: cue.startFrame,
        endFrame: cue.endFrame,
        vars: cue.vars,
        cueIndex: cue.cueIndex,
      };
    }
    const linesHtml = captionLinesHtmlFor(artifacts.captionGroups, cue.startFrame, cue.endFrame);
    return {
      block: cue.block,
      layer: cue.layer,
      startFrame: cue.startFrame,
      endFrame: cue.endFrame,
      vars: linesHtml === undefined ? cue.vars : { ...cue.vars, lines_html: linesHtml },
      cueIndex: cue.cueIndex,
    };
  });
  // Reel guards (P7.13): a reel-local renderer, incomplete
  // edit-list lines and same-zoom splices fail before the browser
  // session, on data the edit file already declares.
  const editFiles = collectEditFiles(editDir);
  findings.push(...editFiles.findings);
  findings.push(...auditReelLocalRenderers(editFiles.files));
  // Reel-only edit-list and same-zoom guards apply to reels; a story
  // legitimately holds shots without cues and steps its zoom.
  if (edit.kind === 'reel') {
    const reelLines = reelLinesForEdit(
      edit,
      spans,
      cues,
      manifests,
      audioLoad.windows,
      resolutionContext,
      artifacts.wordsAvailable,
    );
    findings.push(...auditReelLineCompleteness(reelLines.lines));
    findings.push(...auditSameZoomSplice(reelLines.zoomLines));
  }
  const fps = rate.num / rate.den;
  findings.push(
    ...auditCuesBeforeCuts(
      cues.map((cue) => ({ block: cue.block, startFrame: cue.startFrame })),
      spans.slice(1).map((span) => span.timelineStartFrame),
      fps,
    ),
  );
  // Picture layers must stay clipped to their segment picture; the
  // front layer follows speech and is exempt inside the guard. Audio
  // windows come from the measured timeline when it exists, so a
  // J-cut audio lead or L-cut audio tail joins the line's layers.
  findings.push(
    ...auditLayersFollowPicture(
      spans.map((span) => {
        const measured = audioLoad.windows.get(span.id);
        const audio =
          measured === undefined || measured.endFrame <= measured.startFrame
            ? { startFrame: span.timelineStartFrame, endFrame: span.timelineEndFrame }
            : measured;
        return {
          lineId: span.id,
          pictureStartFrame: span.timelineStartFrame,
          pictureEndFrame: span.timelineEndFrame,
          audioStartFrame: audio.startFrame,
          audioEndFrame: audio.endFrame,
          layers: cues
            .filter((cue) => cue.startFrame >= audio.startFrame && cue.startFrame < audio.endFrame)
            .map((cue) => ({
              layer: cue.layer,
              startFrame: cue.startFrame,
              endFrame: cue.endFrame,
            })),
        };
      }),
    ),
  );
  if (artifacts.captionGroups.length > 0) {
    findings.push(
      ...auditCaptionHighlights(
        artifacts.captionGroups.map((group) => ({
          text: group.text,
          highlightCount: group.highlights.length,
        })),
      ),
    );
  }
  // Unspoken numbers walk line-scoped caption text and each graphic
  // block's rendered string variables, checked only against words
  // spoken on the same line (F-60 / B5 per-line graphic-or-caption rule).
  if (artifacts.wordsAvailable) {
    const numberLines: UnspokenNumberLine[] = artifacts.captionGroups.map((group) => ({
      lineId:
        group.segmentId ?? lineIdAtFrame(group.startFrame, spans, audioLoad.windows) ?? 'reel',
      text: group.text,
      source: 'caption',
    }));
    for (const cue of cues) {
      if (cueIsCaption(cue, manifests)) {
        continue;
      }
      const manifest = manifests.get(cue.block);
      const lineId = lineIdAtFrame(cue.startFrame, spans, audioLoad.windows);
      if (manifest === undefined || lineId === undefined) {
        continue;
      }
      for (const variable of manifest.variables) {
        if (variable.type !== 'string') {
          continue;
        }
        const value = cue.vars[variable.id];
        if (typeof value === 'string' && value.trim() !== '') {
          numberLines.push({ lineId, text: value, source: 'graphic' });
        }
      }
    }
    const spokenWords: ScopedTranscriptWord[] = artifacts.words.map((word) => ({
      lineId: word.segmentId,
      text: word.text,
    }));
    findings.push(...auditUnspokenNumbers(numberLines, spokenWords));
  }
  const requestedFrames: number[] = [];
  const requestedFindings: Finding[] = [];
  for (const value of args.at ?? []) {
    const frame = parseAtFrame(value, rate);
    if (frame === undefined) {
      requestedFindings.push(
        finding(USAGE_FINDING_CODE, {
          message: `Cannot use '${value}' as a check frame.`,
          hint: 'Pass --at with seconds such as 1.5 or a frame such as f45.',
          data: { value },
        }),
      );
    } else {
      requestedFrames.push(frame);
    }
  }
  if (requestedFindings.length > 0) {
    return { command, findings: sortFindings([...findings, ...requestedFindings]) };
  }

  const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-check-'));
  const safeZones = resolveExportSafeZones(exportEntriesForCheck(edit, preset));
  let pageAuditResult: RunPageAuditsResult = {
    findings: [],
    stills: [],
    capturedStills: [],
    snapshots: [],
    framesAudited: 0,
  };
  try {
    if (cues.length > 0) {
      const stageRoot = join(scratchDir, 'stage');
      const productionFraming = buildProductionFramingData({
        edit,
        camera: readPersistedCamera(artifacts.cameraPath),
        headPath: artifacts.headPath,
        pageHeight: preset.format?.height ?? 1920,
      });
      // Every layer page samples the shared union of page frames. A
      // cue boundary on one layer then still has stills for every other
      // active layer, so parity compares the full composite instead of
      // treating a missing sibling still as a pixel mismatch.
      const sharedFrames = new Set<number>(requestedFrames);
      for (const cue of cues) {
        sharedFrames.add(cue.startFrame);
        sharedFrames.add(Math.max(cue.startFrame, cue.endFrame - 1));
      }
      if (sharedFrames.size === 0) {
        sharedFrames.add(0);
      }
      const pageFrames = [...sharedFrames].sort((left, right) => left - right);
      const pages: {
        relativePath: string;
        label: string;
        width: number;
        height: number;
        frames: number[];
      }[] = [];
      for (const layer of LAYERS) {
        const layerCues = cues.filter((cue) => cue.layer === layer);
        if (layerCues.length === 0) {
          continue;
        }
        const stageDir = join(stageRoot, layer);
        const generated = generateLayerPage({
          layer,
          width: preset.format?.width ?? 1080,
          height: preset.format?.height ?? 1920,
          rate,
          totalFrames: Math.max(1, totalFrames),
          cues,
          blocks,
          segments: segments.map((segment) => ({
            id: segment.id,
            startFrame: toFrame(segment.startFrame),
            endFrame: toFrame(segment.endFrame),
          })),
          words: artifacts.words,
          captions: artifacts.captionGroups.map((group) => ({
            text: group.text,
            highlights: group.highlights,
            startFrame: group.startFrame,
            endFrame: group.endFrame,
          })),
          markers,
          palette: preset.graphics?.palette ?? {},
          fontsDir: resolveFontsDir(context.repoRoot, context.env),
          stageDir,
        });
        publishFramingFactsOnPage(generated.pageFile, productionFraming);
        pages.push({
          relativePath: `${layer}/index.html`,
          label: layer,
          width: preset.format?.width ?? 1080,
          height: preset.format?.height ?? 1920,
          frames: pageFrames,
        });
      }
      const executablePath = resolveChromeExecutable(context.env);
      const runtimeScriptPath = resolveHyperframesRuntimeScript(context.repoRoot);
      if (executablePath === undefined) {
        findings.push(
          finding(CHECK_BROWSER_FAILED_CODE, {
            message: 'No Chrome browser was found for the check page audit.',
            hint: 'Run bash setup.sh so HyperFrames has a Chrome browser, then run cutwright check again.',
            data: { reason: 'no-browser' },
          }),
        );
      } else if (runtimeScriptPath === undefined) {
        findings.push(
          finding(CHECK_BROWSER_FAILED_CODE, {
            message:
              'The pinned HyperFrames browser runtime was not found for the check page audit.',
            hint: 'Run pnpm install --frozen-lockfile so the pinned HyperFrames package is present, then run cutwright check again.',
            data: { reason: 'no-hyperframes-runtime' },
          }),
        );
      } else {
        const snapshotDir = args.snapshots === true ? join(editDir, 'renders', 'check') : undefined;
        if (snapshotDir !== undefined) {
          mkdirSync(snapshotDir, { recursive: true });
        }
        const captureStillDir =
          snapshotDir ?? (finalAvailable ? join(scratchDir, 'parity-stills') : undefined);
        const snapshotStampsBefore = snapshotStillStamps(snapshotDir);
        try {
          pageAuditResult = await runPageAudits({
            executablePath,
            staticRoot: stageRoot,
            pages,
            safeZones,
            runtimeScriptPath,
            ...(snapshotDir === undefined ? {} : { snapshotDir }),
            ...(captureStillDir === undefined ? {} : { captureStillDir }),
            ...(context.signal === undefined ? {} : { signal: context.signal }),
          });
          findings.push(...pageAuditResult.findings);
        } catch (error) {
          if (error instanceof CutwrightError) {
            findings.push(error.finding);
          } else if (snapshotDir === undefined || context.signal?.aborted === true) {
            throw error;
          }
          // Build integrity (P7.13): a browser crash while capturing
          // requested stills is a hard stop. The crash finding names
          // the error, and every planned frame reports as missing
          // instead of the check silently shipping fewer stills.
          if (snapshotDir !== undefined && context.signal?.aborted !== true) {
            findings.push(browserCrashToFinding(error));
            findings.push(
              ...assertStillsCaptured({
                expectedFrames: [...new Set(pages.flatMap((page) => page.frames))].sort(
                  (left, right) => left - right,
                ),
                // runPageAudits throws before returning its partial
                // list, so read the stills this run already wrote; a
                // frame captured before the crash is not reported missing.
                capturedFrames: stillFramesWrittenSince(snapshotDir, snapshotStampsBefore),
              }),
            );
          }
        }
      }
      const framingSnapshots = await attachMatteAlpha(
        pageAuditResult.snapshots,
        artifacts.mattePath,
        scratchDir,
        context,
      );
      findings.push(...framingAuditFindings(framingSnapshots, safeZones, fps));
    }
    const mediaResult = await mediaAuditFindings(finalPath, preset, scratchDir, context);
    findings.push(...mediaResult.findings);
    // Still parity (P7.13): compare captured page stills against the
    // rendered final's frames at the same timeline frame. The still
    // capture runs on disk under the scratch folder, removed in finally.
    if (
      mediaResult.auditedFinal !== undefined &&
      mediaResult.durationFrames !== undefined &&
      pageAuditResult.capturedStills.length > 0
    ) {
      try {
        const stillsByFrame = new Map<number, Map<string, string>>();
        for (const still of pageAuditResult.capturedStills) {
          if (still.frame >= mediaResult.durationFrames) {
            continue;
          }
          const layerStillMap = stillsByFrame.get(still.frame) ?? new Map<string, string>();
          if (!layerStillMap.has(still.label)) {
            layerStillMap.set(still.label, still.path);
          }
          stillsByFrame.set(still.frame, layerStillMap);
        }
        const parityFrames = [...stillsByFrame.keys()].sort((left, right) => left - right);
        if (parityFrames.length > 0) {
          const videoFrames = await captureStills({
            inputPath: mediaResult.auditedFinal,
            outputDir: join(scratchDir, 'video-frames'),
            frames: parityFrames,
            ...(context.signal === undefined ? {} : { signal: context.signal }),
          });
          const videoByFrame = new Map(videoFrames.map((still) => [still.frame, still.path]));
          const baseByFrame = new Map<number, string>();
          if (artifacts.basePath !== undefined) {
            try {
              const baseFrames = await captureStills({
                inputPath: artifacts.basePath,
                outputDir: join(scratchDir, 'parity-base'),
                frames: parityFrames,
                ...(context.signal === undefined ? {} : { signal: context.signal }),
              });
              for (const still of baseFrames) {
                baseByFrame.set(still.frame, still.path);
              }
            } catch {
              // A missing base frame falls back to overlaying on the final.
            }
          }
          const matteByFrame = new Map<number, string>();
          if (artifacts.mattePath !== undefined) {
            try {
              const matteFrames = await captureStills({
                inputPath: artifacts.mattePath,
                outputDir: join(scratchDir, 'parity-matte'),
                frames: parityFrames,
                ...(context.signal === undefined ? {} : { signal: context.signal }),
              });
              for (const still of matteFrames) {
                matteByFrame.set(still.frame, still.path);
              }
            } catch {
              // A matte frame outside the artifact range leaves behind layers unchecked.
            }
          }
          const width = preset.format?.width ?? 1080;
          const height = preset.format?.height ?? 1920;
          for (const frame of parityFrames) {
            const layerStills = stillsByFrame.get(frame);
            const videoFramePath = videoByFrame.get(frame);
            if (layerStills === undefined || videoFramePath === undefined) {
              continue;
            }
            let candidateStillPath: string | undefined;
            const baseStillPath = baseByFrame.get(frame);
            if (baseStillPath !== undefined) {
              const candidateVideo = join(scratchDir, `parity-candidate-f${String(frame)}.mp4`);
              const matteStillPath = matteByFrame.get(frame);
              const composited = await compositeParityWithBase({
                layerStills,
                baseStillPath,
                ...(matteStillPath === undefined ? {} : { matteStillPath }),
                outputPath: candidateVideo,
                rate,
                width,
                height,
                ...(context.signal === undefined ? {} : { signal: context.signal }),
              });
              if (composited !== undefined) {
                const extracted = await captureStills({
                  inputPath: composited,
                  outputDir: join(scratchDir, `parity-candidate-frames-${String(frame)}`),
                  frames: [0],
                  ...(context.signal === undefined ? {} : { signal: context.signal }),
                });
                candidateStillPath = extracted[0]?.path;
              }
            } else {
              candidateStillPath = await compositeParityOverFinal({
                finalFramePath: videoFramePath,
                layerStills,
                outputPath: join(scratchDir, `parity-fallback-f${String(frame)}.png`),
                ...(context.signal === undefined ? {} : { signal: context.signal }),
              });
            }
            if (candidateStillPath === undefined) {
              continue;
            }
            findings.push(
              ...(await checkStillParity({
                frame,
                stillPath: candidateStillPath,
                videoFramePath,
                ...(context.signal === undefined ? {} : { signal: context.signal }),
              })),
            );
          }
        }
      } catch (error) {
        if (error instanceof CutwrightError) {
          findings.push(error.finding);
        } else {
          throw error;
        }
      }
    }
    // A rendered final counts as final only with a review sign-off
    // (P7.13): read the approvals the store recorded, treating a
    // missing or unreadable file as no approval rather than a pass.
    // An approval passes only when it names the final's variant and
    // its render fingerprint still matches the file on disk.
    let approvals: string[] = [];
    let finalVariantId: string | undefined;
    if (mediaResult.auditedFinal !== undefined) {
      try {
        const document = await readReviewNotesDocument(join(editDir, REVIEW_NOTES_FILENAME));
        const finalSha = await hashFileSha256(mediaResult.auditedFinal);
        const finalResolved = resolve(mediaResult.auditedFinal);
        const draftMatchesFinal = (draft: (typeof document.drafts)[string]): boolean =>
          draft.fileSha256 === finalSha || resolve(editDir, draft.videoPath) === finalResolved;
        for (const [variantId, draftId] of Object.entries(document.latestDraftByVariant)) {
          const draft = document.drafts[draftId];
          if (draft !== undefined && draftMatchesFinal(draft)) {
            finalVariantId = variantId;
            break;
          }
        }
        finalVariantId ??= Object.values(document.drafts).find(draftMatchesFinal)?.variantId;
        approvals = Object.entries(document.approvals)
          .filter(
            ([variantId, approval]) =>
              approval.variantId === variantId && approval.renderFingerprint === finalSha,
          )
          .map(([variantId]) => variantId);
      } catch {
        approvals = [];
      }
    }
    findings.push(
      ...auditReviewSignoff({
        claimsFinal: mediaResult.auditedFinal !== undefined,
        ...(finalVariantId === undefined ? {} : { variantId: finalVariantId }),
        approvals,
      }),
    );
    return {
      command,
      result: {
        edit: located.editFile,
        framesAudited: pageAuditResult.framesAudited,
        stills: pageAuditResult.stills,
        mediaAudited: mediaResult.auditedFinal !== undefined,
        ...(mediaResult.auditedFinal === undefined ? {} : { final: mediaResult.auditedFinal }),
        lintFindings: lintOutcome.findings.length,
      },
      findings: sortFindings(findings),
      humanLines: [
        `Checked ${located.editFile}: ${String(pageAuditResult.framesAudited)} page frame(s), ${mediaResult.auditedFinal === undefined ? 'no rendered final' : 'rendered final audited'}.`,
        ...(pageAuditResult.stills.length > 0
          ? [
              `Wrote ${String(pageAuditResult.stills.length)} snapshot still(s) under ${join(editDir, 'renders', 'check')}.`,
            ]
          : []),
      ],
    };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}
