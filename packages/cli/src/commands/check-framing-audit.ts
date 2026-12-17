import { existsSync } from 'node:fs';

import { CutwrightError, flatten, rangeOf } from '@cutwright/core';
import type { Finding, Stack, Timeline, Track } from '@cutwright/core';
import { readMeasuredTimeline } from '@cutwright/nodes';
import {
  auditFirstFrameFullScale,
  auditHeadTrackGaps,
  auditLabelOverlaps,
  auditLabelSizes,
  auditMatteAlphaOverlap,
  auditMotionJerk,
  auditSafeZoneFill,
  auditSingleBackgroundTreatment,
  auditSingleMatteScalePerLayout,
  auditStaticHolds,
  safeZoneInSnapshotSpace,
} from '@cutwright/qa';
import type {
  CheckRect,
  ExportSafeZone,
  FrameScaleSample,
  HeadTrackRow,
  LabelBox,
  LabelSizeInput,
  MatteScaleSample,
  MotionSample,
  PageSnapshot,
  StaticHoldSpan,
} from '@cutwright/qa';

/** One line's audio window on the timeline, in whole frames. */
export interface LineAudioWindow {
  /** First audio frame of the line, inclusive. */
  startFrame: number;
  /** First frame after the line's audio, exclusive. */
  endFrame: number;
}

/**
 * Collects each line's audio clip windows from a measured timeline's
 * enabled Audio tracks, keyed by clip name (the line id). Audio clips
 * in a J-cut or L-cut sit at different frames from the line's video
 * clip, so the framing guard needs these real windows instead of the
 * picture span.
 *
 * @param timeline - Validated measured timeline document.
 * @returns Audio windows keyed by line id.
 */
function collectAudioClipWindows(timeline: Timeline): Map<string, LineAudioWindow> {
  const windows = new Map<string, LineAudioWindow>();
  const addWindow = (lineId: string, startFrame: number, endFrame: number): void => {
    const existing = windows.get(lineId);
    windows.set(lineId, {
      startFrame: existing === undefined ? startFrame : Math.min(existing.startFrame, startFrame),
      endFrame: existing === undefined ? endFrame : Math.max(existing.endFrame, endFrame),
    });
  };
  const visitTrack = (track: Track, baseOffset: number): void => {
    if (!track.enabled || track.kind !== 'Audio') {
      return;
    }
    const flattened = flatten(track);
    for (const child of flattened.children) {
      if (child.type === 'Clip' && child.kind === 'media' && child.name !== '') {
        const placed = rangeOf(flattened, child);
        addWindow(child.name, baseOffset + Number(placed.start), baseOffset + Number(placed.end));
      } else if (child.type === 'Stack') {
        const placed = rangeOf(flattened, child);
        visitStack(child, baseOffset + Number(placed.start));
      }
    }
  };
  const visitStack = (stack: Stack, baseOffset: number): void => {
    for (const child of stack.children) {
      if (child.type === 'Track') {
        visitTrack(child, baseOffset);
      } else {
        visitStack(child, baseOffset);
      }
    }
  };
  visitStack(timeline.tracks, 0);
  return windows;
}

/**
 * Reads the edit's measured timeline when it exists and returns each
 * line's audio window. A missing timeline falls back to picture spans;
 * an unreadable or corrupt timeline reports its registered error so a
 * bad artifact is never silently ignored.
 *
 * @param timelinePath - Measured timeline path, from the generation or `edit/timeline.json`.
 * @returns Audio windows by line id and any read finding.
 */
export async function loadLineAudioWindows(timelinePath: string): Promise<{
  windows: Map<string, LineAudioWindow>;
  findings: Finding[];
}> {
  if (!existsSync(timelinePath)) {
    return { windows: new Map(), findings: [] };
  }
  try {
    const timeline = await readMeasuredTimeline(timelinePath);
    return { windows: collectAudioClipWindows(timeline), findings: [] };
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { windows: new Map(), findings: [error.finding] };
    }
    throw error;
  }
}
/**
 * Runs the P7.13 framing guards over the collected page snapshots:
 * matte overlap, label overlaps and sizes, safe-zone band fill, lip
 * and head gaps, matte scale and background treatment consistency,
 * first-frame scale, static holds and motion jerk. Guards skip facts
 * the page did not publish, so an unmeasured reel reports nothing
 * instead of guessing.
 *
 * @param snapshots - Page snapshots in page and frame order.
 * @param safeZones - Export safe zones the page must respect.
 * @param fps - Timeline frame rate.
 * @returns Every framing finding for the audited snapshots.
 */
export function framingAuditFindings(
  snapshots: readonly PageSnapshot[],
  safeZones: readonly ExportSafeZone[],
  fps: number,
): Finding[] {
  const findings: Finding[] = [];
  const matteScales = new Map<string, MatteScaleSample>();
  const backgroundTreatments = new Set<string>();
  const frameScales = new Map<string, FrameScaleSample>();
  const staticHolds = new Map<string, StaticHoldSpan>();
  const motionSamples = new Map<number, MotionSample>();
  const headRows: HeadTrackRow[] = [];
  for (const snapshot of snapshots) {
    const labels: LabelBox[] = [];
    const shapes: LabelBox[] = [];
    const sizes: LabelSizeInput[] = [];
    const bandRects: CheckRect[] = [];
    let captionTopY: number | undefined;
    let panelBottomY: number | undefined;
    const headTopY = snapshot.framing?.headTrack?.headTopY;
    for (const element of snapshot.elements) {
      if (element.matteAlphaFraction !== undefined) {
        findings.push(
          ...auditMatteAlphaOverlap({
            frame: snapshot.frame,
            selector: element.selector,
            rect: element.rect,
            matteAlphaFraction: element.matteAlphaFraction,
          }),
        );
      }
      if (element.framingRole === 'label') {
        labels.push({
          selector: element.selector,
          rect: element.rect,
          ...(element.parentPanelSelector === undefined
            ? {}
            : { parentPanelSelector: element.parentPanelSelector }),
        });
        sizes.push({
          selector: element.selector,
          kind: 'label',
          fontSizePx: element.style.fontSizePx,
        });
      } else if (element.framingRole === 'panel') {
        shapes.push({ selector: element.selector, rect: element.rect });
        // A panel container whose text lives in child labels has no direct
        // text of its own, so its inherited font size is not panel text size.
        if (element.text !== '') {
          sizes.push({
            selector: element.selector,
            kind: 'panel',
            fontSizePx: element.style.fontSizePx,
          });
        }
        const bottom = element.rect.y + element.rect.height;
        // Only a panel above the head is measured for the head gap: an
        // ordinary lower-third card below the face must not read as a
        // negative gap against the head track.
        if (headTopY === undefined || bottom <= headTopY) {
          panelBottomY = panelBottomY === undefined ? bottom : Math.max(panelBottomY, bottom);
        }
      } else if (element.framingRole === 'shape') {
        shapes.push({ selector: element.selector, rect: element.rect });
      } else if (element.framingRole === 'band') {
        bandRects.push(element.rect);
      }
      if (
        element.isCaption &&
        (element.captionBoxId === undefined || element.captionBoxId === element.selector)
      ) {
        captionTopY =
          captionTopY === undefined ? element.rect.y : Math.min(captionTopY, element.rect.y);
      }
    }
    if (labels.length > 0 || shapes.length > 0) {
      findings.push(...auditLabelOverlaps({ frame: snapshot.frame, labels, shapes }));
    }
    if (sizes.length > 0) {
      findings.push(...auditLabelSizes({ frame: snapshot.frame, labels: sizes }));
    }
    if (bandRects.length > 0) {
      for (const zone of safeZones) {
        findings.push(
          ...auditSafeZoneFill({
            frame: snapshot.frame,
            safeZone: safeZoneInSnapshotSpace(zone, snapshot.width, snapshot.height),
            bandRects,
          }),
        );
      }
    }
    const framing = snapshot.framing;
    if (framing?.headTrack !== undefined) {
      headRows.push({
        frame: snapshot.frame,
        lowerLipY: framing.headTrack.lowerLipY,
        headTopY: framing.headTrack.headTopY,
        ...(captionTopY === undefined ? {} : { captionTopY }),
        ...(panelBottomY === undefined ? {} : { panelBottomY }),
      });
    }
    for (const sample of framing?.matteScales ?? []) {
      matteScales.set(`${sample.layoutId}\u0000${String(sample.matteScale)}`, sample);
    }
    for (const treatment of framing?.backgroundTreatments ?? []) {
      backgroundTreatments.add(treatment);
    }
    for (const sample of framing?.frameScales ?? []) {
      frameScales.set(`${String(sample.frame)}\u0000${String(sample.scale)}`, sample);
    }
    for (const hold of framing?.staticHolds ?? []) {
      staticHolds.set(
        `${hold.label}\u0000${String(hold.startFrame)}\u0000${String(hold.endFrame)}`,
        hold,
      );
    }
    for (const sample of framing?.motionSamples ?? []) {
      motionSamples.set(sample.frame, sample);
    }
  }
  // Measure static holds from rendered band/panel geometry across the
  // sampled frames. A frozen band under a drifting camera still holds,
  // while a locked camera over animated graphics is not a picture hold;
  // elements hidden at opacity 0 are absent from snapshots, so presence
  // across samples also proves opacity stayed visible.
  const snapshotsByPage = new Map<string, PageSnapshot[]>();
  for (const snapshot of snapshots) {
    const pageSnapshots = snapshotsByPage.get(snapshot.page) ?? [];
    pageSnapshots.push(snapshot);
    snapshotsByPage.set(snapshot.page, pageSnapshots);
  }
  const sameRect = (left: CheckRect, right: CheckRect): boolean =>
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height;
  const recordHold = (selector: string, state: { startFrame: number; lastFrame: number }): void => {
    const hold: StaticHoldSpan = {
      label: selector,
      startFrame: state.startFrame,
      endFrame: state.lastFrame + 1,
    };
    staticHolds.set(
      `${hold.label}\u0000${String(hold.startFrame)}\u0000${String(hold.endFrame)}`,
      hold,
    );
  };
  for (const pageSnapshots of snapshotsByPage.values()) {
    pageSnapshots.sort((left, right) => left.frame - right.frame);
    const active = new Map<string, { rect: CheckRect; startFrame: number; lastFrame: number }>();
    for (const snapshot of pageSnapshots) {
      const current = new Map<string, CheckRect>();
      for (const element of snapshot.elements) {
        if (element.framingRole !== 'band' && element.framingRole !== 'panel') {
          continue;
        }
        current.set(element.selector, element.rect);
      }
      for (const [selector, state] of [...active.entries()]) {
        const rect = current.get(selector);
        if (rect !== undefined && sameRect(rect, state.rect) && snapshot.frame > state.lastFrame) {
          state.lastFrame = snapshot.frame;
          continue;
        }
        recordHold(selector, state);
        active.delete(selector);
      }
      for (const [selector, rect] of current) {
        if (!active.has(selector)) {
          active.set(selector, { rect, startFrame: snapshot.frame, lastFrame: snapshot.frame });
        }
      }
    }
    for (const [selector, state] of active) {
      recordHold(selector, state);
    }
  }
  findings.push(...auditHeadTrackGaps(headRows));
  findings.push(...auditSingleMatteScalePerLayout([...matteScales.values()]));
  findings.push(...auditSingleBackgroundTreatment([...backgroundTreatments]));
  findings.push(
    ...auditFirstFrameFullScale(
      [...frameScales.values()].sort((left, right) => left.frame - right.frame),
    ),
  );
  findings.push(
    ...auditStaticHolds(
      [...staticHolds.values()].sort(
        (left, right) =>
          left.startFrame - right.startFrame || left.label.localeCompare(right.label),
      ),
      fps,
    ),
  );
  findings.push(
    ...auditMotionJerk([...motionSamples.values()].sort((left, right) => left.frame - right.frame)),
  );
  return findings;
}
