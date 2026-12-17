import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { LoadedBlock } from '../src/registry.js';
import { lintBlock } from '../src/registry.js';

import {
  EXPECTED_SERIES_3D_BLOCK_NAMES,
  REPO_ROOT,
  createFakeThreeEnvironment,
  discoverSeries3dBlocks,
  goldenStemOf,
  loadSeries3dBlockAt,
  writeFixtureGlb,
} from './series-3d-harness.js';
import { withHeavyProcessGuards } from './support.js';

/**
 * Contract, behaviour and render tests for the series 3D blocks (task
 * P5.08): the shared three.js prop kit, the eight `blocks/series/3d-*`
 * blocks ported from Studio `stage/props3d.js`, the workspace GLB prop
 * and the seeded scatter. The vm harness pins renderer creation, seek,
 * cue variables, seeded randomness and workspace GLB paths; the browser
 * suite pins golden stills at PSNR 45 dB and byte-identical CPU renders
 * across two snapshot runs (`plan/testing.md` section 3). Regenerate
 * goldens with `CUTWRIGHT_UPDATE_GOLDEN=1`.
 */

/** Canonical shared 3D library folder. */
const SERIES_3D_LIB_DIR = join(REPO_ROOT, 'blocks', 'series', '3d-lib');
/** Golden stills for the 3D blocks. */
const GOLDEN_DIR = join(REPO_ROOT, 'tests', 'golden', 'series-3d');
/** Pinned HyperFrames CLI entry point. */
const HYPERFRAMES_BIN = join(
  REPO_ROOT,
  'packages',
  'render',
  'node_modules',
  'hyperframes',
  'bin',
  'hyperframes.mjs',
);
/** Browser-path golden floor from `plan/testing.md` section 3. */
const MIN_GOLDEN_PSNR_DB = 45;
/** Golden still ceiling from `plan/testing.md` section 3. */
const MAX_GOLDEN_BYTES = 200_000;
/** Seconds each block runs in the batch golden composition. */
const BLOCK_SECONDS = 4;
/** Sample offset after the block entrance settles. */
const SAMPLE_OFFSET_SECONDS = 3;
/** PNG file signature every rendered still must start with. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Non-default cue values per golden stem: the batch mounts every variable
 * with a value different from its declared default, so a wrong variable id,
 * type or default fails its golden and the vm pins below.
 */
const GOLDEN_CUE_VALUES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  bar: {
    width: 170,
    height: 340,
    depth: 170,
    grow_pct: 70,
    tone: 'blue',
    rot_y_deg: -18,
    label: 'CPU',
    label_face: 'top',
    x: 470,
    y: 520,
  },
  box: {
    width: 360,
    height: 240,
    depth: 220,
    tone: 'ok',
    rot_y_deg: 24,
    label: 'API',
    label_face: 'top',
    x: 450,
    y: 500,
  },
  card: {
    width: 380,
    height: 220,
    tone: 'brand',
    rot_x_deg: 14,
    rot_y_deg: -28,
    label: 'MEM',
    x: 520,
    y: 470,
  },
  cylinder: { radius: 90, height: 300, sides: 18, tone: 'ok', x: 600, y: 520 },
  grid: { size: 760, step: 70, color: '#4C9BFF', alpha_pct: 85, x: 500, y: 520 },
  prop: {
    glb: '3d/fixture/cube.glb',
    height_px: 320,
    rot_y_deg: 25,
    spin_deg: 90,
    x: 520,
    y: 500,
  },
  ram: {
    length: 540,
    height: 150,
    fill_pct: 62,
    tone: 'bad',
    rot_y_deg: -22,
    x: 500,
    y: 520,
  },
  scatter: {
    kind: 'cylinder',
    count: 6,
    seed: 42,
    spread: 300,
    tone: 'blue',
    x: 520,
    y: 480,
  },
};

/**
 * Persian and mixed-script label stills (constitution C8): each case
 * copies the 3D card block into its own scratch folder with unique
 * composition and canvas ids so one snapshot renders both beside the
 * eight block goldens.
 */
const LABEL_GOLDEN_CASES = [
  {
    stem: 'label-fa',
    sourceBlock: 'series/3d-card',
    folder: '3d-card-fa',
    compositionId: 'series-3d-card-fa',
    canvasId: 'card-fa-canvas',
    cueValues: {
      width: 380,
      height: 220,
      tone: 'brand',
      rot_x_deg: 12,
      rot_y_deg: -24,
      label: 'پردازنده',
      x: 520,
      y: 470,
    },
  },
  {
    stem: 'label-mixed',
    sourceBlock: 'series/3d-card',
    folder: '3d-card-mixed',
    compositionId: 'series-3d-card-mixed',
    canvasId: 'card-mixed-canvas',
    cueValues: {
      width: 380,
      height: 220,
      tone: 'ok',
      rot_x_deg: 10,
      rot_y_deg: 22,
      label: 'پردازنده CPU',
      x: 520,
      y: 470,
    },
  },
] as const;

/** Font licence file and copyright line per declared family. */
const FONT_LICENCE_BY_FAMILY: Readonly<
  Record<string, { readonly file: string; readonly copyright: string }>
> = {
  'Geist Mono': { file: 'Geist-LICENSE.txt', copyright: 'Copyright (c) 2023 Vercel' },
  Vazirmatn: {
    file: 'OFL.txt',
    copyright: 'Copyright 2015 The Vazirmatn Project Authors',
  },
};

/** One captured still pair for a block or label case. */
interface CapturedBlock {
  /** Golden stem after `series/3d-`. */
  stem: string;
  /** Block name, such as `series/3d-box`. */
  name: string;
  /** First snapshot run still path. */
  first: string;
  /** Second snapshot run still path. */
  second: string;
}

/** Block and label stills captured from the two CPU snapshot runs. */
interface GoldenCapture {
  /** One capture per 3D block golden. */
  blocks: CapturedBlock[];
  /** One capture per Persian and mixed label golden. */
  labels: CapturedBlock[];
}

/** A coded runtime error thrown by a series JS library in a vm realm. */
interface CodedRuntimeError extends Error {
  /** Registered finding code. */
  code: string;
  /** Finding-shaped record a host can render. */
  finding: {
    /** Registered finding code. */
    code: string;
    /** Always `error`: a thrown runtime failure stops the draw. */
    severity: string;
    /** What is wrong, with the offending value. */
    message: string;
    /** The exact fix. */
    hint: string;
    /** Generated docs page for the code. */
    docs: string;
  };
}

/** Scratch project and captured stills for the golden and determinism tests. */
let scratchRoot: string | undefined;
let projectDir: string | undefined;
let capturedBlocks: CapturedBlock[] | undefined;
let capturedLabels: CapturedBlock[] | undefined;

/** Finds one block by name, failing when absent. */
function blockByName(blocks: readonly LoadedBlock[], name: string): LoadedBlock {
  const block = blocks.find((candidate) => candidate.name === name);
  if (block === undefined) {
    throw new Error(`expected block ${name}`);
  }
  return block;
}

/** Awaits one promise that must reject and returns its rejection error. */
async function rejectionOf(promise: Promise<void> | undefined): Promise<unknown> {
  if (promise === undefined) {
    throw new Error('expected a build-ready promise');
  }
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the build-ready promise to reject');
}

/** Pins one rejection to the registered runtime finding shape. */
function expectCodedRuntimeError(error: unknown, code: string): CodedRuntimeError {
  expect(error).toMatchObject({
    name: 'CutwrightRuntimeError',
    code,
    finding: { code, severity: 'error', docs: `docs/findings/${code}.md` },
  });
  const coded = error as CodedRuntimeError;
  expect(coded.finding.message).toBe(coded.message);
  expect(coded.finding.hint.length).toBeGreaterThan(0);
  return coded;
}

/** Whether the golden files should be overwritten from this render. */
function updateGoldensRequested(): boolean {
  return process.env.CUTWRIGHT_UPDATE_GOLDEN === '1' || process.argv.includes('--update-golden');
}

/** Runs one HyperFrames snapshot of the scratch project at the given times. */
async function runSnapshot(
  directory: string,
  outDir: string,
  times: readonly string[],
): Promise<void> {
  await withHeavyProcessGuards(async (runGuarded) => {
    const run = await runGuarded(
      process.execPath,
      [
        HYPERFRAMES_BIN,
        'snapshot',
        directory,
        '--at',
        times.join(','),
        '--no-end',
        '--keep',
        '-o',
        outDir,
        '--no-browser-gpu',
        '--json',
      ],
      { timeoutMs: 600_000 },
    );
    expect(run.exitCode, `${run.stdout}\n${run.stderrTail.join('\n')}`).toBe(0);
  });
}

/**
 * Builds the scratch golden project (all eight 3D blocks, the workspace
 * GLB fixture and the Persian/mixed label copies), runs two CPU snapshot
 * captures of the same frames, and records the still paths for the golden
 * and determinism tests.
 */
async function captureGoldenProject(): Promise<GoldenCapture> {
  scratchRoot = mkdtempSync(join(tmpdir(), 'cutwright-series-3d-'));
  projectDir = join(scratchRoot, 'project');
  mkdirSync(join(projectDir, 'blocks', 'series'), { recursive: true });
  const blocks = discoverSeries3dBlocks();
  const timestamps: string[] = [];
  const hosts: string[] = [];
  for (const [index, block] of blocks.entries()) {
    const folder = block.name.split('/')[1] ?? '';
    cpSync(block.directory, join(projectDir, 'blocks', 'series', folder), { recursive: true });
    const start = index * BLOCK_SECONDS;
    const time = String(start + SAMPLE_OFFSET_SECONDS);
    timestamps.push(time);
    const stem = goldenStemOf(block.name);
    const cueValues = JSON.stringify(GOLDEN_CUE_VALUES[stem] ?? {}).replaceAll("'", '&#39;');
    hosts.push(
      `<div id="host-${stem}" class="clip" data-start="${String(start)}" ` +
        `data-duration="${String(BLOCK_SECONDS)}" data-track-index="0" ` +
        `data-composition-id="${block.name.replace('/', '-')}" ` +
        `data-composition-src="blocks/series/${folder}/index.html" ` +
        `data-variable-values='${cueValues}'></div>`,
    );
  }
  for (const [offset, labelCase] of LABEL_GOLDEN_CASES.entries()) {
    const sourceBlock = blockByName(blocks, labelCase.sourceBlock);
    const targetFolder = join(projectDir, 'blocks', 'series', labelCase.folder);
    cpSync(sourceBlock.directory, targetFolder, { recursive: true });
    const targetIndex = join(targetFolder, 'index.html');
    // Unique composition and canvas ids let both label copies share one
    // snapshot without colliding in window.__timelines or the DOM.
    const rewritten = readFileSync(targetIndex, 'utf8')
      .replaceAll('series-3d-card', labelCase.compositionId)
      .replaceAll('card-canvas', labelCase.canvasId);
    writeFileSync(targetIndex, rewritten);
    const index = blocks.length + offset;
    const start = index * BLOCK_SECONDS;
    const time = String(start + SAMPLE_OFFSET_SECONDS);
    timestamps.push(time);
    const cueValues = JSON.stringify(labelCase.cueValues).replaceAll("'", '&#39;');
    hosts.push(
      `<div id="host-${labelCase.stem}" class="clip" data-start="${String(start)}" ` +
        `data-duration="${String(BLOCK_SECONDS)}" data-track-index="0" ` +
        `data-composition-id="${labelCase.compositionId}" ` +
        `data-composition-src="blocks/series/${labelCase.folder}/index.html" ` +
        `data-variable-values='${cueValues}'></div>`,
    );
  }
  writeFixtureGlb(join(projectDir, '3d', 'fixture', 'cube.glb'));
  const totalSeconds = (blocks.length + LABEL_GOLDEN_CASES.length) * BLOCK_SECONDS;
  const rootHtml =
    '<!doctype html>\n<html lang="fa">\n<head><meta charset="UTF-8" /></head>\n<body>\n' +
    `<div id="golden-root" data-composition-id="golden-root" data-start="0" ` +
    `data-duration="${String(totalSeconds)}" data-width="1080" data-height="1920" ` +
    'data-no-timeline style="background:#0E0E11">\n' +
    `${hosts.join('\n')}\n</div>\n</body>\n</html>\n`;
  writeFileSync(join(projectDir, 'index.html'), rootHtml);
  const firstDir = join(scratchRoot, 'stills-1');
  const secondDir = join(scratchRoot, 'stills-2');
  await runSnapshot(projectDir, firstDir, timestamps);
  await runSnapshot(projectDir, secondDir, timestamps);
  const blockCaptures = blocks.map((block, index) => {
    const stem = goldenStemOf(block.name);
    const time = timestamps[index] ?? '';
    return {
      stem,
      name: block.name,
      first: join(firstDir, `at-${time}s.png`),
      second: join(secondDir, `at-${time}s.png`),
    };
  });
  const labelCaptures = LABEL_GOLDEN_CASES.map((labelCase, offset) => {
    const time = timestamps[blocks.length + offset] ?? '';
    return {
      stem: labelCase.stem,
      name: labelCase.compositionId,
      first: join(firstDir, `at-${time}s.png`),
      second: join(secondDir, `at-${time}s.png`),
    };
  });
  return { blocks: blockCaptures, labels: labelCaptures };
}

/**
 * Compares one captured still against its golden at the browser PSNR
 * floor, copying the render over the golden first when update mode is on.
 */
async function expectCaptureMatchesGolden(capture: CapturedBlock, update: boolean): Promise<void> {
  const golden = join(GOLDEN_DIR, `${capture.stem}.png`);
  if (update) {
    mkdirSync(GOLDEN_DIR, { recursive: true });
    copyFileSync(capture.first, golden);
  }
  expect(existsSync(golden), `missing golden for ${capture.name}`).toBe(true);
  const size = statSync(golden).size;
  expect(size, `${capture.name} golden size`).toBeLessThan(MAX_GOLDEN_BYTES);
  expect(size).toBeGreaterThan(0);
  if (update) return;
  await withHeavyProcessGuards(async (runGuarded) => {
    const run = await runGuarded(
      'ffmpeg',
      [
        '-hide_banner',
        '-i',
        capture.first,
        '-i',
        golden,
        '-filter_complex',
        '[0:v][1:v]psnr',
        '-f',
        'null',
        '-',
      ],
      { timeoutMs: 60_000, memoryMb: 1024 },
    );
    const output = `${run.stdout}\n${run.stderrTail.join('\n')}`;
    let average: string | undefined;
    for (const match of output.matchAll(/average:([0-9.]+|inf)/g)) {
      average = match[1];
    }
    if (average === undefined) {
      throw new Error(`ffmpeg psnr produced no summary for ${capture.name}:\n${output}`);
    }
    const psnrDb = average === 'inf' ? Number.POSITIVE_INFINITY : Number.parseFloat(average);
    expect(psnrDb, `${capture.name} PSNR`).toBeGreaterThanOrEqual(MIN_GOLDEN_PSNR_DB);
  });
}

describe('series 3D props library and blocks (P5.08)', () => {
  it('discovers exactly the eight 3D blocks', () => {
    expect(discoverSeries3dBlocks().map((block) => block.name)).toEqual(
      EXPECTED_SERIES_3D_BLOCK_NAMES,
    );
  });

  it('lints every 3D block clean and pins shared kit, three.js licence and fonts', async () => {
    const blocks = discoverSeries3dBlocks();
    const canonicalKit = readFileSync(join(SERIES_3D_LIB_DIR, 'props3d.js'), 'utf8');
    expect(
      (canonicalKit.match(/new THREE\.WebGLRenderer/g) ?? []).length,
      'one renderer factory',
    ).toBe(1);
    const threeDir = join(SERIES_3D_LIB_DIR, 'assets', 'three');
    for (const block of blocks) {
      const findings = await lintBlock(block);
      expect(findings, block.name).toEqual([]);
      const compositionText = readFileSync(join(block.directory, 'index.html'), 'utf8');
      const manifestText = readFileSync(join(block.directory, 'block.yaml'), 'utf8');
      expect(compositionText, block.name).not.toMatch(/[\u2013\u2014]/);
      expect(manifestText, block.name).not.toMatch(/[\u2013\u2014]/);
      expect(compositionText, block.name).toContain('data-composition-variables');
      expect(compositionText, block.name).toContain('dir="rtl"');
      expect(compositionText, block.name).toContain('<script src="props3d.js"></script>');
      expect(compositionText, block.name).not.toContain('__CUTWRIGHT__.vars');
      expect(compositionText, block.name).toContain('./assets/three/three.module.min.js');
      expect(compositionText, block.name).not.toMatch(/https?:\/\//);
      const moduleMatch = /<script type="module">([\s\S]*?)<\/script>/.exec(compositionText);
      expect(moduleMatch?.[1], `${block.name} module script`).toBeDefined();
      const inlineSource = moduleMatch?.[1] ?? '';
      expect(inlineSource, block.name).not.toContain('new THREE.WebGLRenderer');
      for (const banned of [
        'Math.random',
        'Date.now',
        'new Date',
        'performance.now',
        'requestAnimationFrame',
        'setTimeout',
        'setInterval',
        'fetch(',
      ]) {
        expect(inlineSource, `${block.name} inline ${banned}`).not.toContain(banned);
        expect(canonicalKit, `kit ${banned}`).not.toContain(banned);
      }
      // Each block carries byte-identical copies of the shared kit and the
      // vendored three.js runtime with its MIT licence.
      expect(readFileSync(join(block.directory, 'props3d.js'), 'utf8'), block.name).toBe(
        canonicalKit,
      );
      for (const fileName of ['three.module.min.js', 'three.core.min.js', 'Three-LICENSE.txt']) {
        expect(
          readFileSync(join(block.directory, 'assets', 'three', fileName), 'utf8'),
          `${block.name} ${fileName}`,
        ).toBe(readFileSync(join(threeDir, fileName), 'utf8'));
      }
      const licence = readFileSync(
        join(block.directory, 'assets', 'three', 'Three-LICENSE.txt'),
        'utf8',
      );
      expect(licence).toMatch(/MIT License/i);
      expect(licence).toMatch(/three\.js authors/i);
      if (block.name === 'series/3d-prop') {
        for (const addon of [
          'addons/loaders/GLTFLoader.js',
          'addons/utils/BufferGeometryUtils.js',
          'addons/utils/SkeletonUtils.js',
        ]) {
          expect(
            readFileSync(join(block.directory, 'assets', 'three', addon), 'utf8'),
            `3d-prop ${addon}`,
          ).toBe(readFileSync(join(threeDir, addon), 'utf8'));
        }
      }
      // Every declared @font-face family has its font files and licence.
      const fontFamilies = new Set<string>();
      for (const match of compositionText.matchAll(/font-family:\s*'([^']+)'/g)) {
        const family = match[1];
        if (family !== undefined) fontFamilies.add(family);
      }
      for (const match of compositionText.matchAll(/url\('([^']+)'\)/g)) {
        const fontUrl = match[1];
        if (fontUrl === undefined) continue;
        expect(existsSync(join(block.directory, fontUrl)), `${block.name} font ${fontUrl}`).toBe(
          true,
        );
      }
      for (const family of fontFamilies) {
        const licenceEntry = FONT_LICENCE_BY_FAMILY[family];
        if (licenceEntry === undefined) {
          throw new Error(`${block.name} declares unmapped font family ${family}`);
        }
        const licencePath = join(block.directory, 'assets', 'fonts', licenceEntry.file);
        expect(existsSync(licencePath), `${block.name} licence for ${family}`).toBe(true);
        expect(readFileSync(licencePath, 'utf8').includes(licenceEntry.copyright)).toBe(true);
      }
      if (['series/3d-bar', 'series/3d-box', 'series/3d-card'].includes(block.name)) {
        expect(compositionText, `${block.name} Persian font family`).toContain(
          "font-family: 'Vazirmatn'",
        );
        expect(compositionText, `${block.name} Persian font file`).toContain(
          "url('assets/fonts/vazirmatn-arabic-800-normal.woff2')",
        );
      }
    }
  });

  it('sets every manifest variable to a non-default cue value in the golden batch', () => {
    for (const block of discoverSeries3dBlocks()) {
      if (block.manifest === undefined) {
        throw new Error(`${block.name} carries no manifest`);
      }
      const cueValues = GOLDEN_CUE_VALUES[goldenStemOf(block.name)] ?? {};
      for (const variable of block.manifest.variables) {
        expect(Object.hasOwn(cueValues, variable.id), `${block.name}:${variable.id}`).toBe(true);
        expect(
          JSON.stringify(cueValues[variable.id]) !== JSON.stringify(variable.default),
          `${block.name}:${variable.id} non-default`,
        ).toBe(true);
      }
      for (const cueId of Object.keys(cueValues)) {
        expect(
          block.manifest.variables.some((variable) => variable.id === cueId),
          `${block.name} extra cue ${cueId}`,
        ).toBe(true);
      }
    }
  });
});

describe('series 3D block scripts (fake three.js runtime)', () => {
  it('creates the renderer once per block and renders only from seek', async () => {
    for (const block of discoverSeries3dBlocks()) {
      const environment = createFakeThreeEnvironment();
      const run = loadSeries3dBlockAt(
        block,
        GOLDEN_CUE_VALUES[goldenStemOf(block.name)] ?? {},
        environment,
      );
      await run.settle();
      expect(run.state.rendererCreations, block.name).toBe(1);
      const initialRenders = run.state.renderCalls;
      run.timeline.seek(0);
      run.timeline.seek(1.5);
      run.timeline.seek(0.5);
      expect(run.state.rendererCreations, block.name).toBe(1);
      expect(run.state.renderCalls, block.name).toBe(initialRenders + 3);
      expect(run.timeline.duration(), block.name).toBe(4);
      expect(run.timeline.totalTime()).toBe(0.5);
      expect(run.timeline.totalTime(2)).toBe(2);
      const propGroup = run.state.lastScene?.children.find((child) => child.kind === 'Group');
      expect(propGroup, block.name).toBeDefined();
      run.timeline.seek(0);
      expect(propGroup?.scale.x, `${block.name} start scale`).toBeCloseTo(0.9);
      run.timeline.seek(3);
      expect(propGroup?.scale.x, `${block.name} settled scale`).toBeCloseTo(1);
    }
  });

  it('builds box and bar from dimensions, tone, rotation, label and placement cues', async () => {
    const blocks = discoverSeries3dBlocks();
    const boxRun = loadSeries3dBlockAt(
      blockByName(blocks, 'series/3d-box'),
      GOLDEN_CUE_VALUES.box ?? {},
    );
    await boxRun.settle();
    const boxGeometry = boxRun.state.geometries.find((geometry) => geometry.kind === 'BoxGeometry');
    expect(boxGeometry?.args).toEqual([360, 240, 220]);
    expect(boxGeometry?.translations).toEqual([[0, 120, 0]]);
    expect(boxRun.state.materials.some((material) => material.color === '#2BD67B')).toBe(true);
    expect(boxRun.state.viewOffsets[0]).toEqual({
      fullWidth: 1080,
      fullHeight: 1920,
      x: 90,
      y: 460,
      width: 1080,
      height: 1920,
    });
    expect(boxRun.state.labelTexts).toContain('API');
    const topLabel = boxRun.state.objects.find(
      (object) => object.kind === 'Mesh' && object.material?.map !== undefined,
    );
    expect(topLabel?.rotation.x).toBeCloseTo(-Math.PI / 2);
    const boxGroup = boxRun.state.objects.find((object) => object.kind === 'Group');
    expect(boxGroup?.rotation.y).toBeCloseTo((24 * Math.PI) / 180);

    const frontBoxRun = loadSeries3dBlockAt(blockByName(blocks, 'series/3d-box'), {
      ...(GOLDEN_CUE_VALUES.box ?? {}),
      label_face: 'front',
    });
    await frontBoxRun.settle();
    const frontLabel = frontBoxRun.state.objects.find(
      (object) => object.kind === 'Mesh' && object.material?.map !== undefined,
    );
    expect(frontLabel?.position.z).toBeGreaterThan(110);
    expect(frontLabel?.position.y).toBeCloseTo(120);

    const barRun = loadSeries3dBlockAt(
      blockByName(blocks, 'series/3d-bar'),
      GOLDEN_CUE_VALUES.bar ?? {},
    );
    await barRun.settle();
    const barGeometry = barRun.state.geometries.find((geometry) => geometry.kind === 'BoxGeometry');
    expect(barGeometry?.args).toEqual([170, 340 * 0.7, 170]);
    expect(barGeometry?.translations).toEqual([[0, 340 * 0.7 * 0.5, 0]]);
    expect(barRun.state.labelTexts).toContain('CPU');
    const grownBarRun = loadSeries3dBlockAt(blockByName(blocks, 'series/3d-bar'), {
      ...(GOLDEN_CUE_VALUES.bar ?? {}),
      grow_pct: 0,
    });
    await grownBarRun.settle();
    expect(
      grownBarRun.state.geometries.find((geometry) => geometry.kind === 'BoxGeometry')?.args,
    ).toEqual([170, 1, 170]);
  });

  it('sizes every label canvas to the world plane aspect', async () => {
    const blocks = discoverSeries3dBlocks();
    for (const blockName of ['series/3d-bar', 'series/3d-box', 'series/3d-card']) {
      const run = loadSeries3dBlockAt(
        blockByName(blocks, blockName),
        GOLDEN_CUE_VALUES[goldenStemOf(blockName)] ?? {},
      );
      await run.settle();
      const labelMesh = run.state.objects.find(
        (object) => object.kind === 'Mesh' && object.material?.map !== undefined,
      );
      const planeWidth = labelMesh?.geometry?.args[0] ?? 0;
      const planeHeight = labelMesh?.geometry?.args[1] ?? 0;
      expect(planeWidth, `${blockName} label plane width`).toBeGreaterThan(0);
      expect(planeHeight, `${blockName} label plane height`).toBeGreaterThan(0);
      const canvas = run.state.labelCanvases[0];
      expect(canvas, `${blockName} label canvas`).toBeDefined();
      const canvasWidth = canvas?.width ?? 0;
      const canvasHeight = canvas?.height ?? 0;
      expect(canvasWidth, `${blockName} canvas width`).toBeGreaterThan(0);
      expect(canvasHeight, `${blockName} canvas height`).toBeGreaterThan(0);
      expect(Math.max(canvasWidth, canvasHeight), `${blockName} longest canvas side`).toBe(512);
      const planeAspect = planeWidth / planeHeight;
      const canvasAspect = canvasWidth / canvasHeight;
      expect(
        Math.abs(canvasAspect - planeAspect) / planeAspect,
        `${blockName} canvas aspect matches plane aspect`,
      ).toBeLessThan(0.01);
      expect(canvas?.clearedWidth, `${blockName} clear width`).toBe(canvasWidth);
      expect(canvas?.clearedHeight, `${blockName} clear height`).toBe(canvasHeight);
    }
  });

  it('uses the Persian font fallback, direction and bidi isolation for labels', async () => {
    const blocks = discoverSeries3dBlocks();
    const boxRun = loadSeries3dBlockAt(
      blockByName(blocks, 'series/3d-box'),
      GOLDEN_CUE_VALUES.box ?? {},
    );
    await boxRun.settle();
    const englishCanvas = boxRun.state.labelCanvases[0];
    expect(englishCanvas?.direction).toBe('ltr');
    expect(englishCanvas?.font).toContain('700');
    expect(englishCanvas?.font).toContain('"Geist Mono"');
    expect(englishCanvas?.drawnTexts.at(-1)).toBe('API');
    expect(boxRun.state.loadedFonts).toContain('700 64px "Geist Mono"');

    const persianRun = loadSeries3dBlockAt(blockByName(blocks, 'series/3d-bar'), {
      ...(GOLDEN_CUE_VALUES.bar ?? {}),
      label: 'پردازنده',
    });
    await persianRun.settle();
    const persianCanvas = persianRun.state.labelCanvases[0];
    expect(persianCanvas?.direction).toBe('rtl');
    expect(persianCanvas?.font).toContain('800');
    expect(persianCanvas?.font).toContain('"Vazirmatn"');
    expect(persianCanvas?.drawnTexts.at(-1)).toBe('پردازنده');
    expect(persianRun.state.loadedFonts).toContain('800 64px "Vazirmatn"');

    const mixedRun = loadSeries3dBlockAt(blockByName(blocks, 'series/3d-card'), {
      ...(GOLDEN_CUE_VALUES.card ?? {}),
      label: 'پردازنده CPU',
    });
    await mixedRun.settle();
    const mixedCanvas = mixedRun.state.labelCanvases[0];
    expect(mixedCanvas?.direction).toBe('rtl');
    expect(mixedCanvas?.font).toContain('"Vazirmatn"');
    expect(mixedCanvas?.drawnTexts.at(-1)).toBe('پردازنده \u2068CPU\u2069');
    expect(mixedRun.state.loadedFonts).toContain('700 64px "Geist Mono"');
    expect(mixedRun.state.loadedFonts).toContain('800 64px "Vazirmatn"');

    const preIsolatedRun = loadSeries3dBlockAt(blockByName(blocks, 'series/3d-card'), {
      ...(GOLDEN_CUE_VALUES.card ?? {}),
      label: 'پردازنده \u2068CPU\u2069',
    });
    await preIsolatedRun.settle();
    const preIsolatedText = preIsolatedRun.state.labelCanvases[0]?.drawnTexts.at(-1);
    expect(preIsolatedText).toBe('پردازنده \u2068CPU\u2069');
    expect(preIsolatedText).not.toContain('\u2068\u2068');
  });

  it('builds cylinder, card and ram with their own geometry and accents', async () => {
    const blocks = discoverSeries3dBlocks();
    const cylinderRun = loadSeries3dBlockAt(
      blockByName(blocks, 'series/3d-cylinder'),
      GOLDEN_CUE_VALUES.cylinder ?? {},
    );
    await cylinderRun.settle();
    const cylinderGeometry = cylinderRun.state.geometries.find(
      (geometry) => geometry.kind === 'CylinderGeometry',
    );
    expect(cylinderGeometry?.args).toEqual([90, 90, 300, 18]);
    expect(cylinderGeometry?.translations).toEqual([[0, 150, 0]]);
    expect(cylinderRun.state.materials.some((material) => material.color === '#2BD67B')).toBe(true);

    const cardRun = loadSeries3dBlockAt(
      blockByName(blocks, 'series/3d-card'),
      GOLDEN_CUE_VALUES.card ?? {},
    );
    await cardRun.settle();
    expect(
      cardRun.state.geometries.find((geometry) => geometry.kind === 'PlaneGeometry')?.args,
    ).toEqual([380, 220]);
    expect(cardRun.state.materials.some((material) => material.color === '#FF5A1F')).toBe(true);
    expect(cardRun.state.labelTexts).toContain('MEM');
    const cardLabel = cardRun.state.objects.find(
      (object) => object.kind === 'Mesh' && object.material?.map !== undefined,
    );
    expect(cardLabel?.position.y).toBe(0);
    const cardGroup = cardRun.state.objects.find((object) => object.kind === 'Group');
    expect(cardGroup?.rotation.x).toBeCloseTo((14 * Math.PI) / 180);
    expect(cardGroup?.rotation.y).toBeCloseTo((-28 * Math.PI) / 180);

    const ramRun = loadSeries3dBlockAt(
      blockByName(blocks, 'series/3d-ram'),
      GOLDEN_CUE_VALUES.ram ?? {},
    );
    await ramRun.settle();
    const boxGeometries = ramRun.state.geometries.filter(
      (geometry) => geometry.kind === 'BoxGeometry',
    );
    expect(boxGeometries.some((geometry) => String(geometry.args) === '540,150,10')).toBe(true);
    const ramMeshes = ramRun.state.objects.filter((object) => object.kind === 'Mesh');
    expect(ramMeshes.filter((mesh) => mesh.geometry?.args[0] === (540 / 8) * 0.72)).toHaveLength(8);
    expect(ramMeshes.filter((mesh) => mesh.geometry?.args[0] === (540 / 40) * 0.6)).toHaveLength(
      40,
    );
    expect(ramMeshes).toHaveLength(1 + 8 + 40 + 2);
    const ramPlanes = ramRun.state.geometries.filter(
      (geometry) => geometry.kind === 'PlaneGeometry',
    );
    expect(ramPlanes).toHaveLength(2);
    expect(ramPlanes[1]?.args[0]).toBeCloseTo(0.96 * 540 * 0.62);
    expect(ramRun.state.materials.some((material) => material.color === '#FF4D4D')).toBe(true);
    const emptyRamRun = loadSeries3dBlockAt(blockByName(blocks, 'series/3d-ram'), {
      ...(GOLDEN_CUE_VALUES.ram ?? {}),
      fill_pct: 0,
    });
    await emptyRamRun.settle();
    expect(
      emptyRamRun.state.geometries.filter((geometry) => geometry.kind === 'PlaneGeometry'),
    ).toHaveLength(1);
  });

  it('builds the floor grid and applies its own alpha with the entrance fade', async () => {
    const gridRun = loadSeries3dBlockAt(
      blockByName(discoverSeries3dBlocks(), 'series/3d-grid'),
      GOLDEN_CUE_VALUES.grid ?? {},
    );
    await gridRun.settle();
    const bufferGeometry = gridRun.state.geometries.find(
      (geometry) => geometry.kind === 'BufferGeometry',
    );
    expect(bufferGeometry?.position?.array).toHaveLength(132);
    expect(bufferGeometry?.position?.array.slice(0, 6)).toEqual([-380, 0, -350, 380, 0, -350]);
    const lineMaterial = gridRun.state.materials.find((material) => material.color === '#4C9BFF');
    expect(lineMaterial?.opacity).toBe(0);
    gridRun.timeline.seek(3);
    expect(lineMaterial?.opacity).toBeCloseTo(0.85);

    // A step larger than the grid half-size draws only the centre cross,
    // never lines at +/-step outside the declared square (finding 2).
    const largeStepRun = loadSeries3dBlockAt(
      blockByName(discoverSeries3dBlocks(), 'series/3d-grid'),
      { ...(GOLDEN_CUE_VALUES.grid ?? {}), size: 100, step: 1000 },
    );
    await largeStepRun.settle();
    const largeStepGeometry = largeStepRun.state.geometries.find(
      (geometry) => geometry.kind === 'BufferGeometry',
    );
    expect(largeStepGeometry?.position?.array).toEqual([-50, 0, 0, 50, 0, 0, 0, 0, -50, 0, 0, 50]);
  });

  it('loads the 3D GLB prop from a workspace path and spins it from seek', async () => {
    const blocks = discoverSeries3dBlocks();
    const propBlock = blockByName(blocks, 'series/3d-prop');
    const environment = createFakeThreeEnvironment();
    const run = loadSeries3dBlockAt(propBlock, GOLDEN_CUE_VALUES.prop ?? {}, environment);
    expect(environment.state.loadedGlbUrls).toEqual(['/3d/fixture/cube.glb']);
    await run.settle();
    expect(environment.state.gltfModels).toHaveLength(1);
    const model = environment.state.gltfModels[0];
    expect(model?.scale.x).toBeCloseTo(160);
    expect(model?.position.x).toBeCloseTo(-80);
    expect(model?.position.z).toBeCloseTo(-80);
    const propGroup = environment.state.lastScene?.children.find((child) => child.kind === 'Group');
    run.timeline.seek(0);
    expect(propGroup?.rotation.y).toBeCloseTo((25 * Math.PI) / 180);
    run.timeline.seek(2);
    expect(propGroup?.rotation.y).toBeCloseTo((70 * Math.PI) / 180);
    run.timeline.seek(4);
    expect(propGroup?.rotation.y).toBeCloseTo((115 * Math.PI) / 180);

    const normalizedEnvironment = createFakeThreeEnvironment();
    loadSeries3dBlockAt(
      propBlock,
      { ...(GOLDEN_CUE_VALUES.prop ?? {}), glb: '/3d//fixture/./cube.glb' },
      normalizedEnvironment,
    );
    expect(normalizedEnvironment.state.loadedGlbUrls).toEqual(['/3d/fixture/cube.glb']);

    const emptyEnvironment = createFakeThreeEnvironment();
    const emptyRun = loadSeries3dBlockAt(propBlock, { glb: '' }, emptyEnvironment);
    await emptyRun.settle();
    expect(emptyEnvironment.state.loadedGlbUrls).toEqual([]);

    const unsafeEnvironment = createFakeThreeEnvironment();
    const unsafeRun = loadSeries3dBlockAt(
      propBlock,
      { glb: 'https://example.com/x.glb' },
      unsafeEnvironment,
    );
    expect(unsafeEnvironment.state.loadedGlbUrls).toEqual([]);
    const unsafeError = expectCodedRuntimeError(await rejectionOf(unsafeRun.ready), 'CR-E6103');
    expect(unsafeError.message).toContain('https://example.com/x.glb');
    expect(unsafeError.message).toContain('glb');
    expect(unsafeError.finding.hint).toContain('workspace-relative');
    expect(unsafeError.finding.hint).toContain('.glb');

    const escapeRun = loadSeries3dBlockAt(propBlock, { glb: '../escape.glb' });
    const escapeError = expectCodedRuntimeError(await rejectionOf(escapeRun.ready), 'CR-E6103');
    expect(escapeError.message).toContain('../escape.glb');

    const suffixEnvironment = createFakeThreeEnvironment();
    const suffixRun = loadSeries3dBlockAt(
      propBlock,
      { ...(GOLDEN_CUE_VALUES.prop ?? {}), glb: '3d/fixture/cube.gltf' },
      suffixEnvironment,
    );
    expect(suffixEnvironment.state.loadedGlbUrls).toEqual([]);
    const suffixError = expectCodedRuntimeError(await rejectionOf(suffixRun.ready), 'CR-E6103');
    expect(suffixError.message).toContain('cube.gltf');
    expect(suffixError.message).toContain('.glb');

    const failingEnvironment = createFakeThreeEnvironment();
    failingEnvironment.gltfLoaderClass = class FailingGlbLoader {
      loadAsync(): Promise<never> {
        return Promise.reject(new Error('404 Not Found'));
      }
    };
    const failingRun = loadSeries3dBlockAt(
      propBlock,
      { ...(GOLDEN_CUE_VALUES.prop ?? {}), glb: '3d/missing.glb' },
      failingEnvironment,
    );
    const loadError = expectCodedRuntimeError(await rejectionOf(failingRun.ready), 'CR-E6104');
    expect(loadError.message).toContain('3d/missing.glb');
    expect(loadError.message).toContain('404 Not Found');
    expect(loadError.finding.hint).toContain('3d/missing.glb');
    expect(loadError.finding.hint).toContain('.glb');
  });

  it('scatters props from the seed and advances rotation from the frame alone', async () => {
    const blocks = discoverSeries3dBlocks();
    const scatterBlock = blockByName(blocks, 'series/3d-scatter');
    const first = loadSeries3dBlockAt(scatterBlock, GOLDEN_CUE_VALUES.scatter ?? {});
    await first.settle();
    const geometries = first.state.geometries.filter(
      (geometry) => geometry.kind === 'CylinderGeometry',
    );
    expect(geometries).toHaveLength(6);
    expect(geometries[0]?.args).toEqual([68, 68, 190, 24]);
    const outer = first.state.lastScene?.children.find((child) => child.kind === 'Group');
    expect(outer?.children).toHaveLength(6);
    const positions = outer?.children.map((child) => [
      child.position.x,
      child.position.y,
      child.position.z,
    ]);
    const sameSeed = loadSeries3dBlockAt(scatterBlock, GOLDEN_CUE_VALUES.scatter ?? {});
    await sameSeed.settle();
    const sameOuter = sameSeed.state.lastScene?.children.find((child) => child.kind === 'Group');
    expect(
      sameOuter?.children.map((child) => [child.position.x, child.position.y, child.position.z]),
    ).toEqual(positions);
    const otherSeed = loadSeries3dBlockAt(scatterBlock, {
      ...(GOLDEN_CUE_VALUES.scatter ?? {}),
      seed: 43,
    });
    await otherSeed.settle();
    const otherOuter = otherSeed.state.lastScene?.children.find((child) => child.kind === 'Group');
    expect(
      otherOuter?.children.map((child) => [child.position.x, child.position.y, child.position.z]),
    ).not.toEqual(positions);

    const rotationAt = (timeSeconds: number): number[] => {
      first.timeline.seek(timeSeconds);
      return (outer?.children ?? []).map((child) => child.rotation.y);
    };
    const frameAtOne = rotationAt(1);
    expect(rotationAt(1)).toEqual(frameAtOne);
    expect(rotationAt(2)).not.toEqual(frameAtOne);
  });
});

describe('series 3D golden stills and CPU determinism', () => {
  beforeAll(async () => {
    const capture = await captureGoldenProject();
    capturedBlocks = capture.blocks;
    capturedLabels = capture.labels;
  }, 900_000);

  afterAll(() => {
    if (scratchRoot !== undefined) {
      rmSync(scratchRoot, { recursive: true, force: true });
      scratchRoot = undefined;
      projectDir = undefined;
    }
  });

  it('passes hyperframes lint on every 3D block page', async () => {
    expect(projectDir).toBeDefined();
    if (projectDir === undefined) return;
    for (const block of discoverSeries3dBlocks()) {
      const folder = block.name.split('/')[1] ?? '';
      const compositionFile = join(projectDir, 'blocks', 'series', folder, 'index.html');
      await withHeavyProcessGuards(async (runGuarded) => {
        const run = await runGuarded(
          process.execPath,
          [HYPERFRAMES_BIN, 'lint', compositionFile, '--json'],
          { timeoutMs: 120_000 },
        );
        expect(run.exitCode, `${block.name}\n${run.stdout}\n${run.stderrTail.join('\n')}`).toBe(0);
        const report = JSON.parse(run.stdout) as {
          ok?: boolean;
          errorCount?: number;
          warningCount?: number;
        };
        expect(report.ok, block.name).toBe(true);
        expect(report.errorCount, block.name).toBe(0);
        expect(report.warningCount, block.name).toBe(0);
      });
    }
  }, 300_000);

  it('renders every 3D block to its golden still at PSNR at least 45 dB', async () => {
    expect(capturedBlocks).toBeDefined();
    const update = updateGoldensRequested();
    for (const capture of capturedBlocks ?? []) {
      await expectCaptureMatchesGolden(capture, update);
    }
  }, 300_000);

  it('renders Persian and mixed labels to golden stills at PSNR at least 45 dB', async () => {
    expect(capturedLabels).toBeDefined();
    const update = updateGoldensRequested();
    const labels = capturedLabels ?? [];
    expect(labels.map((capture) => capture.stem)).toEqual(
      LABEL_GOLDEN_CASES.map((labelCase) => labelCase.stem),
    );
    for (const capture of labels) {
      await expectCaptureMatchesGolden(capture, update);
    }
  }, 300_000);

  it('renders two CPU snapshot runs of the same frames byte-identically', () => {
    expect(capturedBlocks).toBeDefined();
    const captures = capturedBlocks ?? [];
    expect(captures).toHaveLength(EXPECTED_SERIES_3D_BLOCK_NAMES.length);
    const hashes = new Set<string>();
    for (const capture of captures) {
      const firstBytes = readFileSync(capture.first);
      const secondBytes = readFileSync(capture.second);
      expect(firstBytes.subarray(0, PNG_SIGNATURE.length), `${capture.name} PNG`).toEqual(
        PNG_SIGNATURE,
      );
      expect(firstBytes.length, `${capture.name} frame bytes`).toBeGreaterThan(3000);
      expect(
        Buffer.compare(firstBytes, secondBytes),
        `${capture.name} byte-identical CPU renders`,
      ).toBe(0);
      hashes.add(createHash('sha256').update(firstBytes).digest('hex'));
    }
    expect(hashes.size, 'every block frame differs from the others').toBe(captures.length);
  });
});
