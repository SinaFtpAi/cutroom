import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import { run } from '@cutwright/media';
import { CameraDocumentSchema } from '@cutwright/nodes';
import type { CameraDocument } from '@cutwright/nodes';
import type {
  CheckRect,
  FrameScaleSample,
  MatteScaleSample,
  MotionSample,
  PageFramingFacts,
  PageHeadTrack,
  PageSnapshot,
} from '@cutwright/qa';
import type { Edit } from '@cutwright/schema';
import { captionLinesToHtml } from '@cutwright/text';
import type { CaptionLine } from '@cutwright/text';

import type { CommandContext } from '../render.js';
import { readJsonArtifact } from './check-artifacts.js';
import type { PersistedCaptionGroup } from './check-artifacts.js';
import { CHECK_FFMPEG_MEMORY_MB } from './check-shared.js';

/**
 * Share of the composition height assumed between the top of the head
 * and the lower lip when reading camera rows: the head track stores the
 * head top only, while the lip gap guard needs the lower face edge.
 */
const HEAD_TOP_TO_LOWER_LIP_SHARE = 0.25;

/**
 * Production framing facts for the generated layer pages and per-frame
 * head tracks, derived from the real camera, edit and cue data so the
 * page guards run on real reels instead of only fixture markup.
 */
export interface ProductionFramingData {
  /** Global framing facts published on every generated page. */
  pageFacts: PageFramingFacts;
  /** Head-track values keyed by timeline frame. */
  headTracks: Map<number, PageHeadTrack>;
}

/**
 * Parses one persisted `camera.json` document at the file boundary.
 *
 * @param cameraPath - Persisted camera document path, when run state names one.
 * @returns The validated camera document, or undefined when absent or invalid.
 */
export function readPersistedCamera(cameraPath: string | undefined): CameraDocument | undefined {
  if (cameraPath === undefined) {
    return undefined;
  }
  const parsed = CameraDocumentSchema.safeParse(readJsonArtifact(cameraPath));
  return parsed.success ? parsed.data : undefined;
}

/**
 * Reads optional head rows from a persisted head-track JSON document
 * (the camera row path is preferred when both exist).
 *
 * @param headPath - Persisted head JSON path, when run state names one.
 * @param pageHeight - Composition height in pixels.
 * @returns Head top and lower lip values keyed by timeline frame.
 */
function readPersistedHeadTracks(
  headPath: string | undefined,
  pageHeight: number,
): Map<number, PageHeadTrack> {
  const tracks = new Map<number, PageHeadTrack>();
  if (headPath === undefined) {
    return tracks;
  }
  const document = readJsonArtifact(headPath);
  if (typeof document !== 'object' || document === null) {
    return tracks;
  }
  const record = document as Record<string, unknown>;
  const frames = record.frames;
  if (!Array.isArray(frames)) {
    return tracks;
  }
  const sourceHeight =
    typeof record.height === 'number' && record.height > 0 ? record.height : pageHeight;
  frames.forEach((entry, index) => {
    let frame = index;
    let headTopY: number | undefined;
    if (Array.isArray(entry)) {
      const top: unknown = (entry as unknown[])[0];
      if (typeof top === 'number' && Number.isFinite(top)) {
        headTopY = (top / sourceHeight) * pageHeight;
      }
    } else if (typeof entry === 'object' && entry !== null) {
      const row = entry as Record<string, unknown>;
      if (typeof row.frame === 'number' && Number.isInteger(row.frame)) {
        frame = row.frame;
      }
      if (typeof row.y_share === 'number' && Number.isFinite(row.y_share)) {
        headTopY = row.y_share * pageHeight;
      }
    }
    if (headTopY !== undefined) {
      tracks.set(frame, {
        headTopY,
        lowerLipY: headTopY + pageHeight * HEAD_TOP_TO_LOWER_LIP_SHARE,
      });
    }
  });
  return tracks;
}

/**
 * Maps one camera layout id to its explicit background treatment: P is
 * the full-frame paper sheet, S the split wall layout, and F the
 * full-frame room layout. Every shot of a reel must share one treatment.
 *
 * @param layout - Camera layout id from a shot or camera row.
 * @returns The background treatment name.
 */
function backgroundTreatmentForLayout(layout: string): string {
  if (layout === 'P') {
    return 'paper';
  }
  if (layout === 'S') {
    return 'wall';
  }
  if (layout === 'F') {
    return 'room';
  }
  return layout;
}

/**
 * Builds the framing facts a real `cutwright check` run publishes on its
 * generated layer pages. Camera rows supply per-layout shot scales,
 * frame-0 scale, motion samples and head tracks; edit shots are the
 * fallback when no camera artifact was persisted yet. Background
 * treatment comes from the declared layout per shot, never from cue
 * block names, so captions and graphic cues do not invent a second
 * treatment. Reel-only scale and treatment guards publish only for
 * reel edits, so stories with intentional zoom steps stay clean.
 *
 * @param options - Edit, camera document, head path and page height.
 * @returns Page framing facts and per-frame head tracks.
 */
export function buildProductionFramingData(options: {
  edit: Edit;
  camera: CameraDocument | undefined;
  headPath: string | undefined;
  pageHeight: number;
}): ProductionFramingData {
  const { edit, camera, headPath, pageHeight } = options;
  const matteScales: MatteScaleSample[] = [];
  const frameScales: FrameScaleSample[] = [];
  const motionSamples: MotionSample[] = [];
  const headTracks = new Map<number, PageHeadTrack>();
  const treatments = new Set<string>();
  const segmentList = Array.isArray(edit.segments) ? edit.segments : [];
  const isReel = edit.kind === 'reel';
  if (camera !== undefined && camera.rows.length > 0) {
    for (const row of camera.rows) {
      if (row.f === row.shot_f0 && isReel) {
        matteScales.push({ layoutId: row.layout, matteScale: row.zoom });
      }
      if (isReel) {
        treatments.add(backgroundTreatmentForLayout(row.layout));
      }
      if (row.head_top !== null) {
        headTracks.set(row.f, {
          headTopY: row.head_top,
          lowerLipY: row.head_top + pageHeight * HEAD_TOP_TO_LOWER_LIP_SHARE,
        });
      }
      motionSamples.push({
        frame: row.f,
        x: row.x0,
        y: row.y0,
        run: `${row.seg}\u0000${String(row.shot)}`,
      });
    }
    const firstRow = camera.rows[0];
    if (firstRow !== undefined) {
      frameScales.push({ frame: 0, scale: firstRow.zoom });
    }
  } else {
    let layout = 'F';
    let firstShotZoom: number | undefined;
    for (const segment of segmentList) {
      const shots = segment.shots ?? [];
      for (const shot of shots) {
        if (shot.layout !== undefined) {
          layout = shot.layout;
        }
        const zoom = shot.zoom ?? 1;
        firstShotZoom ??= zoom;
        if (isReel) {
          matteScales.push({ layoutId: layout, matteScale: zoom });
          treatments.add(backgroundTreatmentForLayout(layout));
        }
      }
    }
    if (firstShotZoom !== undefined) {
      frameScales.push({ frame: 0, scale: firstShotZoom });
    }
    if (headTracks.size === 0) {
      for (const [frame, track] of readPersistedHeadTracks(headPath, pageHeight)) {
        headTracks.set(frame, track);
      }
    }
  }
  const dedupeMatteScales = new Map<string, MatteScaleSample>();
  for (const sample of matteScales) {
    dedupeMatteScales.set(`${sample.layoutId}\u0000${String(sample.matteScale)}`, sample);
  }
  const pageFacts: PageFramingFacts = {
    ...(dedupeMatteScales.size === 0 ? {} : { matteScales: [...dedupeMatteScales.values()] }),
    ...(treatments.size === 0 ? {} : { backgroundTreatments: [...treatments] }),
    ...(frameScales.length === 0 ? {} : { frameScales }),
    ...(motionSamples.length === 0 ? {} : { motionSamples }),
  };
  return { pageFacts, headTracks };
}

/**
 * Appends the production framing publication to one generated layer
 * page, so the browser extractor reads the same facts shape the seeds
 * use, with the head track switched per sampled frame.
 *
 * @param pageFile - Generated layer page path.
 * @param data - Production framing facts and head tracks.
 */
export function publishFramingFactsOnPage(pageFile: string, data: ProductionFramingData): void {
  const headMap: Record<string, PageHeadTrack> = {};
  for (const [frame, track] of [...data.headTracks.entries()].sort(
    (left, right) => left[0] - right[0],
  )) {
    headMap[String(frame)] = track;
  }
  const safeJson = (value: unknown): string =>
    JSON.stringify(value).replaceAll('</script', '<\\/script');
  const script =
    `<script>(function(){var facts=${safeJson(data.pageFacts)};` +
    `var tracks=${safeJson(headMap)};` +
    `window.__CUTWRIGHT_FRAMING__=facts;` +
    `window.__CUTWRIGHT_APPLY_FRAMING__=function(frame){` +
    `var track=tracks[String(Math.round(frame))];` +
    `if(track){facts.headTrack=track;}else{delete facts.headTrack;}` +
    `};})();</script>`;
  const html = readFileSync(pageFile, 'utf8');
  const withFacts = html.includes('</body>')
    ? html.replace('</body>', `${script}</body>`)
    : `${html}${script}`;
  writeFileSync(pageFile, withFacts, 'utf8');
}

/**
 * Computes the mean person-matte alpha fraction inside one rectangle of
 * a composition-sized grayscale frame.
 *
 * @param pixels - Gray alpha bytes, width times height.
 * @param width - Frame width in pixels.
 * @param height - Frame height in pixels.
 * @param rect - Element bounding box in composition pixels.
 * @returns Mean alpha share from 0 to 1.
 */
function meanMatteAlphaInRect(
  pixels: Uint8Array,
  width: number,
  height: number,
  rect: CheckRect,
): number {
  const left = Math.max(0, Math.min(width, Math.floor(rect.x)));
  const top = Math.max(0, Math.min(height, Math.floor(rect.y)));
  const right = Math.max(left, Math.min(width, Math.ceil(rect.x + rect.width)));
  const bottom = Math.max(top, Math.min(height, Math.ceil(rect.y + rect.height)));
  const count = (right - left) * (bottom - top);
  if (count <= 0) {
    return 0;
  }
  let total = 0;
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      total += pixels[y * width + x] ?? 0;
    }
  }
  return total / (count * 255);
}

/**
 * Attaches measured person-matte coverage to every framed element in
 * the page snapshots from the persisted matte alpha video. A missing
 * or unreadable matte skips measurement instead of guessing a value.
 *
 * @param snapshots - Page snapshots captured for framing audits.
 * @param mattePath - Persisted matte alpha video path, when present.
 * @param scratchDir - Scratch folder for extracted gray frames.
 * @param context - Run context for ffmpeg and cancellation.
 * @returns Snapshots with measured matte coverage where available.
 */
export async function attachMatteAlpha(
  snapshots: readonly PageSnapshot[],
  mattePath: string | undefined,
  scratchDir: string,
  context: CommandContext,
): Promise<PageSnapshot[]> {
  if (mattePath === undefined) {
    return [...snapshots];
  }
  const frameCache = new Map<string, Uint8Array | undefined>();
  const framePixels = async (snapshot: PageSnapshot): Promise<Uint8Array | undefined> => {
    const key = `${String(snapshot.frame)}:${String(snapshot.width)}x${String(snapshot.height)}`;
    if (frameCache.has(key)) {
      return frameCache.get(key);
    }
    const rawPath = join(
      scratchDir,
      `matte-${String(snapshot.frame)}-${String(snapshot.width)}x${String(snapshot.height)}.gray`,
    );
    try {
      await run(
        'ffmpeg',
        [
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-i',
          mattePath,
          '-vf',
          `select='eq(n\\,${String(snapshot.frame)})',scale=${String(snapshot.width)}:${String(snapshot.height)},format=gray`,
          '-frames:v',
          '1',
          '-f',
          'rawvideo',
          rawPath,
        ],
        {
          memoryMb: CHECK_FFMPEG_MEMORY_MB,
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        },
      );
      const bytes = new Uint8Array(readFileSync(rawPath));
      const pixels = bytes.length >= snapshot.width * snapshot.height ? bytes : undefined;
      frameCache.set(key, pixels);
      return pixels;
    } catch {
      // A matte frame outside the artifact range leaves the guard skipped.
      frameCache.set(key, undefined);
      return undefined;
    }
  };
  const enriched: PageSnapshot[] = [];
  for (const snapshot of snapshots) {
    if (!snapshot.elements.some((element) => element.framingRole !== undefined)) {
      enriched.push(snapshot);
      continue;
    }
    const pixels = await framePixels(snapshot);
    if (pixels === undefined) {
      enriched.push(snapshot);
      continue;
    }
    enriched.push({
      ...snapshot,
      elements: snapshot.elements.map((element) =>
        element.framingRole === undefined
          ? element
          : {
              ...element,
              matteAlphaFraction: meanMatteAlphaInRect(
                pixels,
                snapshot.width,
                snapshot.height,
                element.rect,
              ),
            },
      ),
    });
  }
  return enriched;
}

/**
 * Builds the caption lines HTML for one caption-block cue from the
 * persisted caption groups that overlap its frame window. Returns
 * undefined when no group overlaps, so the block keeps its authored
 * default, and falls back to plain text lines when a highlight phrase
 * cannot resolve instead of failing the whole check.
 *
 * @param groups - Persisted caption groups in timeline frames.
 * @param startFrame - Cue start frame, inclusive.
 * @param endFrame - Cue end frame, exclusive.
 * @returns Caption lines HTML, or undefined when the cue has no captions.
 */
export function captionLinesHtmlFor(
  groups: readonly PersistedCaptionGroup[],
  startFrame: number,
  endFrame: number,
): string | undefined {
  const lines: CaptionLine[] = groups
    .filter((group) => group.startFrame < endFrame && group.endFrame > startFrame)
    .sort((left, right) => left.startFrame - right.startFrame)
    .map((group) => ({ text: group.text, highlights: group.highlights }));
  if (lines.length === 0) {
    return undefined;
  }
  try {
    return captionLinesToHtml(lines);
  } catch (error) {
    if (!(error instanceof CutwrightError)) {
      throw error;
    }
    return captionLinesToHtml(lines.map((line) => ({ text: line.text })));
  }
}
