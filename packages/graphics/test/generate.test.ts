import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutwrightError, toFrame } from '@cutwright/core';
import type { Frame } from '@cutwright/core';
import { stringifyYamlValue } from '@cutwright/schema';
import { describe, expect, it } from 'vitest';

import type {
  BuildLayerPageOptions,
  LayerBlockSource,
  LayerCueInput,
  LayerFont,
} from '../src/generate.js';
import {
  buildLayerData,
  buildLayerPage,
  bundleLayerProject,
  discoverLayerFonts,
  generateLayerPage,
  layerDataText,
  listFolderFiles,
  materializeLayerProject,
  runtimeBundlePath,
} from '../src/generate.js';

import { withTempDir } from './support.js';

/**
 * The layer composition generator (task P5.04): one HyperFrames page
 * per graphics layer (`back`, `front`, `wall`, `full`) that includes
 * the built Cutwright runtime, the generated `data.js` (timeline,
 * words, camera, captions, palette, markers), one mounted
 * sub-composition per cue with its timing and HyperFrames-native
 * variables, and `@font-face` rules for the fonts copied from
 * `assets/fonts`. These tests pin the page shape (the dev-preview
 * host shape from task P5.14, per layer), the seconds conversion at
 * the composition boundary, the staged files, and a clean real
 * `hyperframes lint` run on a generated page. The reel-min snapshot
 * (`golden/layer-reel-min-front.html`) is committed beside this file
 * and reviewed whenever the template changes.
 */

/** Repository root, resolved from this test file (`packages/graphics/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * Composition text for the temporary counter block: native bindings
 * only (task P5.14), with a registered two-second timeline so the
 * real HyperFrames lint accepts the mounted sub-composition.
 */
const COUNTER_COMPOSITION = [
  '<!doctype html>',
  `<html lang="en" data-composition-variables='[{"id":"from","type":"number","label":"From","default":0},{"id":"to","type":"number","label":"To","default":0}]'>`,
  '<head><meta charset="utf-8"></head>',
  '<body>',
  '<div id="root" data-composition-id="series-counter" data-start="0" data-duration="2" data-width="1080" data-height="1920">',
  '<span data-var-text="to">0</span>',
  '</div>',
  '<script>',
  'window.__timelines = window.__timelines || {};',
  'window.__timelines["series-counter"] = { duration: () => 2 };',
  '</script>',
  '</body>',
  '</html>',
  '',
].join('\n');

/**
 * Writes one temporary block folder (`block.yaml` plus composition)
 * below a blocks root, mirroring the discovery layout.
 *
 * @param blocksRoot - Folder holding block groups.
 * @param blockName - Block name with segments joined by `/`.
 * @param layers - Layers the manifest allows.
 * @param compositionText - Composition source to write as `index.html`.
 * @param extraFiles - Extra folder-relative files (assets beside the composition).
 * @returns The block source the generator consumes.
 */
function writeTempBlock(
  blocksRoot: string,
  blockName: string,
  layers: readonly string[],
  compositionText: string,
  extraFiles: Readonly<Record<string, string>> = {},
): LayerBlockSource {
  const directory = join(blocksRoot, ...blockName.split('/'));
  mkdirSync(directory, { recursive: true });
  const manifest = {
    version: 1,
    name: blockName,
    description: 'Temporary block written by the P5.04 generator tests.',
    layer: [...layers],
    duration: { min_s: 0.6, default: 2 },
    variables: [
      { id: 'from', type: 'number', default: 0 },
      { id: 'to', type: 'number', default: 0 },
    ],
    composition: 'index.html',
  };
  writeFileSync(join(directory, 'block.yaml'), stringifyYamlValue(manifest), 'utf8');
  writeFileSync(join(directory, 'index.html'), compositionText, 'utf8');
  for (const [relativePath, text] of Object.entries(extraFiles)) {
    const extraPath = join(directory, ...relativePath.split('/'));
    mkdirSync(dirname(extraPath), { recursive: true });
    writeFileSync(extraPath, text, 'utf8');
  }
  return {
    manifest: {
      version: 1,
      name: blockName,
      description: manifest.description,
      layer: [...layers] as LayerBlockSource['manifest']['layer'],
      duration: { min_s: 0.6, default: 2 },
      variables: [
        { id: 'from', type: 'number', default: 0 },
        { id: 'to', type: 'number', default: 0 },
      ],
      composition: 'index.html',
    },
    directory,
  };
}

/**
 * Brands one test frame count.
 *
 * @param value - Whole frame count.
 * @returns The branded frame.
 */
function frame(value: number): Frame {
  return toFrame(value);
}

/**
 * The counter cue used across page tests: at word frame 210 of
 * segment L04, on screen for two seconds at 30 fps.
 *
 * @param overrides - Cue fields to replace for one fixture.
 * @returns The minimal generator cue input.
 */
function counterCue(overrides: Partial<LayerCueInput> = {}): LayerCueInput {
  return {
    block: 'series/counter',
    layer: 'back',
    startFrame: frame(210),
    endFrame: frame(270),
    vars: { from: 70, to: 1400 },
    cueIndex: 0,
    ...overrides,
  };
}

/**
 * Base page options at the reel profile (1080 by 1920, 30 fps, a
 * 300-frame timeline), with per-test overrides applied last.
 *
 * @param overrides - Options fields to replace for one fixture.
 * @returns The page options.
 */
function pageOptions(overrides: Partial<BuildLayerPageOptions> = {}): BuildLayerPageOptions {
  return {
    layer: 'back',
    width: 1080,
    height: 1920,
    rate: { num: 30, den: 1 },
    totalFrames: 300,
    cues: [],
    blocks: new Map(),
    ...overrides,
  };
}

/**
 * Runs a function expecting a CutwrightError and returns it for code
 * assertions, failing the test when nothing (or something else) throws.
 *
 * @param run - Function expected to throw.
 * @returns The caught CutwrightError.
 */
function captureCutwrightError(run: () => unknown): CutwrightError {
  try {
    run();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to throw a CutwrightError');
}

describe('buildLayerData (P5.04)', () => {
  it('carries timeline, words, camera, captions, palette, markers and cues into data.js', () => {
    const data = buildLayerData(
      pageOptions({
        segments: [{ id: 'L04', startFrame: frame(180), endFrame: frame(300) }],
        words: [{ segmentId: 'L04', text: '۱۴۰۰', startFrame: frame(210), endFrame: frame(225) }],
        markers: [{ name: 'punch', frame: frame(200) }],
        camera: [{ scale: 1.08, x0: 10, y0: 20, layout: 'S' }],
        palette: { brand: '#ff8800' },
        captions: [{ seg: 'L04', text: 'caption' }],
        cues: [counterCue()],
      }),
    );
    expect(data.layer).toBe('back');
    expect(data.timeline).toEqual({
      fps: 30,
      width: 1080,
      height: 1920,
      frames: 300,
      durationSeconds: 10,
    });
    expect(data.segments).toEqual([{ id: 'L04', startFrame: 180, endFrame: 300 }]);
    expect(data.words).toEqual([
      { segmentId: 'L04', text: '۱۴۰۰', startFrame: 210, endFrame: 225 },
    ]);
    expect(data.markers).toEqual([{ name: 'punch', frame: 200 }]);
    expect(data.camera).toEqual([{ scale: 1.08, x0: 10, y0: 20, layout: 'S' }]);
    expect(data.palette).toEqual({ brand: '#ff8800' });
    expect(data.captions).toEqual([{ seg: 'L04', text: 'caption' }]);
    expect(data.cues).toEqual([
      {
        cueIndex: 0,
        block: 'series/counter',
        startFrame: 210,
        endFrame: 270,
        durationFrames: 60,
        vars: { from: 70, to: 1400 },
      },
    ]);
  });

  it('serializes data.js deterministically with sorted keys and a do-not-edit header', () => {
    const first = layerDataText(buildLayerData(pageOptions({ cues: [counterCue()] })));
    const second = layerDataText(buildLayerData(pageOptions({ cues: [counterCue()] })));
    expect(second).toBe(first);
    expect(first.startsWith('// Generated by Cutwright')).toBe(true);
    expect(first).toContain('window.CUTWRIGHT_LAYER_DATA = ');
    // Canonical JSON sorts keys, so `cues` lands before `layer`.
    expect(first.indexOf('"cues"')).toBeLessThan(first.indexOf('"layer"'));
    expect(first.endsWith('\n')).toBe(true);
  });
});

describe('buildLayerPage (P5.04)', () => {
  it('mounts each cue block natively with timing, variables, stable id and track kind', async () => {
    await withTempDir((blocksRoot) => {
      const block = writeTempBlock(
        blocksRoot,
        'series/counter',
        ['back', 'front'],
        COUNTER_COMPOSITION,
      );
      const page = buildLayerPage(
        pageOptions({
          cues: [counterCue(), counterCue({ cueIndex: 1, layer: 'front' })],
          blocks: new Map([['series/counter', block]]),
        }),
      );
      // Root composition carries the whole layer timeline.
      expect(page).toContain(
        '<div id="root" data-composition-id="back-layer" data-start="0" data-duration="10" data-width="1080" data-height="1920" data-no-timeline>',
      );
      // The back cue mounts at 210/30 = 7 s for 60/30 = 2 s, with its
      // variables carried natively (task P5.14) and a stable edit id.
      expect(page).toContain('id="cue-0-series-counter"');
      expect(page).toContain('data-track-kind="graphics"');
      expect(page).toContain('data-composition-src="blocks/series/counter/index.html"');
      expect(page).toContain('data-composition-id="series-counter"');
      expect(page).toContain('data-start="7" data-duration="2"');
      expect(page).toContain('"to":1400');
      // The front-layer cue stays out of the back page.
      expect(page).not.toContain('cue-1-series-counter');
      // Runtime and data load in that order; the module install reads
      // timing data only (variables never ride window.__CUTWRIGHT__).
      expect(page).toContain('<script src="data.js"></script>');
      expect(page).toContain('installCutwrightRuntime({');
      expect(page.indexOf('<script src="data.js">')).toBeLessThan(page.indexOf('runtime.js'));
    });
  });

  it('converts frames to seconds at the timeline rate, never at a hardcoded 30 fps', async () => {
    await withTempDir((blocksRoot) => {
      const block = writeTempBlock(blocksRoot, 'series/counter', ['back'], COUNTER_COMPOSITION);
      const page = buildLayerPage(
        pageOptions({
          rate: { num: 2, den: 1 },
          totalFrames: 10,
          cues: [counterCue({ startFrame: frame(5), endFrame: frame(8) })],
          blocks: new Map([['series/counter', block]]),
        }),
      );
      expect(page).toContain('data-duration="5"');
      expect(page).toContain('data-start="2.5" data-duration="1.5"');
    });
  });

  it('refuses a cue whose block no source provides, with the cue-unknown-block code', () => {
    const error = captureCutwrightError(() =>
      buildLayerPage(pageOptions({ cues: [counterCue()] })),
    );
    expect(error.finding.code).toBe('CR-E6110');
    expect(error.finding.message).toContain('series/counter');
  });

  it('refuses a zero-length cue and invalid page geometry with the invalid-value code', () => {
    const cueError = captureCutwrightError(() =>
      buildLayerPage(
        pageOptions({ cues: [counterCue({ startFrame: frame(10), endFrame: frame(10) })] }),
      ),
    );
    expect(cueError.finding.code).toBe('CR-E1104');
    const widthError = captureCutwrightError(() => buildLayerPage(pageOptions({ width: 0 })));
    expect(widthError.finding.code).toBe('CR-E1104');
    const totalError = captureCutwrightError(() => buildLayerPage(pageOptions({ totalFrames: 0 })));
    expect(totalError.finding.code).toBe('CR-E1104');
  });

  it('refuses fractional frames and compositions it cannot resolve', async () => {
    await withTempDir((root) => {
      const block = writeTempBlock(root, 'series/counter', ['back'], COUNTER_COMPOSITION);
      const fractionalFrame = 10.5 as unknown as Frame;
      const fractional = captureCutwrightError(() =>
        buildLayerPage(
          pageOptions({
            cues: [counterCue({ startFrame: fractionalFrame, endFrame: frame(20) })],
            blocks: new Map([['series/counter', block]]),
          }),
        ),
      );
      expect(fractional.finding.code).toBe('CR-E1104');
      const badName = captureCutwrightError(() =>
        buildLayerPage(
          pageOptions({
            cues: [counterCue({ block: 'Bad Name' })],
            blocks: new Map([['Bad Name', block]]),
          }),
        ),
      );
      expect(badName.finding.code).toBe('CR-E1104');
      const escaping = captureCutwrightError(() =>
        buildLayerPage(
          pageOptions({
            cues: [counterCue()],
            blocks: new Map([
              [
                'series/counter',
                { ...block, manifest: { ...block.manifest, composition: '../x.html' } },
              ],
            ]),
          }),
        ),
      );
      expect(escaping.finding.code).toBe('CR-E1104');
      const missing = captureCutwrightError(() =>
        buildLayerPage(
          pageOptions({
            cues: [counterCue()],
            blocks: new Map([
              [
                'series/counter',
                { ...block, manifest: { ...block.manifest, composition: 'missing.html' } },
              ],
            ]),
          }),
        ),
      );
      expect(missing.finding.code).toBe('CR-E8002');
      // A composition path that is a directory fails on read, not on
      // existence: the generator reports that as a file IO finding.
      const directoryBlock = writeTempBlock(root, 'series/dir', ['back'], COUNTER_COMPOSITION);
      mkdirSync(join(directoryBlock.directory, 'dir.html'));
      const unreadable = captureCutwrightError(() =>
        buildLayerPage(
          pageOptions({
            cues: [counterCue({ block: 'series/dir' })],
            blocks: new Map([
              [
                'series/dir',
                {
                  ...directoryBlock,
                  manifest: { ...directoryBlock.manifest, composition: 'dir.html' },
                },
              ],
            ]),
          }),
        ),
      );
      expect(unreadable.finding.code).toBe('CR-E8004');
    });
  });

  it('refuses a custom template that lost one of its page tokens', () => {
    const error = captureCutwrightError(() =>
      buildLayerPage(pageOptions({ templateText: '<html>{{LAYER}}</html>' })),
    );
    expect(error.finding.code).toBe('CR-E0003');
    expect(error.finding.message).toContain('{{WIDTH}}');
  });

  it('reports the stage path and staged files it cannot write', async () => {
    await withTempDir((root) => {
      const blocksRoot = join(root, 'blocks');
      const block = writeTempBlock(blocksRoot, 'series/counter', ['back'], COUNTER_COMPOSITION);
      writeFileSync(join(root, 'stage-file'), 'not a folder', 'utf8');
      const stageError = captureCutwrightError(() =>
        generateLayerPage({
          ...pageOptions(),
          stageDir: join(root, 'stage-file'),
          runtimeText: '// stub\n',
        }),
      );
      expect(stageError.finding.code).toBe('CR-E8004');

      // A block copy that cannot land under the stage folder fails
      // before the page files are written.
      const copyStage = join(root, 'copy-stage');
      mkdirSync(copyStage, { recursive: true });
      writeFileSync(join(copyStage, 'blocks'), 'not a folder', 'utf8');
      const copyError = captureCutwrightError(() =>
        generateLayerPage({
          ...pageOptions({
            cues: [counterCue()],
            blocks: new Map([['series/counter', block]]),
          }),
          stageDir: copyStage,
          runtimeText: '// stub\n',
        }),
      );
      expect(copyError.finding.code).toBe('CR-E8004');

      // The page is written last through a temp file; a folder sitting
      // on its final name makes the rename fail and leaves no page.
      const pageStage = join(root, 'page-stage');
      mkdirSync(join(pageStage, 'index.html'), { recursive: true });
      const writeError = captureCutwrightError(() =>
        generateLayerPage({
          ...pageOptions(),
          stageDir: pageStage,
          runtimeText: '// stub\n',
        }),
      );
      expect(writeError.finding.code).toBe('CR-E8004');
    });
  });

  it('emits @font-face rules for the fonts it was given', () => {
    const fonts: LayerFont[] = [
      { family: 'Vazirmatn', weight: 800, fileName: 'Vazirmatn-ExtraBold.ttf' },
      { family: 'BarlowCondensed', weight: 700, fileName: 'barlow-condensed-bold.woff2' },
      { family: 'Legacy', weight: 400, fileName: 'Legacy.woff' },
      { family: 'Open', weight: 400, fileName: 'Open.otf' },
    ];
    const page = buildLayerPage(pageOptions({ fonts }));
    expect(page).toContain(
      '@font-face { font-family: "Vazirmatn"; src: url("fonts/Vazirmatn-ExtraBold.ttf") format("truetype"); font-weight: 800; }',
    );
    expect(page).toContain(
      '@font-face { font-family: "BarlowCondensed"; src: url("fonts/barlow-condensed-bold.woff2") format("woff2"); font-weight: 700; }',
    );
    expect(page).toContain(
      '@font-face { font-family: "Legacy"; src: url("fonts/Legacy.woff") format("woff"); font-weight: 400; }',
    );
    expect(page).toContain(
      '@font-face { font-family: "Open"; src: url("fonts/Open.otf") format("opentype"); font-weight: 400; }',
    );
  });
});

describe('discoverLayerFonts (P5.04)', () => {
  it('reads font files sorted, deriving family and weight from the file name', async () => {
    await withTempDir((fontsDir) => {
      writeFileSync(join(fontsDir, 'Vazirmatn-ExtraBold.ttf'), 'fake');
      writeFileSync(join(fontsDir, 'Vazirmatn-Regular.ttf'), 'fake');
      writeFileSync(join(fontsDir, 'Brand-Custom.ttf'), 'fake');
      writeFileSync(join(fontsDir, 'notes.txt'), 'not a font');
      expect(discoverLayerFonts(fontsDir)).toEqual([
        { family: 'Brand-Custom', weight: 400, fileName: 'Brand-Custom.ttf' },
        { family: 'Vazirmatn', weight: 800, fileName: 'Vazirmatn-ExtraBold.ttf' },
        { family: 'Vazirmatn', weight: 400, fileName: 'Vazirmatn-Regular.ttf' },
      ]);
    });
  });

  it('lists only the fonts folder own files, never a font inside a subfolder', async () => {
    await withTempDir((fontsDir) => {
      writeFileSync(join(fontsDir, 'Vazirmatn-Regular.ttf'), 'fake');
      // Fonts are copied flat by file name, so a nested font would be
      // listed by its bare name and then fail to copy.
      mkdirSync(join(fontsDir, 'archive'));
      writeFileSync(join(fontsDir, 'archive', 'Old-Bold.ttf'), 'fake');
      expect(discoverLayerFonts(fontsDir)).toEqual([
        { family: 'Vazirmatn', weight: 400, fileName: 'Vazirmatn-Regular.ttf' },
      ]);
      expect(listFolderFiles(fontsDir, { recursive: false })).toEqual([
        join(fontsDir, 'Vazirmatn-Regular.ttf'),
      ]);
      expect(listFolderFiles(fontsDir)).toEqual([
        join(fontsDir, 'Vazirmatn-Regular.ttf'),
        join(fontsDir, 'archive', 'Old-Bold.ttf'),
      ]);
    });
  });

  it('refuses a fonts folder that does not exist', async () => {
    await withTempDir((root) => {
      const error = captureCutwrightError(() => discoverLayerFonts(join(root, 'missing')));
      expect(error.finding.code).toBe('CR-E8002');
      const filePath = join(root, 'not-a-folder');
      writeFileSync(filePath, 'font?', 'utf8');
      const fileError = captureCutwrightError(() => discoverLayerFonts(filePath));
      expect(fileError.finding.code).toBe('CR-E8002');
    });
  });
});

describe('generateLayerPage (P5.04)', () => {
  it('writes page, data, runtime, copied blocks and fonts, and reports the mount facts', async () => {
    await withTempDir((root) => {
      const blocksRoot = join(root, 'blocks');
      const block = writeTempBlock(blocksRoot, 'series/counter', ['back'], COUNTER_COMPOSITION, {
        'assets/note.txt': 'beside the composition',
      });
      const fontsDir = join(root, 'assets-fonts');
      mkdirSync(fontsDir, { recursive: true });
      writeFileSync(join(fontsDir, 'Vazirmatn-Regular.ttf'), 'fake font bytes');
      const stageDir = join(root, 'stage', 'back');
      const generated = generateLayerPage({
        ...pageOptions({
          cues: [counterCue()],
          blocks: new Map([['series/counter', block]]),
        }),
        stageDir,
        fontsDir,
        runtimeText: '// runtime stub\n',
      });
      expect(generated.pageFile).toBe(join(stageDir, 'index.html'));
      expect(generated.dataFile).toBe(join(stageDir, 'data.js'));
      expect(generated.runtimeFile).toBe(join(stageDir, 'runtime.js'));
      expect(readFileSync(generated.runtimeFile, 'utf8')).toBe('// runtime stub\n');
      expect(readFileSync(generated.dataFile, 'utf8')).toContain('window.CUTWRIGHT_LAYER_DATA');
      expect(readFileSync(generated.pageFile, 'utf8')).toContain('cue-0-series-counter');
      expect(readFileSync(join(stageDir, 'blocks/series/counter/index.html'), 'utf8')).toBe(
        COUNTER_COMPOSITION,
      );
      expect(readFileSync(join(stageDir, 'blocks/series/counter/assets/note.txt'), 'utf8')).toBe(
        'beside the composition',
      );
      expect(readFileSync(join(stageDir, 'fonts/Vazirmatn-Regular.ttf'), 'utf8')).toBe(
        'fake font bytes',
      );
      expect(generated.cues).toEqual([
        {
          cueIndex: 0,
          block: 'series/counter',
          compositionSrc: 'blocks/series/counter/index.html',
          compositionId: 'series-counter',
          startFrame: 210,
          endFrame: 270,
          startSeconds: 7,
          durationSeconds: 2,
        },
      ]);
    });
  });

  it('is byte-deterministic across two generations of the same inputs', async () => {
    await withTempDir((root) => {
      const blocksRoot = join(root, 'blocks');
      const block = writeTempBlock(blocksRoot, 'series/counter', ['back'], COUNTER_COMPOSITION);
      const options = pageOptions({
        cues: [counterCue()],
        blocks: new Map([['series/counter', block]]),
      });
      const firstDir = join(root, 'first');
      const secondDir = join(root, 'second');
      generateLayerPage({ ...options, stageDir: firstDir, runtimeText: '// stub\n' });
      generateLayerPage({ ...options, stageDir: secondDir, runtimeText: '// stub\n' });
      for (const fileName of ['index.html', 'data.js', 'runtime.js']) {
        expect(readFileSync(join(secondDir, fileName), 'utf8')).toBe(
          readFileSync(join(firstDir, fileName), 'utf8'),
        );
      }
    });
  });

  it('points at build:runtime when the built runtime bundle is missing', async () => {
    await withTempDir((root) => {
      const error = captureCutwrightError(() =>
        generateLayerPage({
          ...pageOptions(),
          stageDir: join(root, 'stage'),
          runtimePath: join(root, 'no-such-runtime.js'),
        }),
      );
      expect(error.finding.code).toBe('CR-E8004');
      expect(error.finding.hint).toContain('build:runtime');
    });
    expect(runtimeBundlePath()).toContain(join('runtime', 'dist', 'index.js'));
  });

  it('generates a page that passes real hyperframes lint with zero findings', async () => {
    execFileSync('pnpm', ['--filter', '@cutwright/graphics', 'run', 'build:runtime'], {
      cwd: repoRoot,
      stdio: 'pipe',
      timeout: 120_000,
    });
    const hyperframesBin = join(repoRoot, 'packages/render/node_modules/.bin/hyperframes');
    expect(existsSync(hyperframesBin), 'pinned hyperframes CLI must be installed').toBe(true);
    await withTempDir((root) => {
      const blocksRoot = join(root, 'blocks');
      const block = writeTempBlock(blocksRoot, 'series/counter', ['back'], COUNTER_COMPOSITION);
      const fontsDir = join(repoRoot, 'assets/fonts');
      const stageDir = join(root, 'stage', 'back');
      const generated = generateLayerPage({
        ...pageOptions({ cues: [counterCue()], blocks: new Map([['series/counter', block]]) }),
        stageDir,
        fontsDir,
      });
      const stdout = execFileSync(hyperframesBin, ['lint', '--json', generated.pageFile], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 120_000,
      });
      const report = JSON.parse(stdout) as {
        ok: boolean;
        errorCount: number;
        warningCount: number;
        findings: unknown[];
      };
      expect(report.ok).toBe(true);
      expect(report.errorCount).toBe(0);
      expect(report.warningCount).toBe(0);
      expect(report.findings).toEqual([]);
    });
  }, 300_000);
});

describe('reel-min snapshot (P5.04)', () => {
  it('matches the committed golden page for the examples/reel-min timeline', () => {
    // examples/reel-min/edit.yaml declares segments L01 (0.0 to 4.2 s)
    // and L02 (5.0 to 9.5 s) and no cues yet; the base reel preset
    // delivers 1080 by 1920 at 30 fps, so the frames below are the
    // edit times at that rate and the timeline runs 285 frames.
    const fonts = discoverLayerFonts(join(repoRoot, 'assets/fonts'));
    const page = buildLayerPage({
      layer: 'front',
      width: 1080,
      height: 1920,
      rate: { num: 30, den: 1 },
      totalFrames: 285,
      segments: [
        { id: 'L01', startFrame: frame(0), endFrame: frame(126) },
        { id: 'L02', startFrame: frame(150), endFrame: frame(285) },
      ],
      cues: [],
      blocks: new Map(),
      fonts,
    });
    const golden = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'golden/layer-reel-min-front.html'),
      'utf8',
    );
    expect(page).toBe(golden);
    const data = buildLayerData({
      layer: 'front',
      width: 1080,
      height: 1920,
      rate: { num: 30, den: 1 },
      totalFrames: 285,
      segments: [
        { id: 'L01', startFrame: frame(0), endFrame: frame(126) },
        { id: 'L02', startFrame: frame(150), endFrame: frame(285) },
      ],
      cues: [],
      blocks: new Map(),
    });
    expect(data.timeline.frames).toBe(285);
    expect(data.timeline.durationSeconds).toBe(9.5);
    expect(readdirSync(join(repoRoot, 'assets/fonts')).length).toBeGreaterThan(0);
  });
});

describe('bundleLayerProject and materializeLayerProject (P5.04 fix round)', () => {
  it('carries the whole stage in one page and restores it byte for byte', async () => {
    await withTempDir((root) => {
      const blocksRoot = join(root, 'blocks');
      const block = writeTempBlock(blocksRoot, 'series/counter', ['back'], COUNTER_COMPOSITION, {
        'assets/note.txt': 'beside the composition',
      });
      const fontsDir = join(root, 'assets-fonts');
      mkdirSync(fontsDir, { recursive: true });
      writeFileSync(join(fontsDir, 'Vazirmatn-Regular.ttf'), 'fake font bytes');
      const stageDir = join(root, 'stage', 'back');
      const generated = generateLayerPage({
        ...pageOptions({
          cues: [counterCue()],
          blocks: new Map([['series/counter', block]]),
        }),
        stageDir,
        fontsDir,
        runtimeText: '// runtime stub\n',
      });
      const bundleFile = bundleLayerProject(generated);
      expect(bundleFile).toBe(join(stageDir, 'back.html'));
      const bundled = readFileSync(bundleFile, 'utf8');
      // data.js is inline and the runtime arrives as a data URL, so the
      // published page never imports a sibling script.
      expect(bundled).toContain('window.CUTWRIGHT_LAYER_DATA');
      expect(bundled).toContain('data:text/javascript;base64,');
      expect(bundled).not.toContain('<script src="data.js"></script>');
      expect(bundled).toContain('id="cutwright-layer-project"');

      const projectDir = join(root, 'restored');
      const pageFile = materializeLayerProject(bundleFile, projectDir);
      expect(pageFile).toBe(join(projectDir, 'index.html'));
      expect(readFileSync(pageFile, 'utf8')).toBe(readFileSync(generated.pageFile, 'utf8'));
      expect(readFileSync(join(projectDir, 'data.js'), 'utf8')).toBe(
        readFileSync(generated.dataFile, 'utf8'),
      );
      expect(readFileSync(join(projectDir, 'runtime.js'), 'utf8')).toBe('// runtime stub\n');
      expect(readFileSync(join(projectDir, 'blocks/series/counter/assets/note.txt'), 'utf8')).toBe(
        'beside the composition',
      );
      expect(readFileSync(join(projectDir, 'fonts/Vazirmatn-Regular.ttf'), 'utf8')).toBe(
        'fake font bytes',
      );
      // Bundling twice is deterministic (the same cache key bytes).
      expect(readFileSync(bundleLayerProject(generated), 'utf8')).toBe(bundled);
      expect(listFolderFiles(join(projectDir, 'blocks')).length).toBeGreaterThan(1);
    });
  });

  it('refuses a page without a usable payload and a payload that escapes its folder', async () => {
    await withTempDir((root) => {
      const pageFile = join(root, 'plain.html');
      writeFileSync(pageFile, '<html><body>no payload</body></html>', 'utf8');
      expect(
        captureCutwrightError(() => materializeLayerProject(pageFile, join(root, 'out'))).finding
          .code,
      ).toBe('CR-E8004');

      const escaping = join(root, 'escaping.html');
      writeFileSync(
        escaping,
        [
          '<html><body>',
          '<script type="application/json" id="cutwright-layer-project">',
          JSON.stringify({
            format: 1,
            files: { '../escape.txt': Buffer.from('x').toString('base64') },
          }),
          '</script>',
          '</body></html>',
        ].join(''),
        'utf8',
      );
      expect(
        captureCutwrightError(() => materializeLayerProject(escaping, join(root, 'out'))).finding
          .code,
      ).toBe('CR-E8004');

      const noIndex = join(root, 'no-index.html');
      writeFileSync(
        noIndex,
        [
          '<html><body>',
          '<script type="application/json" id="cutwright-layer-project">',
          JSON.stringify({ format: 1, files: { 'data.js': Buffer.from('x').toString('base64') } }),
          '</script>',
          '</body></html>',
        ].join(''),
        'utf8',
      );
      expect(
        captureCutwrightError(() => materializeLayerProject(noIndex, join(root, 'out-2'))).finding
          .code,
      ).toBe('CR-E8004');
    });
  });
});
