import { readFile } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';

import { z } from 'zod';

import type { Cue } from '@cutwright/schema';

import { finding } from '../findings.js';
import type { Finding } from '../findings.js';
import type { Frame } from '../time.js';
import type { MigrationReportEntry } from './cut.js';
import { readOldTextFile } from './captions.js';

/**
 * One block a P5.07 scene mapping places: the series block and the
 * variables the scene map gives it. Omitted variables keep the block's
 * own manifest default.
 */
export interface SceneCueTemplate {
  /** Series block manifest name, such as `series/server`. */
  block: string;
  /** Block variables from the scene map. */
  vars?: Record<string, unknown>;
}

/**
 * The P5.07 mapping of one `scenes.js` scene to series block cues.
 */
export interface SceneMapEntry {
  /**
   * Markers the scene body must carry for this mapping to apply, such as
   * the anchor identifiers or helper calls unique to the reel the P5.07
   * port studied. A scene without them is reported unmapped instead of
   * receiving another reel's values.
   */
  requires: readonly string[];
  /** Cues placed at the scene's segment start, in map order. */
  cues: readonly SceneCueTemplate[];
}

/**
 * The series scene map from `blocks/series/SCENE-MAP.md` (task P5.07):
 * every scene id, the anchor identifiers its body carries, and the
 * series block cues that express it. State changes the old scene
 * animated mid-cue are not variables here; the map's final state is
 * used, and the scene map's named gaps stay documented there.
 */
export const SERIES_SCENE_MAP: Readonly<Record<string, SceneMapEntry>> = {
  L01: {
    requires: ['l1_20'],
    cues: [
      { block: 'series/server', vars: { state: 'ok', x: 215, y: 385, scale_pct: 86 } },
      { block: 'series/flow', vars: { x: 310, y: 385, x2: 470, y2: 385, tone: 'ok' } },
      { block: 'series/spark', vars: { value: '20×', x: 685, y: 455, tone: 'ok' } },
    ],
  },
  L02: {
    requires: ['l2_core', 'l2_gb'],
    cues: [
      { block: 'series/panel', vars: { x: 96, y: 235, width: 420, height: 390 } },
      { block: 'series/panel', vars: { x: 564, y: 235, width: 420, height: 390 } },
      { block: 'series/server', vars: { x: 306, y: 430, accent: 'blue' } },
      { block: 'series/flow', vars: { x: 410, y: 430, x2: 564, y2: 430, tone: 'blue' } },
      { block: 'series/counter', vars: { value: '1', fa_label: 'هسته', x: 774, y: 452 } },
      { block: 'series/counter', vars: { value: '2', unit: 'GB', x: 306, y: 452 } },
    ],
  },
  L01B: {
    requires: ['l1b_1400'],
    cues: [
      {
        block: 'series/bar-compare',
        vars: {
          old_value: 70,
          old_unit: '/s',
          new_value: 1400,
          new_unit: '/s',
          scale_max: 1400,
          x: 540,
          y: 400,
        },
      },
      { block: 'series/server', vars: { x: 880, y: 285, state: 'ok' } },
      { block: 'series/flow', vars: { x: 460, y: 285, x2: 790, y2: 285 } },
    ],
  },
  L04: {
    requires: ['l4_1400'],
    cues: [
      {
        block: 'series/bar-compare',
        vars: {
          old_value: 70,
          old_unit: '/s',
          new_value: 1400,
          new_unit: '/s',
          scale_max: 1400,
          x: 540,
          y: 400,
        },
      },
      { block: 'series/server', vars: { x: 880, y: 285, state: 'ok' } },
      { block: 'series/flow', vars: { x: 460, y: 285, x2: 790, y2: 285 } },
    ],
  },
  L02B: {
    requires: ['l2b_code'],
    cues: [
      { block: 'series/panel', vars: { x: 96, y: 240, width: 390, height: 380, tone: 'blue' } },
      { block: 'series/server', vars: { x: 291, y: 370, accent: 'blue', scale_pct: 80 } },
      { block: 'series/gear', vars: { x: 210, y: 535, radius: 34, tone: 'blue' } },
      { block: 'series/counter', vars: { value: '1', x: 330, y: 566 } },
      { block: 'series/flow', vars: { x: 486, y: 430, x2: 594, y2: 430 } },
      { block: 'series/chip', vars: { label: '</>', x: 789, y: 430, width: 360, height: 150 } },
    ],
  },
  L03: {
    requires: ['drawBrowser(ctx, 220, 405'],
    cues: [
      { block: 'series/browser', vars: { x: 110, y: 310, width: 220, height: 190, tone: 'blue' } },
      { block: 'series/server', vars: { x: 860, y: 405, accent: 'blue' } },
      { block: 'series/flow', vars: { x: 340, y: 385, x2: 760, y2: 385 } },
      { block: 'series/flow', vars: { x: 340, y: 430, x2: 760, y2: 430 } },
      { block: 'series/magnifier', vars: { x: 540, y: 405, radius: 34, tone: 'blue' } },
    ],
  },
  L05: {
    requires: ['l5_280', 'l5_13'],
    cues: [
      { block: 'series/browser', vars: { x: 105, y: 290, width: 220, height: 190, tone: 'ok' } },
      { block: 'series/flow', vars: { x: 330, y: 385, x2: 470, y2: 385 } },
      {
        block: 'series/bar-compare',
        vars: {
          old_value: 280,
          old_unit: 'ms',
          new_value: 13,
          new_unit: 'ms',
          scale_max: 280,
          x: 540,
          y: 400,
        },
      },
    ],
  },
  L06: {
    requires: ['l6_where'],
    cues: [
      { block: 'series/counter', vars: { value: '?', tone: 'blue', x: 540, y: 525 } },
      { block: 'series/magnifier', vars: { x: 540, y: 430, radius: 52, tone: 'ok' } },
    ],
  },
  L07: {
    requires: ['l7_3'],
    cues: [
      { block: 'series/browser', vars: { x: 435, y: 220, width: 210, height: 140, tone: 'blue' } },
      { block: 'series/panel', vars: { x: 215, y: 430, width: 228, height: 114 } },
      { block: 'series/panel', vars: { x: 540, y: 430, width: 228, height: 114 } },
      { block: 'series/panel', vars: { x: 865, y: 430, width: 228, height: 114 } },
      { block: 'series/gear', vars: { x: 215, y: 430, radius: 30 } },
      { block: 'series/gear', vars: { x: 540, y: 430, radius: 30 } },
      { block: 'series/gear', vars: { x: 865, y: 430, radius: 30 } },
      { block: 'series/flow', vars: { x: 443, y: 430, x2: 540, y2: 430 } },
      { block: 'series/flow', vars: { x: 768, y: 430, x2: 865, y2: 430 } },
    ],
  },
  L08: {
    requires: ['l8_nx'],
    cues: [
      {
        block: 'series/chip',
        vars: { label: 'Next.js', x: 215, y: 430, width: 228, height: 114, tone: 'bad' },
      },
      {
        block: 'series/chip',
        vars: { label: 'Django', x: 540, y: 430, width: 228, height: 114, tone: 'bad' },
      },
      {
        block: 'series/chip',
        vars: { label: 'Postgres', x: 865, y: 430, width: 228, height: 114, tone: 'bad' },
      },
      { block: 'series/flow', vars: { x: 329, y: 430, x2: 426, y2: 430, tone: 'bad' } },
      { block: 'series/flow', vars: { x: 654, y: 430, x2: 751, y2: 430, tone: 'bad' } },
      { block: 'series/page-glyph', vars: { x: 189, y: 260, width: 52, height: 68, tone: 'bad' } },
      { block: 'series/gear', vars: { x: 540, y: 295, radius: 30, tone: 'bad' } },
      { block: 'series/db', vars: { x: 865, y: 295, fill_pct: 80, scale_pct: 54, tone: 'bad' } },
    ],
  },
  L09: {
    requires: ['l9_talk'],
    cues: [
      { block: 'series/chip', vars: { label: 'Next.js', x: 215, y: 434, width: 228, height: 114 } },
      { block: 'series/chip', vars: { label: 'Django', x: 540, y: 434, width: 228, height: 114 } },
      {
        block: 'series/chip',
        vars: { label: 'Postgres', x: 865, y: 434, width: 228, height: 114 },
      },
      { block: 'series/flow', vars: { x: 329, y: 434, x2: 426, y2: 434 } },
      { block: 'series/flow', vars: { x: 654, y: 434, x2: 751, y2: 434 } },
      { block: 'series/flow', vars: { x: 215, y: 345, x2: 865, y2: 345, tone: 'bad' } },
    ],
  },
  L10: {
    requires: ['l10_rust'],
    cues: [
      { block: 'series/chip', vars: { label: 'Next.js', x: 215, y: 435, width: 228, height: 114 } },
      { block: 'series/chip', vars: { label: 'Django', x: 540, y: 435, width: 228, height: 114 } },
      {
        block: 'series/chip',
        vars: { label: 'Postgres', x: 865, y: 435, width: 228, height: 114 },
      },
      { block: 'series/gear', vars: { x: 540, y: 435, radius: 50, tone: 'brand' } },
      {
        block: 'series/chip',
        vars: { label: 'Rust', x: 540, y: 435, width: 360, height: 152, tone: 'ok' },
      },
      { block: 'series/gear', vars: { x: 290, y: 435, radius: 50, tone: 'ok' } },
      { block: 'series/gear', vars: { x: 790, y: 435, radius: 50, tone: 'ok' } },
      { block: 'series/spark', vars: { value: 'Rust', x: 540, y: 545 } },
      { block: 'series/check', vars: { x: 540, y: 282, radius: 30 } },
    ],
  },
  L11: {
    requires: ['l11_sq', 'l11_in'],
    cues: [
      { block: 'series/panel', vars: { x: 220, y: 250, width: 460, height: 370, tone: 'ok' } },
      { block: 'series/db', vars: { fill_pct: 85, scale_pct: 74, tone: 'ok' } },
      { block: 'series/flow', vars: { x: 680, y: 435, x2: 790, y2: 435, tone: 'dim' } },
      { block: 'series/panel', vars: { x: 790, y: 365, width: 160, height: 140, tone: 'bad' } },
      { block: 'series/cross', vars: { x: 870, y: 435, radius: 42, tone: 'bad' } },
    ],
  },
  L12: {
    requires: ['l12_tpl', 'l12_build'],
    cues: [
      {
        block: 'series/chip',
        vars: { label: 'template', x: 240, y: 435, width: 250, height: 128 },
      },
      { block: 'series/flow', vars: { x: 365, y: 435, x2: 470, y2: 435 } },
      { block: 'series/gear', vars: { x: 540, y: 435, radius: 56 } },
      { block: 'series/flow', vars: { x: 610, y: 435, x2: 705, y2: 435 } },
      { block: 'series/page-glyph', vars: { x: 720, y: 435, width: 72, height: 92 } },
      { block: 'series/page-glyph', vars: { x: 774, y: 435, width: 72, height: 92 } },
      { block: 'series/page-glyph', vars: { x: 828, y: 435, width: 72, height: 92 } },
      { block: 'series/check', vars: { x: 922, y: 325, radius: 26 } },
    ],
  },
  L13: {
    requires: ['l13_14', 'l13_less'],
    cues: [
      { block: 'series/panel', vars: { x: 96, y: 260, width: 260, height: 240 } },
      { block: 'series/gear', vars: { x: 226, y: 355, radius: 50 } },
      {
        block: 'series/bar-compare',
        vars: {
          old_value: 14,
          old_unit: 'ms',
          new_value: 1,
          new_unit: 'ms',
          scale_max: 14,
          x: 540,
          y: 400,
        },
      },
    ],
  },
  L14: {
    requires: ['l14_light'],
    cues: [
      { block: 'series/user', vars: { x: 215, y: 435, radius: 44 } },
      { block: 'series/flow', vars: { x: 295, y: 435, x2: 585, y2: 435 } },
      { block: 'series/browser', vars: { x: 635, y: 335, width: 250, height: 200 } },
      { block: 'series/spark', vars: { x: 635, y: 260 } },
    ],
  },
  L14Ba: {
    requires: ['pageGlyph(ctx, 455, 290'],
    cues: [
      { block: 'series/flow', vars: { x: 180, y: 430, x2: 420, y2: 430 } },
      { block: 'series/page-glyph', vars: { x: 455, y: 290, width: 170, height: 220 } },
      { block: 'series/flow', vars: { x: 660, y: 430, x2: 900, y2: 430 } },
    ],
  },
  L14Bb: {
    requires: ['l14_10', 'l14_js'],
    cues: [
      { block: 'series/panel', vars: { x: 96, y: 235, width: 420, height: 390 } },
      { block: 'series/panel', vars: { x: 564, y: 235, width: 420, height: 390 } },
      { block: 'series/page-glyph', vars: { x: 122, y: 445 } },
      { block: 'series/counter', vars: { value: '61', unit: 'KB', tone: 'bad', x: 306, y: 525 } },
      { block: 'series/counter', vars: { value: '10', unit: 'KB', tone: 'ok', x: 306, y: 525 } },
      { block: 'series/counter', vars: { value: '14', tone: 'bad', x: 774, y: 525 } },
      { block: 'series/counter', vars: { value: '2', tone: 'ok', x: 774, y: 525 } },
    ],
  },
  L15: {
    requires: ['l15_fast'],
    cues: [
      { block: 'series/panel', vars: { x: 660, y: 240, width: 200, height: 380 } },
      { block: 'series/flow', vars: { x: 340, y: 435, x2: 640, y2: 435 } },
      { block: 'series/gear', vars: { x: 760, y: 435, radius: 36 } },
      { block: 'series/check', vars: { x: 760, y: 435, radius: 46 } },
    ],
  },
  L16: {
    requires: ['l16_more', 'l16_cost'],
    cues: [
      { block: 'series/server', vars: { x: 560, y: 435, scale_pct: 88 } },
      { block: 'series/user', vars: { x: 175, y: 265, radius: 28 } },
      { block: 'series/flow', vars: { x: 240, y: 265, x2: 560, y2: 435 } },
      { block: 'series/server', vars: { x: 845, y: 435, state: 'bad', scale_pct: 78 } },
      { block: 'series/cross', vars: { x: 845, y: 435, radius: 52 } },
    ],
  },
  L17Aa: {
    requires: ['Discord'],
    cues: [
      {
        block: 'series/chip',
        vars: { label: 'Discord', x: 540, y: 360, width: 380, height: 130, tone: 'blue' },
      },
    ],
  },
  L17Ab: {
    requires: ['l17b_rust'],
    cues: [
      { block: 'series/chip', vars: { label: 'Electron', x: 275, y: 445, tone: 'bad' } },
      { block: 'series/chip', vars: { label: 'Rust', x: 805, y: 445, tone: 'ok' } },
      { block: 'series/flow', vars: { x: 435, y: 445, x2: 645, y2: 445 } },
      { block: 'series/gear', vars: { x: 805, y: 445, radius: 34 } },
    ],
  },
  L17B: {
    requires: ['l17_inst'],
    cues: [
      { block: 'series/browser', vars: { x: 410, y: 345, width: 260, height: 200, tone: 'ok' } },
      { block: 'series/flow', vars: { x: 160, y: 445, x2: 400, y2: 445 } },
      { block: 'series/flow', vars: { x: 680, y: 445, x2: 920, y2: 445 } },
      { block: 'series/check', vars: { x: 735, y: 360, radius: 34 } },
      { block: 'series/spark', vars: { x: 735, y: 260 } },
    ],
  },
  L18: {
    requires: ['l18_one', 'l18_short'],
    cues: [
      { block: 'series/chip', vars: { label: 'Next.js', x: 215, y: 435, width: 228, height: 114 } },
      { block: 'series/chip', vars: { label: 'Django', x: 540, y: 435, width: 228, height: 114 } },
      {
        block: 'series/chip',
        vars: { label: 'Postgres', x: 865, y: 435, width: 228, height: 114 },
      },
      {
        block: 'series/chip',
        vars: { label: 'Rust', x: 540, y: 435, width: 360, height: 148, tone: 'ok' },
      },
      { block: 'series/flow', vars: { x: 120, y: 435, x2: 350, y2: 435 } },
      { block: 'series/flow', vars: { x: 730, y: 435, x2: 960, y2: 435 } },
      { block: 'series/spark', vars: { x: 540, y: 545 } },
    ],
  },
  L19: {
    requires: ['l19_word', 'l19_site'],
    cues: [
      { block: 'series/flow', vars: { x: 470, y: 435, x2: 585, y2: 435 } },
      { block: 'series/browser', vars: { x: 635, y: 335, width: 250, height: 200 } },
      { block: 'series/panel', vars: { x: 200, y: 360, width: 680, height: 152 } },
      { block: 'series/spark', vars: { x: 540, y: 545 } },
    ],
  },
};

/**
 * One migration report entry for a scene: unmapped scenes carry the
 * `CR-W8201` code and their old timeline frames, so the report names
 * exactly what the migration could not express.
 */
export interface SceneMigrationReportEntry extends MigrationReportEntry {
  /** Warning code for a scene with no series block mapping. */
  code?: 'CR-W8201';
  /** Old timeline frames of an unmapped scene, start and end. */
  frames?: [number, number];
}

/**
 * Result of reading `scenes.js`: the cues, the scene report entries and
 * the warnings for unmapped scenes.
 */
export interface ScenesMigration {
  /** Cues mapped from scenes, in scene file order. */
  cues: Cue[];
  /** Unmapped or dropped scenes, in scene file order. */
  report: SceneMigrationReportEntry[];
  /** One CR-W8201 warning per unmapped scene. */
  findings: Finding[];
}

/**
 * Result of reading the old scenes: the migration or the findings that
 * stopped it.
 */
export type ScenesMigrationResult =
  { ok: true; migration: ScenesMigration } | { ok: false; findings: Finding[] };

/** Finding code for a timeline file that is not valid JSON or has the wrong shape. */
const TIMELINE_INPUT_CODE = 'CR-E8202';
/** Finding code for a scene with no series block mapping. */
const SCENE_UNMAPPED_CODE = 'CR-W8201';

/**
 * Timeline frames the old scenes and the unmapped-scene report use.
 */
const OldTimelineSchema = z
  .object({
    segments: z.array(
      z.object({
        id: z.string().min(1),
        f0: z.number().int().nonnegative(),
        f1: z.number().int().nonnegative(),
      }),
    ),
  })
  .describe('Old reel timeline: segment ids and their output frames.');

/**
 * Reads the old `scenes.js` and maps each scene to the series block cues
 * of {@link SERIES_SCENE_MAP} when that mapping applies. Scenes outside
 * the chosen cut are dropped and reported first, whatever their mapping
 * state, so no cue anchors to a segment the chosen edit does not carry. A
 * chosen scene is mapped only when its body carries every marker the map
 * recorded; otherwise it is listed with its old timeline frames as
 * `CR-W8201`, because placing another reel's values would be wrong.
 *
 * @param oldDir - Reel folder or its `edit` folder.
 * @param segmentIds - Segment ids of the chosen cut, in edit order.
 * @returns The mapped cues and warnings, or every finding that stopped the read.
 */
export async function readOldScenes(
  oldDir: string,
  segmentIds: readonly string[],
): Promise<ScenesMigrationResult> {
  const root = basename(oldDir) === 'edit' ? dirname(oldDir) : oldDir;
  const scenesFile = await findScenesFile(root);
  if (!scenesFile.ok) {
    return scenesFile;
  }
  if (scenesFile.file === undefined) {
    return { ok: true, migration: { cues: [], report: [], findings: [] } };
  }
  const timeline = await readTimelineFrames(root);
  if (!timeline.ok) {
    return { ok: false, findings: timeline.findings };
  }
  const chosen = new Set(segmentIds);
  const report: SceneMigrationReportEntry[] = [];
  const findings: Finding[] = [];
  const cues: Cue[] = [];
  const scenes = parseScenes(scenesFile.file.text);
  const label = toPosix(relative(root, scenesFile.file.path));
  for (const scene of scenes) {
    if (!chosen.has(scene.id)) {
      report.push({
        file: label,
        key: scene.id,
        reason:
          'Legacy placement belongs to a segment outside the chosen cut; its cues were dropped.',
      });
      continue;
    }
    // hasOwn keeps ids such as `constructor` or `toString` from resolving
    // inherited Object.prototype members instead of being reported unmapped.
    const mapped = Object.hasOwn(SERIES_SCENE_MAP, scene.id)
      ? SERIES_SCENE_MAP[scene.id]
      : undefined;
    if (mapped === undefined) {
      reportUnmappedScene(scene.id, timeline.frames.get(scene.id), label, report, findings);
      continue;
    }
    if (!mapped.requires.every((marker) => scene.source.includes(marker))) {
      reportUnmappedScene(scene.id, timeline.frames.get(scene.id), label, report, findings);
      continue;
    }
    for (const template of mapped.cues) {
      cues.push({
        block: template.block,
        at: { segment: scene.id },
        layer: 'back',
        ...(template.vars === undefined ? {} : { vars: template.vars }),
      });
    }
  }
  return { ok: true, migration: { cues, report, findings } };
}

/**
 * Records one scene with no applicable mapping in the report and raises
 * its `CR-W8201` warning, carrying the old timeline frames when known.
 *
 * @param scene - Scene id.
 * @param frames - Old timeline start and end frames, when the timeline names the scene.
 * @param label - Scenes file path relative to the reel root.
 * @param report - Report list to append to.
 * @param findings - Warning list to append to.
 */
function reportUnmappedScene(
  scene: string,
  frames: [number, number] | undefined,
  label: string,
  report: SceneMigrationReportEntry[],
  findings: Finding[],
): void {
  report.push({
    file: label,
    key: scene,
    code: SCENE_UNMAPPED_CODE,
    ...(frames === undefined ? {} : { frames }),
    reason: 'Legacy placement has no series block mapping.',
  });
  findings.push(
    finding(SCENE_UNMAPPED_CODE, {
      message: `Legacy placement ${scene} has no series block mapping, so its graphics were not migrated.`,
      hint: 'Add cues for this legacy placement in the edit, or keep the old stage render for it.',
      location: { file: label, ...(frames === undefined ? {} : { frame: frames[0] as Frame }) },
      data: { scene, ...(frames === undefined ? {} : { frames }) },
    }),
  );
}

/**
 * One scene parsed from `scenes.js`: its id and the source of its
 * assignment, used to test the mapping's markers.
 */
interface ParsedScene {
  /** Scene id, such as `L01`. */
  id: string;
  /** Assignment source, from its `=` to the next scene assignment. */
  source: string;
}

/** Scene assignments as legacy scenes.js files write them: `S.L01 =` or `window.SCENES.L01 =`. */
const SCENE_ASSIGNMENT_PATTERN = /^[ \t]*(?:window\.SCENES|S)\.([A-Za-z0-9_]+)[ \t]*=[ \t]*/gm;

/**
 * Parses every scene assignment in file order.
 *
 * @param text - `scenes.js` text.
 * @returns Scenes with their assignment source.
 */
function parseScenes(text: string): ParsedScene[] {
  const matches = [...text.matchAll(SCENE_ASSIGNMENT_PATTERN)];
  return matches.map((match, index) => {
    const start = match.index + match[0].length;
    const end = matches[index + 1]?.index ?? text.length;
    return { id: match[1] ?? '', source: text.slice(start, end) };
  });
}

/**
 * Finds `stage/scenes.js` in the reel folder, accepting a bare
 * `scenes.js` as the older layout.
 *
 * @param root - Reel folder.
 * @returns The scenes file, no file when absent, or a read finding.
 */
async function findScenesFile(
  root: string,
): Promise<
  { ok: true; file?: { path: string; text: string } } | { ok: false; findings: Finding[] }
> {
  for (const dir of [join(root, 'stage'), root]) {
    const path = join(dir, 'scenes.js');
    try {
      return { ok: true, file: { path, text: await readFile(path, 'utf8') } };
    } catch (error) {
      if (isMissing(error)) {
        continue;
      }
      return {
        ok: false,
        findings: [
          finding('CR-E8004', {
            message: `Cannot read ${path}.`,
            hint: 'Check the file path and its permissions, then run cutwright migrate again.',
            location: { file: path },
            data: { error: error instanceof Error ? error.message : String(error) },
          }),
        ],
      };
    }
  }
  return { ok: true };
}

/**
 * Reads the old timeline frames per segment id. The file is optional:
 * without it, unmapped scenes are still reported, only without frames.
 *
 * @param root - Reel folder.
 * @returns Frames per segment id, or a finding for an invalid file.
 */
async function readTimelineFrames(
  root: string,
): Promise<
  { ok: true; frames: ReadonlyMap<string, [number, number]> } | { ok: false; findings: Finding[] }
> {
  const read = await readOldTextFile(root, 'timeline.json', { optional: true });
  if (!read.ok) {
    return read;
  }
  if (read.file === undefined) {
    return { ok: true, frames: new Map() };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.file.text);
  } catch {
    return { ok: false, findings: [timelineFinding(read.file.name)] };
  }
  const validation = OldTimelineSchema.safeParse(parsed);
  if (!validation.success) {
    return { ok: false, findings: [timelineFinding(read.file.name)] };
  }
  return {
    ok: true,
    frames: new Map(
      validation.data.segments.map((segment) => [segment.id, [segment.f0, segment.f1]]),
    ),
  };
}

/**
 * Builds the finding for a timeline file that is not valid JSON with the
 * segment frames shape.
 *
 * @param file - File name for the finding.
 * @returns The finding.
 */
function timelineFinding(file: string): Finding {
  return finding(TIMELINE_INPUT_CODE, {
    message: 'The old timeline in timeline.json is not valid JSON with segment frames.',
    hint: 'Fix timeline.json, or remove it to migrate the legacy placements without frame numbers.',
    location: { file },
  });
}

/**
 * Converts platform separators to `/` so report keys read the same on
 * Windows.
 *
 * @param path - Relative path.
 * @returns The path with forward slashes.
 */
function toPosix(path: string): string {
  return path.split(sep).join('/');
}

/**
 * Whether a read error means the file does not exist.
 *
 * @param error - Caught error.
 * @returns True for ENOENT.
 */
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
