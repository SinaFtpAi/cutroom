import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { checkCommand } from '../src/commands/check.js';
import { runCli } from '../src/index.js';

import {
  asArray,
  asRecord,
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  removeTempDir,
  repoRoot,
  writeWorkspaceFixture,
} from './support.js';

/**
 * Runs `cutwright check` once and returns the exit code and parsed envelope.
 *
 * @param args - Arguments after the `check` command.
 * @param cwd - Working directory for the run.
 * @returns The exit code and validated envelope.
 */
async function checkJson(
  args: readonly string[],
  cwd: string,
): Promise<{ exitCode: number; envelope: ReturnType<typeof parseEnvelopeJson> }> {
  const captured = captureCli({ cwd });
  const exitCode = await runCli(['check', ...args, '--json'], captured.io);
  return { exitCode, envelope: parseEnvelopeJson(captured.stdoutText()) };
}

/**
 * Writes one tiny rendered final into a fixture edit folder. The video
 * is a static colour so the edge audit sees black or frozen frames; the
 * audio is a sine tone so the loudness pre-check has something to
 * measure.
 *
 * @param editDir - Fixture edit folder.
 * @param colour - FFmpeg colour of the video frames.
 */
function writeRenderedFinal(
  editDir: string,
  colour: string,
  options: { size?: string; durationSeconds?: number } = {},
): void {
  const durationSeconds = options.durationSeconds ?? 2;
  mkdirSync(join(editDir, 'renders'), { recursive: true });
  execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=${colour}:s=${options.size ?? '320x240'}:r=30:d=${String(durationSeconds)}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=48000:duration=${String(durationSeconds)}`,
      '-shortest',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      join(editDir, 'renders', 'final.mp4'),
    ],
    { stdio: 'pipe', timeout: 60_000 },
  );
}

/**
 * Builds a fixture preset YAML extending the base reel preset, with an
 * optional graphics block allow-list for cue fixtures.
 *
 * @param blocks - Block globs the preset admits; omitted keeps the base default.
 * @returns The preset file text.
 */
function fixturePresetYaml(blocks?: readonly string[]): string {
  return [
    'version: 1',
    'extends: base/reel',
    'creator:',
    '  id: demo',
    'language:',
    '  ui: fa',
    '  digits: persian',
    '  latin_terms: latin',
    ...(blocks === undefined
      ? []
      : blocks.length === 0
        ? ['graphics:', '  blocks: []']
        : [
            'graphics:',
            '  blocks:',
            ...blocks.map((block) => `    - ${block}`),
            // Fixture workspaces write a motion component under registry/pop;
            // admitting registry/* lets complete-reel cues validate it.
            ...(blocks.includes('registry/*') ? [] : ['    - registry/*']),
          ]),
    '',
  ].join('\n');
}

/**
 * Writes one minimal registry effect component block so a cue can carry
 * a valid motion effect without a shared component pack.
 *
 * @param editDir - Fixture workspace root.
 */
function writeMotionComponent(editDir: string): void {
  const componentDir = join(editDir, 'blocks', 'registry', 'pop');
  mkdirSync(join(componentDir, 'compositions', 'components'), { recursive: true });
  writeFileSync(
    join(componentDir, 'block.yaml'),
    [
      'version: 1',
      'name: registry/pop',
      "description: 'Pop motion component fixture.'",
      'layer: [back, front, wall, full]',
      'duration: { min_s: 0.2, default: 1 }',
      'variables: []',
      'safe_zone: false',
      'composition: compositions/components/pop.html',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(componentDir, 'compositions', 'components', 'pop.html'),
    [
      '<!doctype html>',
      '<html><head><meta charset="utf-8" /></head><body>',
      '<div id="pop-root" data-composition-id="pop" data-start="0" data-duration="1" data-width="1080" data-height="1920">',
      '<div id="pop-layer"></div>',
      '</div>',
      '</body></html>',
      '',
    ].join('\n'),
    'utf8',
  );
}

/**
 * Builds YAML lines for a complete two-segment reel edit: shots with a
 * layout, caption overrides and segment-anchored sound effects cover the
 * line fields the caller's cue list does not repeat.
 *
 * @param cueLines - Cue lines placed after `cues:`.
 * @param options - Optional segment overrides.
 * @returns The edit file text.
 */
function completeEditYaml(
  cueLines: readonly string[],
  options: { segments?: readonly string[] } = {},
): string {
  return [
    'version: 1',
    'kind: reel',
    'preset: demo/reel',
    'title: Check fixture',
    'sources:',
    '  - id: A',
    '    path: footage/fixture.mov',
    'script: script.yaml',
    'takes:',
    '  from: auto',
    'segments:',
    ...(options.segments ?? [
      '  - id: L01',
      '    source: A',
      '    in: 0.0',
      '    out: 4.2',
      '    shots:',
      '      - { at: 0.0, layout: F, zoom: 1.0 }',
      '  - id: L02',
      '    source: A',
      '    in: 5.0',
      '    out: 9.5',
      '    shots:',
      '      - { at: 5.0, layout: F, zoom: 1.0 }',
    ]),
    'captions:',
    '  overrides:',
    '    L01:',
    "      - [2, 'خط اول']",
    '    L02:',
    "      - [2, 'خط دوم']",
    'cues:',
    ...cueLines,
    'sound:',
    '  sfx:',
    '    - at: { segment: L01 }',
    '      sound: click-soft',
    '      gain_db: -6',
    '    - at: { segment: L02 }',
    '      sound: click-soft',
    '      gain_db: -6',
    'export:',
    '  - reel',
    '',
  ].join('\n');
}

/**
 * Writes a complete single-line reel edit whose graphic cue and sound
 * effect both anchor to a spoken word, so the pre-run and resolved
 * word-anchor paths can be tested on a shots-based reel.
 *
 * @param dir - Fixture workspace root.
 */
function writeWordAnchoredReelEdit(dir: string): void {
  writeFileSync(
    join(dir, 'edit.yaml'),
    [
      'version: 1',
      'kind: reel',
      'preset: demo/reel',
      'title: Check fixture',
      'sources:',
      '  - id: A',
      '    path: footage/fixture.mov',
      'script: script.yaml',
      'takes:',
      '  from: auto',
      'segments:',
      '  - id: L01',
      '    source: A',
      '    in: 0.0',
      '    out: 4.2',
      '    shots:',
      '      - { at: 0.0, layout: F, zoom: 1.0 }',
      'captions:',
      '  overrides:',
      '    L01:',
      "      - [2, 'خط اول']",
      'cues:',
      '  - block: starter/logo-reveal',
      '    at: { segment: L01, word: hello }',
      '    layer: full',
      "    vars: { brand: 'استودیو نور', tagline: 'سازنده محتوای آموزشی' }",
      '    effects:',
      '      - component: registry/pop',
      'sound:',
      '  sfx:',
      '    - at: { segment: L01, word: hello }',
      '      sound: click-soft',
      '      gain_db: -6',
      'export:',
      '  - reel',
      '',
    ].join('\n'),
    'utf8',
  );
}

/**
 * Builds a fixture edit YAML with optional cue lines.
 *
 * @param cueLines - YAML lines appended under `cues:`, when the edit has cues.
 * @returns The edit file text.
 */
function fixtureEditYaml(cueLines: readonly string[] = []): string {
  return [
    'version: 1',
    'kind: reel',
    'preset: demo/reel',
    'title: Check fixture',
    'sources:',
    '  - id: A',
    '    path: footage/fixture.mov',
    'script: script.yaml',
    'takes:',
    '  from: auto',
    'segments:',
    '  - id: L01',
    '    source: A',
    '    in: 0.0',
    '    out: 4.2',
    '  - id: L02',
    '    source: A',
    '    in: 5.0',
    '    out: 9.5',
    ...(cueLines.length === 0 ? [] : ['cues:', ...cueLines]),
    'export:',
    '  - reel',
    '',
  ].join('\n');
}

/**
 * Creates a fixture workspace with one valid edit and no cues.
 *
 * @param options - Optional preset blocks and edit cue lines.
 * @returns The fixture root, to remove with `removeTempDir`.
 */
function makeWorkspace(
  options: { blocks?: readonly string[]; cueLines?: readonly string[] } = {},
): string {
  const dir = makeTempDir('cutwright-check-');
  writeWorkspaceFixture(dir, {
    presetYaml: fixturePresetYaml(options.blocks),
    editYaml: fixtureEditYaml(options.cueLines),
  });
  writeFileSync(join(dir, 'script.yaml'), '- fixture line one\n- fixture line two\n', 'utf8');
  return dir;
}

/**
 * Writes one static workspace block whose box always overflows.
 *
 * @param editDir - Fixture workspace root.
 */
function writeOverflowBlock(editDir: string): void {
  const blockDir = join(editDir, 'blocks', 'demo', 'overflow');
  mkdirSync(blockDir, { recursive: true });
  writeFileSync(
    join(blockDir, 'block.yaml'),
    [
      'version: 1',
      'name: demo/overflow',
      'description: Static box whose line overflows.',
      'layer: [front]',
      'duration: { min_s: 0.6, default: 2 }',
      'variables: []',
      'safe_zone: true',
      'composition: index.html',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(blockDir, 'index.html'),
    [
      '<!doctype html>',
      '<html lang="en">',
      '  <head>',
      '    <meta charset="utf-8" />',
      '    <style>',
      '      html, body { margin: 0; width: 1080px; height: 1920px; background: #000; }',
      '      .box {',
      '        position: absolute;',
      '        left: 100px;',
      '        top: 400px;',
      '        width: 200px;',
      '        height: 40px;',
      '        overflow: hidden;',
      '        white-space: nowrap;',
      '        color: #fff;',
      '        background: #000;',
      '        font: 20px sans-serif;',
      '      }',
      '    </style>',
      '  </head>',
      '  <body>',
      '    <div id="root" data-composition-id="demo-overflow" data-start="0" data-duration="2" data-width="1080" data-height="1920">',
      '      <div id="overflow-box" class="box">A line far too long for its box.</div>',
      '    </div>',
      '  </body>',
      '</html>',
      '',
    ].join('\n'),
    'utf8',
  );
}

/**
 * Writes one rendered final with a black picture and silent audio, so
 * the black edge audit and the loudness pre-check both fail.
 *
 * @param editDir - Fixture edit folder.
 */
function writeSilentBlackFinal(editDir: string): void {
  mkdirSync(join(editDir, 'renders'), { recursive: true });
  execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=320x240:r=30:d=2',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=mono',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      join(editDir, 'renders', 'final.mp4'),
    ],
    { stdio: 'pipe', timeout: 60_000 },
  );
}

/**
 * Writes one fake workspace caption block that renders the mounted
 * `lines_html` variable and leaves a demo line of good contrast in
 * place when the variable is empty. The rendered caption line uses a
 * deliberate low contrast, so the contrast finding proves the page
 * audited the real caption lines instead of the demo line.
 *
 * @param editDir - Fixture workspace root.
 */
function writeCaptionFixtureBlock(editDir: string): void {
  const blockDir = join(editDir, 'blocks', 'captions', 'fixture');
  mkdirSync(blockDir, { recursive: true });
  writeFileSync(
    join(blockDir, 'block.yaml'),
    [
      'version: 1',
      'name: captions/fixture',
      'description: Caption block that renders lines_html.',
      'layer: [front]',
      'duration: { min_s: 0.6, default: 2 }',
      'variables:',
      '  - id: lines_html',
      '    type: string',
      '    default: ""',
      'safe_zone: true',
      'composition: index.html',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(blockDir, 'index.html'),
    [
      '<!doctype html>',
      '<html lang="fa" dir="rtl">',
      '  <head>',
      '    <meta charset="utf-8" />',
      '    <style>',
      '      html, body { margin: 0; width: 1080px; height: 1920px; background: #000; }',
      '      #caption-lines {',
      '        position: absolute;',
      '        left: 140px;',
      '        top: 1200px;',
      '        width: 800px;',
      '        height: 80px;',
      '        font: 20px sans-serif;',
      '      }',
      '      #caption-demo { color: #ffffff; background: #000000; }',
      '      .caption-line { color: rgb(106, 106, 106); background: rgb(122, 122, 122); }',
      '    </style>',
      '  </head>',
      '  <body>',
      '    <div id="root" data-composition-id="captions-fixture" data-start="0" data-duration="2" data-width="1080" data-height="1920">',
      '      <div id="caption-lines" class="caption-lines" dir="rtl">',
      '        <span id="caption-demo" class="demo-line" dir="rtl">demo line</span>',
      '      </div>',
      '    </div>',
      '    <script>',
      '      (() => {',
      '        const scopedVars = window.__hyperframes?.getVariables?.() ?? {};',
      '        const linesHtml = scopedVars.lines_html;',
      '        if (typeof linesHtml !== "string" || linesHtml === "") { return; }',
      '        const host = document.getElementById("caption-lines");',
      '        if (host !== null) { host.innerHTML = linesHtml; }',
      '      })();',
      '    </script>',
      '  </body>',
      '</html>',
      '',
    ].join('\n'),
    'utf8',
  );
}

/**
 * Builds steady camera rows for one shot: identical framing at every frame
 * of the shot so the shot's hold and motion start from a known state.
 *
 * @param options - Shot segment, start frame, length and framing values.
 * @returns One camera row per shot frame.
 */
function steadyCameraRows(options: {
  seg: string;
  shot: number;
  startFrame: number;
  frames: number;
  layout: 'F' | 'S' | 'P';
  zoom: number;
  x0: number;
  y0: number;
  scale: number;
}): Record<string, unknown>[] {
  return Array.from({ length: options.frames }, (_, offset) => ({
    f: options.startFrame + offset,
    seg: options.seg,
    line: options.seg,
    layout: options.layout,
    shot: options.shot,
    shot_f0: options.startFrame,
    zoom: options.zoom,
    x0: options.x0,
    y0: options.y0,
    scale: options.scale,
    eye: [540, 690],
    head_top: 400,
    head_cx: 540,
    shoulder: 300,
    personFree: false,
  }));
}

/**
 * Writes a persisted camera document and records it under the camera node
 * in the fixture run state, so check derives framing facts from it.
 *
 * @param editDir - Fixture workspace root.
 * @param rows - Valid camera rows spanning the fixture shots.
 */
function writeCameraDocument(editDir: string, rows: readonly Record<string, unknown>[]): void {
  const cameraPath = join(editDir, 'camera.json');
  writeFileSync(
    cameraPath,
    `${JSON.stringify({ fps: 30, frames: rows.length, rows }, null, 2)}\n`,
    'utf8',
  );
  writeRunState(editDir, {
    camera: { status: 'done', outputPaths: { camera: cameraPath } },
  });
}

/**
 * Writes one persisted run state naming the current run's output paths,
 * the same file the runner saves under `.cutwright/runs/run-current/`.
 *
 * @param editDir - Fixture edit folder.
 * @param nodes - Node records keyed by node id.
 */
function writeRunState(
  editDir: string,
  nodes: Record<string, { status: string; outputPaths: Record<string, string> }>,
): void {
  const runDir = join(editDir, '.cutwright', 'runs', 'run-current');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'state.json'), `${JSON.stringify({ nodes }, null, 2)}\n`, 'utf8');
}

/**
 * Writes one persisted align `words.json` document and records it in
 * the fixture run state under the `words` port.
 *
 * @param editDir - Fixture edit folder.
 * @param words - Aligned words in source seconds.
 */
function writePersistedWords(
  editDir: string,
  words: readonly { text: string; start: number; end: number }[],
): void {
  writePersistedArtifacts(editDir, { words });
}

/**
 * Writes the persisted align and captions artifacts together into one
 * run state, so a fixture that needs both words and captions keeps
 * both output paths.
 *
 * @param editDir - Fixture edit folder.
 * @param options - Aligned words and timed caption groups to persist.
 */
function writePersistedArtifacts(
  editDir: string,
  options: {
    words?: readonly { text: string; start: number; end: number }[];
    groups?: readonly {
      segmentId: string;
      text: string;
      highlights: readonly unknown[];
      range: { startFrame: number; endFrame: number };
    }[];
  },
): void {
  const nodes: Record<string, { status: string; outputPaths: Record<string, string> }> = {};
  if (options.words !== undefined) {
    const wordsPath = join(editDir, 'align-words.json');
    writeFileSync(wordsPath, `${JSON.stringify({ words: options.words }, null, 2)}\n`, 'utf8');
    nodes.align = { status: 'done', outputPaths: { words: wordsPath } };
  }
  if (options.groups !== undefined) {
    const captionsPath = join(editDir, 'captions.json');
    writeFileSync(
      captionsPath,
      `${JSON.stringify({ engine: 'hyperframes', groups: options.groups }, null, 2)}\n`,
      'utf8',
    );
    nodes.captions = { status: 'done', outputPaths: { captionsAss: captionsPath } };
  }
  writeRunState(editDir, nodes);
}

/**
 * Writes one persisted captions JSON document and records it in the
 * fixture run state under the `captionsAss` port.
 *
 * @param editDir - Fixture edit folder.
 * @param groups - Timed caption groups in timeline frames.
 */
function writePersistedCaptions(
  editDir: string,
  groups: readonly {
    segmentId: string;
    text: string;
    highlights: readonly unknown[];
    range: { startFrame: number; endFrame: number };
  }[],
): void {
  writePersistedArtifacts(editDir, { groups });
}

/**
 * Writes one rendered final with moving picture and intentionally quiet
 * audio, so the edge audits pass while the loudness pre-check fails.
 *
 * @param editDir - Fixture edit folder.
 */
function writeQuietMovingFinal(editDir: string): void {
  mkdirSync(join(editDir, 'renders'), { recursive: true });
  execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=320x240:r=30:d=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=2',
      '-shortest',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-af',
      'volume=0.1',
      join(editDir, 'renders', 'final.mp4'),
    ],
    { stdio: 'pipe', timeout: 60_000 },
  );
}

describe('cutwright check', () => {
  it('passes examples/reel-min without a rendered final and under the 20 s budget', async () => {
    const startedAt = Date.now();
    const { exitCode, envelope } = await checkJson(['examples/reel-min'], repoRoot);
    const elapsed = Date.now() - startedAt;
    expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
    expect(envelope.command).toBe('check');
    expect(envelope.findings).toEqual([]);
    expect(envelope.result).toMatchObject({ framesAudited: 4, mediaAudited: false });
    expect(envelope.durationMs).toBeLessThan(20_000);
    expect(elapsed).toBeLessThan(20_000);
  });

  it('passes examples/story-min without reel-only completeness and zoom findings', async () => {
    const { exitCode, envelope } = await checkJson(['examples/story-min'], repoRoot);
    expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
    expect(envelope.findings).toEqual([]);
    expect(envelope.result).toMatchObject({ framesAudited: 0, mediaAudited: false });
  });

  it('times a real browser session with cues under the 20 s budget', async () => {
    const dir = makeWorkspace({ blocks: ['starter/logo-reveal'] });
    try {
      writeMotionComponent(dir);
      writeFileSync(
        join(dir, 'edit.yaml'),
        completeEditYaml([
          '  - block: starter/logo-reveal',
          '    at: { segment: L01 }',
          '    layer: full',
          "    vars: { brand: 'استودیو نور', tagline: 'سازنده محتوای آموزشی' }",
          '    effects:',
          '      - component: registry/pop',
          '  - block: starter/logo-reveal',
          '    at: { segment: L02 }',
          '    layer: full',
          "    vars: { brand: 'استودیو نور', tagline: 'سازنده محتوای آموزشی' }",
          '    effects:',
          '      - component: registry/pop',
        ]),
        'utf8',
      );
      const startedAt = Date.now();
      const { exitCode, envelope } = await checkJson([dir], dir);
      const elapsed = Date.now() - startedAt;
      expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
      expect(envelope.result).toMatchObject({ framesAudited: 4, mediaAudited: false });
      expect(envelope.durationMs).toBeLessThan(20_000);
      expect(elapsed).toBeLessThan(20_000);
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('uses CUTWRIGHT_FONTS_DIR for generated check pages (task P14.08)', async () => {
    const dir = makeWorkspace({
      blocks: ['starter/stat-counter'],
      cueLines: [
        '  - block: starter/stat-counter',
        '    at: { segment: L01 }',
        '    layer: front',
        '    vars: { value: "1234" }',
      ],
    });
    const customFonts = join(dir, 'missing-custom-fonts');
    try {
      await expect(
        checkCommand(
          { path: dir },
          { cwd: dir, env: { CUTWRIGHT_FONTS_DIR: customFonts }, repoRoot },
        ),
      ).rejects.toThrow(customFonts);
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('reports a lint finding through check', async () => {
    const dir = makeWorkspace();
    try {
      writeFileSync(
        join(dir, 'script.yaml'),
        '- خط اول سالم است\n- خط دوم \u2014 بد است\n',
        'utf8',
      );
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E5202');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('refuses a malformed --at value with the usage finding', async () => {
    const { exitCode, envelope } = await checkJson(['examples/reel-min', '--at', 'soon'], repoRoot);
    expect(exitCode).toBe(2);
    expect(envelope.findings.map((item) => item.code)).toContain('CR-E8001');
  });

  it('reports a black render head through the media audit', async () => {
    const dir = makeWorkspace();
    try {
      writeRenderedFinal(dir, 'black');
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E7601');
      expect(existsSync(join(dir, 'renders', 'final.mp4'))).toBe(true);
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('reports a frozen non-black render edge through the media audit', async () => {
    const dir = makeWorkspace();
    try {
      writeRenderedFinal(dir, '0x808080');
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E7602');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('reports a loudness pre-check miss on a moving render', async () => {
    const dir = makeWorkspace();
    try {
      writeQuietMovingFinal(dir);
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      const codes = envelope.findings.map((item) => item.code);
      expect(codes).toContain('CR-E7603');
      expect(codes).not.toContain('CR-E7601');
      expect(codes).not.toContain('CR-E7602');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('keeps the black edge finding when the render audio is silent', async () => {
    const dir = makeWorkspace();
    try {
      writeSilentBlackFinal(dir);
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      const codes = envelope.findings.map((item) => item.code);
      expect(codes).toContain('CR-E7601');
      expect(codes).toContain('CR-E7603');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('renders a clean generated layer page through the browser session with zero findings', async () => {
    const dir = makeWorkspace({ blocks: ['starter/logo-reveal'] });
    try {
      writeMotionComponent(dir);
      writeFileSync(
        join(dir, 'edit.yaml'),
        completeEditYaml([
          '  - block: starter/logo-reveal',
          '    at: { segment: L01 }',
          '    layer: full',
          "    vars: { brand: 'استودیو نور', tagline: 'سازنده محتوای آموزشی' }",
          '    effects:',
          '      - component: registry/pop',
          '  - block: starter/logo-reveal',
          '    at: { segment: L02 }',
          '    layer: full',
          "    vars: { brand: 'استودیو نور', tagline: 'سازنده محتوای آموزشی' }",
          '    effects:',
          '      - component: registry/pop',
        ]),
        'utf8',
      );
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
      expect(envelope.findings).toEqual([]);
      expect(envelope.result).toMatchObject({ framesAudited: 4, mediaAudited: false });
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('audits a faulty generated layer page at cue start and end plus --at, carrying selector and still', async () => {
    const dir = makeWorkspace({
      blocks: ['demo/*'],
      cueLines: ['  - block: demo/overflow', '    at: { segment: L01 }', '    layer: front'],
    });
    try {
      writeOverflowBlock(dir);
      const { exitCode, envelope } = await checkJson([dir, '--at', 'f30', '--snapshots'], dir);
      expect(exitCode).toBe(1);
      const result = asRecord(envelope.result, 'check result');
      expect(result).toMatchObject({ framesAudited: 3, mediaAudited: false });
      const stills = asArray(result.stills, 'check stills').map((still) =>
        asRecord(still, 'check still'),
      );
      expect(stills.map((still) => still.frame)).toEqual([0, 30, 59]);
      const overflow = envelope.findings.find((item) => item.code === 'CR-E7501');
      expect(overflow?.location).toMatchObject({ frame: 0, selector: '#overflow-box' });
      expect(typeof overflow?.data?.still).toBe('string');
      expect(existsSync(String(overflow?.data?.still))).toBe(true);
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('accepts --at in seconds and converts it at the timeline rate', async () => {
    const dir = makeWorkspace({
      blocks: ['demo/*'],
      cueLines: ['  - block: demo/overflow', '    at: { segment: L01 }', '    layer: front'],
    });
    try {
      writeOverflowBlock(dir);
      const { exitCode, envelope } = await checkJson([dir, '--at', '1.5', '--snapshots'], dir);
      expect(exitCode).toBe(1);
      const result = asRecord(envelope.result, 'check result');
      expect(result).toMatchObject({ framesAudited: 3, mediaAudited: false });
      const stills = asArray(result.stills, 'check stills').map((still) =>
        asRecord(still, 'check still'),
      );
      expect(stills.map((still) => still.frame)).toEqual([0, 45, 59]);
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('treats an empty preset block allow-list as admitting no blocks', async () => {
    const dir = makeWorkspace({
      blocks: [],
      cueLines: ['  - block: demo/overflow', '    at: { segment: L01 }', '    layer: front'],
    });
    try {
      writeOverflowBlock(dir);
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      const codes = envelope.findings.map((item) => item.code);
      expect(codes).toContain('CR-E6110');
      expect(codes).not.toContain('CR-E7501');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('defers a word-anchored cue without a false error when no align artifact is persisted', async () => {
    const dir = makeWorkspace({ blocks: ['starter/logo-reveal'] });
    try {
      writeMotionComponent(dir);
      writeWordAnchoredReelEdit(dir);
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
      expect(envelope.findings).toEqual([]);
      expect(envelope.result).toMatchObject({ framesAudited: 0, mediaAudited: false });
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('resolves a word-anchored cue from the persisted align words when present', async () => {
    const dir = makeWorkspace({ blocks: ['starter/logo-reveal'] });
    try {
      writeMotionComponent(dir);
      writeWordAnchoredReelEdit(dir);
      writePersistedWords(dir, [{ text: 'hello', start: 1.0, end: 1.4 }]);
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
      expect(envelope.findings).toEqual([]);
      expect(envelope.result).toMatchObject({ framesAudited: 2, mediaAudited: false });
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('reports a word-anchored cue that the persisted align words do not contain', async () => {
    const dir = makeWorkspace({
      blocks: ['starter/stat-counter'],
      cueLines: [
        '  - block: starter/stat-counter',
        '    at: { segment: L01, word: missing }',
        '    layer: front',
        '    vars: { value: "1234" }',
      ],
    });
    try {
      writePersistedWords(dir, [{ text: 'hello', start: 1.0, end: 1.4 }]);
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E6105');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('audits the real caption lines_html from the persisted captions for a caption block cue', async () => {
    const dir = makeWorkspace({
      blocks: ['captions/*'],
      cueLines: ['  - block: captions/fixture', '    at: { segment: L01 }', '    layer: front'],
    });
    try {
      writeCaptionFixtureBlock(dir);
      writePersistedCaptions(dir, [
        {
          segmentId: 'L01',
          text: 'سلام دنیا',
          highlights: [],
          range: { startFrame: 0, endFrame: 126 },
        },
      ]);
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      const contrast = envelope.findings.find((item) => item.code === 'CR-E7503');
      expect(contrast).toBeDefined();
      expect(String(contrast?.location?.selector)).toContain('caption-line');
      expect(contrast?.data?.page).toBe('front');
      expect(
        envelope.findings.some(
          (item) =>
            item.code === 'CR-E7503' && String(item.location?.selector).includes('caption-demo'),
        ),
      ).toBe(false);
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('fails a reel that ships its own render.mjs renderer (P7.13)', async () => {
    const dir = makeWorkspace();
    try {
      writeFileSync(join(dir, 'render.mjs'), '// reel-local renderer\n', 'utf8');
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      const findings = envelope.findings.filter((item) => item.code === 'CR-E7708');
      expect(findings).toHaveLength(1);
      expect(findings[0]?.location?.file).toContain('render.mjs');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('requires review sign-off before a rendered final counts as final (P7.13)', async () => {
    const dir = makeWorkspace();
    try {
      writeRenderedFinal(dir, 'black');
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E7709');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('refuses edit-list lines that declare shots and cues but miss motion and sound (P7.13)', async () => {
    const dir = makeWorkspace({
      blocks: ['starter/stat-counter'],
      cueLines: [
        '  - block: starter/stat-counter',
        '    at: { segment: L01 }',
        '    layer: front',
        '    vars: { value: "1234" }',
      ],
    });
    try {
      writeFileSync(
        join(dir, 'edit.yaml'),
        [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'title: Check fixture',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'script: script.yaml',
          'takes:',
          '  from: auto',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 0.0',
          '    out: 4.2',
          '    shots:',
          '      - at: 0.0',
          '        layout: F',
          '        zoom: 1.5',
          '  - id: L02',
          '    source: A',
          '    in: 5.0',
          '    out: 9.5',
          '    shots:',
          '      - at: 5.0',
          '        layout: F',
          'cues:',
          '  - block: starter/stat-counter',
          '    at: { segment: L01 }',
          '    layer: front',
          '    vars: { value: "1234" }',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
        'utf8',
      );
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      const codes = envelope.findings.map((item) => item.code);
      expect(codes).toContain('CR-E7705');
      expect(codes).toContain('CR-E7704');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);
});

/**
 * Writes one fake framing fixture block with custom body markup and an
 * optional page framing metadata publication.
 *
 * @param editDir - Fixture workspace root.
 * @param bodyHtml - Markup placed inside the block composition root.
 * @param framing - Optional metadata published on `window.__CUTWRIGHT_FRAMING__`.
 * @param durationSeconds - Default cue duration in seconds; 0.5 when omitted.
 */
function writeFramingBlock(
  editDir: string,
  bodyHtml: string,
  framing?: Readonly<Record<string, unknown>>,
  durationSeconds = 0.5,
): void {
  const blockDir = join(editDir, 'blocks', 'demo', 'framing');
  mkdirSync(blockDir, { recursive: true });
  writeFileSync(
    join(blockDir, 'block.yaml'),
    [
      'version: 1',
      'name: demo/framing',
      'description: Framing fixture block.',
      'layer: [front, back, wall, full]',
      `duration: { min_s: 0.2, default: ${String(durationSeconds)} }`,
      'variables:',
      '  - id: value',
      '    type: string',
      '    default: "ok"',
      '    description: Fixture text value.',
      'safe_zone: true',
      'composition: index.html',
      '',
    ].join('\n'),
    'utf8',
  );
  const metaScript =
    framing === undefined
      ? ''
      : `    <script>window.__CUTWRIGHT_FRAMING__ = ${JSON.stringify(framing)};</script>\n`;
  writeFileSync(
    join(blockDir, 'index.html'),
    [
      '<!doctype html>',
      '<html lang="en">',
      '  <head>',
      '    <meta charset="utf-8" />',
      '    <style>',
      '      * { box-sizing: border-box; }',
      '      html, body { margin: 0; width: 1080px; height: 1920px; background: #000; overflow: hidden; }',
      '      body { color: #fff; font-family: sans-serif; font-size: 40px; }',
      '    </style>',
      '  </head>',
      '  <body>',
      `    <div id="root" data-composition-id="demo-framing" data-start="0" data-duration="${String(durationSeconds)}" data-width="1080" data-height="1920">`,
      bodyHtml,
      '    </div>',
      metaScript.trimEnd(),
      '  </body>',
      '</html>',
      '',
    ]
      .filter((line) => line !== '')
      .join('\n'),
    'utf8',
  );
}

/**
 * Writes one transparent fixture block that draws a single solid box on
 * the composition, so layer stills can be compared with a matching
 * composed final frame.
 *
 * @param editDir - Fixture workspace root.
 * @param name - Block name under `demo/`.
 * @param colour - CSS colour of the box.
 * @param left - Box left edge in composition pixels.
 * @param top - Box top edge in composition pixels.
 */
function writeTransparentBoxBlock(
  editDir: string,
  name: string,
  colour: string,
  left: number,
  top: number,
): void {
  const blockDir = join(editDir, 'blocks', 'demo', name);
  mkdirSync(blockDir, { recursive: true });
  writeFileSync(
    join(blockDir, 'block.yaml'),
    [
      'version: 1',
      `name: demo/${name}`,
      'description: Transparent box fixture block.',
      'layer: [front, back, wall, full]',
      'duration: { min_s: 0.2, default: 1 }',
      'variables: []',
      'safe_zone: true',
      'composition: index.html',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(blockDir, 'index.html'),
    [
      '<!doctype html>',
      '<html lang="en">',
      '  <head>',
      '    <meta charset="utf-8" />',
      '    <style>',
      '      * { box-sizing: border-box; }',
      '      html, body { margin: 0; width: 1080px; height: 1920px; background: transparent; overflow: hidden; }',
      `      .box { position: absolute; left: ${String(left)}px; top: ${String(top)}px; width: 200px; height: 200px; background: ${colour}; }`,
      '    </style>',
      '  </head>',
      '  <body>',
      `    <div id="root" data-composition-id="demo-${name}" data-start="0" data-duration="1" data-width="1080" data-height="1920">`,
      '      <div id="box" class="box"></div>',
      '    </div>',
      '  </body>',
      '</html>',
      '',
    ].join('\n'),
    'utf8',
  );
}

/**
 * Builds a workspace with one `demo/framing` cue on line L01 and the
 * matching fixture block.
 *
 * @param bodyHtml - Block body markup.
 * @param framing - Optional framing metadata.
 * @returns The fixture root, to remove with `removeTempDir`.
 */
function makeFramingWorkspace(
  bodyHtml: string,
  framing?: Readonly<Record<string, unknown>>,
): string {
  const dir = makeWorkspace({
    blocks: ['demo/*'],
    cueLines: [
      '  - block: demo/framing',
      '    at: { segment: L01 }',
      '    layer: front',
      '    vars: { value: "ok" }',
    ],
  });
  writeFramingBlock(dir, bodyHtml, framing);
  return dir;
}

/** Default safe-zone probe markup used by metadata-only fixtures. */
const FRAMING_PROBE =
  '<div id="probe" data-framing-role="label" style="position:absolute;left:120px;top:320px;width:300px;height:80px;font-size:40px;">ok</div>';

/**
 * Writes a measured timeline with a J-cut or L-cut audio track beside
 * the video track, so `cutwright check` derives real audio windows.
 *
 * @param editDir - Fixture edit folder.
 * @param audioClips - Audio clip spans in timeline order, named by line id.
 * @param videoClips - Video clip spans in timeline order, named by line id.
 */
function writeMeasuredTimeline(
  editDir: string,
  audioClips: readonly { name: string; durationFrames: number }[],
  videoClips: readonly { name: string; durationFrames: number }[] = [
    { name: 'L01', durationFrames: 90 },
    { name: 'L02', durationFrames: 120 },
  ],
): void {
  const clip = (name: string, durationFrames: number) => ({
    type: 'Clip',
    name,
    kind: 'media',
    sourceRange: { start: 0, end: durationFrames },
    enabled: true,
  });
  const timeline = {
    type: 'Timeline',
    name: 'check-fixture',
    rate: { num: 30, den: 1 },
    tracks: {
      type: 'Stack',
      name: 'tracks',
      enabled: true,
      children: [
        {
          type: 'Track',
          name: 'Video',
          kind: 'Video',
          enabled: true,
          children: videoClips.map((item) => clip(item.name, item.durationFrames)),
        },
        {
          type: 'Track',
          name: 'Audio',
          kind: 'Audio',
          enabled: true,
          children: audioClips.map((item) => clip(item.name, item.durationFrames)),
        },
      ],
    },
  };
  mkdirSync(join(editDir, 'edit'), { recursive: true });
  writeFileSync(
    join(editDir, 'edit', 'timeline.json'),
    `${JSON.stringify(timeline, null, 2)}\n`,
    'utf8',
  );
}

/**
 * Writes a two-segment edit whose lines have explicit shots and sound
 * cues, used by the J/L-cut fixtures.
 *
 * @param editDir - Fixture edit folder.
 * @param cueLines - YAML lines appended under `cues:`.
 * @param extraTop - Extra top-level YAML lines inserted before `export:`.
 */
function writeJlcEdit(
  editDir: string,
  cueLines: readonly string[],
  extraTop: readonly string[] = [],
): void {
  writeFileSync(
    join(editDir, 'edit.yaml'),
    [
      'version: 1',
      'kind: reel',
      'preset: demo/reel',
      'title: Check fixture',
      'sources:',
      '  - id: A',
      '    path: footage/fixture.mov',
      'script: script.yaml',
      'takes:',
      '  from: auto',
      'segments:',
      '  - id: L01',
      '    source: A',
      '    in: 0.0',
      '    out: 3.0',
      '    shots:',
      '      - { at: 0.0, layout: F, zoom: 1.0 }',
      '  - id: L02',
      '    source: A',
      '    in: 5.0',
      '    out: 9.0',
      '    shots:',
      '      - { at: 5.0, layout: F, zoom: 1.0 }',
      'captions:',
      '  overrides:',
      '    L01:',
      "      - [2, 'خط اول']",
      '    L02:',
      "      - [2, 'خط دوم']",
      'cues:',
      ...cueLines,
      ...extraTop,
      'sound:',
      '  sfx:',
      '    - at: { segment: L01 }',
      '      sound: click-soft',
      '      gain_db: -6',
      '    - at: { segment: L02 }',
      '      sound: click-soft',
      '      gain_db: -6',
      'export:',
      '  - reel',
      '',
    ].join('\n'),
    'utf8',
  );
}

/**
 * Writes a `review_notes.json` approval for one rendered final, letting
 * a test set the render hash or variant mismatch.
 *
 * @param editDir - Fixture edit folder holding `renders/final.mp4`.
 * @param options - Variant and approval hash overrides.
 */
function writeReviewApproval(
  editDir: string,
  options: {
    draftVariantId?: string;
    approvalVariantId?: string;
    approvalSha?: string;
  } = {},
): void {
  const finalPath = join(editDir, 'renders', 'final.mp4');
  const finalSha = createHash('sha256').update(readFileSync(finalPath)).digest('hex');
  const draftVariantId = options.draftVariantId ?? 'cut-a';
  const approvalVariantId = options.approvalVariantId ?? draftVariantId;
  const document = {
    schemaVersion: 1,
    drafts: {
      'draft-a': {
        draftId: 'draft-a',
        variantId: draftVariantId,
        videoPath: finalPath,
        fileSha256: finalSha,
        frameMapFile: 'review_frame_maps/draft-a.json',
        sourceFingerprints: {},
        segments: {},
        crop: null,
        registeredAt: '2026-12-17T00:00:00.000Z',
      },
    },
    notes: [],
    approvals: {
      [approvalVariantId]: {
        variantId: approvalVariantId,
        draftId: 'draft-a',
        approvedBy: 'reviewer',
        approvedAt: '2026-12-17T00:00:00.000Z',
        renderFingerprint: options.approvalSha ?? finalSha,
        sourceFingerprints: {},
        segmentFingerprints: {},
        crop: null,
        noteFrames: {},
      },
    },
    latestDraftByVariant: { [draftVariantId]: 'draft-a' },
    currentSharedBody: null,
  };
  writeFileSync(
    join(editDir, 'review_notes.json'),
    `${JSON.stringify(document, null, 2)}\n`,
    'utf8',
  );
}

describe('cutwright check P7.13 seeded reel, framing and build faults', () => {
  it('reports CR-E7701 for a line with no usable in and out frame', async () => {
    const dir = makeWorkspace();
    try {
      writeFileSync(
        join(dir, 'edit.yaml'),
        [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'title: Check fixture',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'script: script.yaml',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 1.0',
          '    out: 1.0',
          '    shots:',
          '      - at: 1.0',
          '        layout: F',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
        'utf8',
      );
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E7701');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('reports CR-E7702, CR-E7703, CR-E7706 and CR-E7707 through check', async () => {
    for (const [code, extraLines, cueLines] of [
      ['CR-E7702', ['    shots:', '      - at: 0.0'], []],
      ['CR-E7703', ['    shots:', '      - at: 0.0', '        layout: F'], []],
      [
        'CR-E7706',
        ['    shots:', '      - at: 0.0', '        layout: F'],
        [
          'cues:',
          '  - block: demo/framing',
          '    at: { segment: L01 }',
          '    layer: front',
          '    vars: { value: "ok" }',
        ],
      ],
      [
        'CR-E7707',
        ['    shots:', '      - at: 0.0', '        layout: F'],
        ['cues:', '  - block: demo/framing', '    at: { segment: L01 }', '    layer: front'],
      ],
    ] as const) {
      const dir = makeWorkspace({ blocks: ['demo/*'] });
      try {
        writeFramingBlock(dir, FRAMING_PROBE);
        writeFileSync(
          join(dir, 'edit.yaml'),
          [
            'version: 1',
            'kind: reel',
            'preset: demo/reel',
            'title: Check fixture',
            'sources:',
            '  - id: A',
            '    path: footage/fixture.mov',
            'script: script.yaml',
            'segments:',
            '  - id: L01',
            '    source: A',
            '    in: 0.0',
            '    out: 4.2',
            ...extraLines,
            ...cueLines,
            'export:',
            '  - reel',
            '',
          ].join('\n'),
          'utf8',
        );
        const { exitCode, envelope } = await checkJson([dir], dir);
        expect(exitCode, code).toBe(1);
        expect(
          envelope.findings.map((item) => item.code),
          code,
        ).toContain(code);
      } finally {
        removeTempDir(dir);
      }
    }
  }, 120_000);

  const framingFixtures: readonly {
    code: string;
    body: string;
    framing?: Readonly<Record<string, unknown>>;
  }[] = [
    {
      code: 'CR-E7710',
      body: '<div id="matte-box" data-matte-alpha="0.4" data-framing-role="label" style="position:absolute;left:120px;top:320px;width:300px;height:80px;font-size:40px;">matte</div>',
    },
    {
      code: 'CR-E7711',
      body: [
        '<div id="label-a" data-framing-role="label" style="position:absolute;left:100px;top:320px;width:300px;height:80px;font-size:40px;">Label A</div>',
        '<div id="label-b" data-framing-role="label" style="position:absolute;left:240px;top:340px;width:300px;height:80px;font-size:40px;">Label B</div>',
      ].join(''),
    },
    {
      code: 'CR-E7712',
      body: [
        '<div id="label-a" data-framing-role="label" style="position:absolute;left:100px;top:420px;width:300px;height:80px;font-size:40px;">Label</div>',
        '<div id="panel-a" data-framing-role="panel" style="position:absolute;left:260px;top:440px;width:300px;height:120px;font-size:40px;">Panel</div>',
      ].join(''),
    },
    {
      code: 'CR-E7713',
      body: '<div id="small-label" data-framing-role="label" style="position:absolute;left:120px;top:320px;width:300px;height:60px;font-size:20px;">small</div>',
    },
    {
      code: 'CR-E7714',
      body: '<div id="small-panel" data-framing-role="panel" style="position:absolute;left:120px;top:320px;width:300px;height:60px;font-size:20px;">panel</div>',
    },
    {
      code: 'CR-E7715',
      body: '<div id="small-band" data-framing-role="band" style="position:absolute;left:100px;top:300px;width:200px;height:100px;font-size:40px;">band</div>',
    },
    {
      code: 'CR-E7716',
      body: '<div id="cap" class="caption-line" data-caption-line dir="ltr" style="position:absolute;left:100px;top:1010px;width:600px;height:80px;font-size:40px;line-height:80px;color:#fff;background:#000;">caption</div>',
      framing: { headTrack: { lowerLipY: 1000, headTopY: 500 } },
    },
    {
      code: 'CR-E7717',
      body: '<div id="panel-a" data-framing-role="panel" style="position:absolute;left:120px;top:300px;width:300px;height:80px;font-size:40px;">panel</div>',
      framing: { headTrack: { lowerLipY: 900, headTopY: 400 } },
    },
    {
      code: 'CR-E7718',
      body: FRAMING_PROBE,
      framing: {
        matteScales: [
          { layoutId: 'F', matteScale: 1 },
          { layoutId: 'F', matteScale: 1.3 },
        ],
      },
    },
    {
      code: 'CR-E7719',
      body: FRAMING_PROBE,
      framing: { backgroundTreatments: ['paper', 'dark-room'] },
    },
    {
      code: 'CR-E7721',
      body: FRAMING_PROBE,
      framing: { frameScales: [{ frame: 0, scale: 1.4 }] },
    },
    {
      code: 'CR-E7722',
      body: FRAMING_PROBE,
      framing: { staticHolds: [{ label: 'band', startFrame: 0, endFrame: 91 }] },
    },
    {
      code: 'CR-E7723',
      body: FRAMING_PROBE,
      framing: {
        motionSamples: [
          { frame: 0, x: 0, y: 0 },
          { frame: 1, x: 2, y: 0 },
          { frame: 2, x: 4, y: 0 },
          { frame: 3, x: 60, y: 0 },
          { frame: 4, x: 62, y: 0 },
        ],
      },
    },
  ];

  for (const fixture of framingFixtures) {
    it(`reports ${fixture.code} through cutwright check`, async () => {
      const dir = makeFramingWorkspace(fixture.body, fixture.framing);
      try {
        const { exitCode, envelope } = await checkJson([dir], dir);
        expect(exitCode).toBe(1);
        expect(envelope.findings.map((item) => item.code)).toContain(fixture.code);
      } finally {
        removeTempDir(dir);
      }
    }, 120_000);
  }

  it('publishes framing facts from a generated production block and saved camera and matte artifacts', async () => {
    const dir = makeWorkspace({
      blocks: ['starter/callout-card'],
      cueLines: [
        '  - block: starter/callout-card',
        '    at: { segment: L01 }',
        '    layer: front',
        '    vars: { label: "نکته", text: "جمله" }',
      ],
    });
    try {
      const cameraPath = join(dir, 'camera.json');
      writeFileSync(
        cameraPath,
        `${JSON.stringify(
          {
            fps: 30,
            frames: 1,
            rows: [
              {
                f: 0,
                seg: 'L01',
                line: 'L01',
                layout: 'F',
                shot: 0,
                shot_f0: 0,
                zoom: 1.4,
                x0: 0,
                y0: 0,
                scale: 0.5,
                eye: [540, 690],
                head_top: 400,
                head_cx: 540,
                shoulder: 300,
                personFree: false,
              },
            ],
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      const mattePath = join(dir, 'matte.mp4');
      execFileSync(
        'ffmpeg',
        [
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'color=c=white:s=64x64:r=30:d=5',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          mattePath,
        ],
        { stdio: 'pipe', timeout: 60_000 },
      );
      writeRunState(dir, {
        camera: { status: 'done', outputPaths: { camera: cameraPath } },
        matte: { status: 'done', outputPaths: { matte: mattePath } },
      });
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      const codes = envelope.findings.map((item) => item.code);
      expect(codes).toContain('CR-E7710');
      expect(codes).toContain('CR-E7713');
      expect(codes).not.toContain('CR-E7714');
      expect(codes).toContain('CR-E7721');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('does not report CR-E7723 across a camera layout and zoom cut', async () => {
    const dir = makeFramingWorkspace(FRAMING_PROBE);
    try {
      writeCameraDocument(dir, [
        ...steadyCameraRows({
          seg: 'L01',
          shot: 0,
          startFrame: 0,
          frames: 60,
          layout: 'F',
          zoom: 1,
          x0: 0,
          y0: 0,
          scale: 0.5,
        }),
        ...steadyCameraRows({
          seg: 'L02',
          shot: 0,
          startFrame: 60,
          frames: 60,
          layout: 'S',
          zoom: 1.5,
          x0: 300,
          y0: 0,
          scale: 0.5,
        }),
      ]);
      const { envelope } = await checkJson([dir], dir);
      expect(envelope.findings.map((item) => item.code)).not.toContain('CR-E7723');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('does not merge static holds across a cut with identical framing', async () => {
    const dir = makeFramingWorkspace(FRAMING_PROBE);
    try {
      writeCameraDocument(dir, [
        ...steadyCameraRows({
          seg: 'L01',
          shot: 0,
          startFrame: 0,
          frames: 60,
          layout: 'F',
          zoom: 1,
          x0: 0,
          y0: 0,
          scale: 0.5,
        }),
        ...steadyCameraRows({
          seg: 'L02',
          shot: 0,
          startFrame: 60,
          frames: 60,
          layout: 'F',
          zoom: 1,
          x0: 0,
          y0: 0,
          scale: 0.5,
        }),
      ]);
      const { envelope } = await checkJson([dir], dir);
      expect(envelope.findings.map((item) => item.code)).not.toContain('CR-E7722');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('does not report CR-E7715 for a generated lower-third accent rule block', async () => {
    const dir = makeWorkspace({
      blocks: ['starter/lt-accent-rule'],
      cueLines: [
        '  - block: starter/lt-accent-rule',
        '    at: { segment: L01 }',
        '    layer: front',
        '    vars: { name: "سارا رضایی", role: "مدیر محصول", accent: "#ff5a36" }',
      ],
    });
    try {
      const { envelope } = await checkJson([dir], dir);
      expect(envelope.findings.map((item) => item.code)).not.toContain('CR-E7715');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('classifies a generated card label chip as a label, not panel text', async () => {
    const dir = makeWorkspace({
      blocks: ['starter/callout-card'],
      cueLines: [
        '  - block: starter/callout-card',
        '    at: { segment: L01 }',
        '    layer: front',
        '    vars: { label: "نکته", text: "جمله" }',
      ],
    });
    try {
      const { envelope } = await checkJson([dir], dir);
      const codes = envelope.findings.map((item) => item.code);
      expect(codes).toContain('CR-E7713');
      expect(codes).not.toContain('CR-E7714');
      expect(codes).not.toContain('CR-E7712');
      const labelFinding = envelope.findings.find((item) => item.code === 'CR-E7713');
      expect(String(labelFinding?.location?.selector)).toContain('label');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('does not report CR-E7723 across a same-segment shot punch-in', async () => {
    const dir = makeFramingWorkspace(FRAMING_PROBE);
    try {
      writeCameraDocument(dir, [
        ...steadyCameraRows({
          seg: 'L01',
          shot: 0,
          startFrame: 0,
          frames: 60,
          layout: 'F',
          zoom: 1,
          x0: 0,
          y0: 0,
          scale: 0.5,
        }),
        ...steadyCameraRows({
          seg: 'L01',
          shot: 1,
          startFrame: 60,
          frames: 60,
          layout: 'S',
          zoom: 1.5,
          x0: 300,
          y0: 0,
          scale: 0.5,
        }),
      ]);
      const { envelope } = await checkJson([dir], dir);
      expect(envelope.findings.map((item) => item.code)).not.toContain('CR-E7723');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('does not merge static holds across a same-segment shot cut', async () => {
    const dir = makeFramingWorkspace(FRAMING_PROBE);
    try {
      writeCameraDocument(dir, [
        ...steadyCameraRows({
          seg: 'L01',
          shot: 0,
          startFrame: 0,
          frames: 60,
          layout: 'F',
          zoom: 1,
          x0: 0,
          y0: 0,
          scale: 0.5,
        }),
        ...steadyCameraRows({
          seg: 'L01',
          shot: 1,
          startFrame: 60,
          frames: 60,
          layout: 'F',
          zoom: 1,
          x0: 0,
          y0: 0,
          scale: 0.5,
        }),
      ]);
      const { envelope } = await checkJson([dir], dir);
      expect(envelope.findings.map((item) => item.code)).not.toContain('CR-E7722');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('does not report CR-E7715 for a generated dark-card lower third', async () => {
    const dir = makeWorkspace({
      blocks: ['starter/lt-dark-card'],
      cueLines: [
        '  - block: starter/lt-dark-card',
        '    at: { segment: L01 }',
        '    layer: front',
        '    vars: { name: "مریم احمدی", role: "پژوهشگر حافظه و یادگیری" }',
      ],
    });
    try {
      const { envelope } = await checkJson([dir], dir);
      expect(envelope.findings.map((item) => item.code)).not.toContain('CR-E7715');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('does not report CR-E7715 for a generated logo reveal rule', async () => {
    const dir = makeWorkspace({
      blocks: ['starter/logo-reveal'],
      cueLines: [
        '  - block: starter/logo-reveal',
        '    at: { segment: L01 }',
        '    layer: full',
        '    vars: { brand: "استودیو نور", tagline: "سازنده محتوای آموزشی" }',
      ],
    });
    try {
      const { envelope } = await checkJson([dir], dir);
      expect(envelope.findings.map((item) => item.code)).not.toContain('CR-E7715');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('reports CR-E7720 for a same-zoom splice between consecutive takes', async () => {
    const dir = makeWorkspace();
    try {
      writeFileSync(
        join(dir, 'edit.yaml'),
        [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'title: Check fixture',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'script: script.yaml',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 0.0',
          '    out: 4.2',
          '    shots:',
          '      - at: 0.0',
          '        layout: F',
          '        zoom: 1.5',
          '  - id: L02',
          '    source: A',
          '    in: 5.0',
          '    out: 9.5',
          '    shots:',
          '      - at: 5.0',
          '        layout: F',
          '        zoom: 1.5',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
        'utf8',
      );
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E7720');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('reports CR-E7724 for an unspoken caption number and CR-E7726 for no highlights', async () => {
    const numberDir = makeWorkspace();
    const highlightDir = makeWorkspace();
    try {
      writePersistedArtifacts(numberDir, {
        words: [{ text: 'عدد', start: 0.0, end: 0.5 }],
        groups: [
          {
            segmentId: 'L01',
            text: 'عدد ۴۲',
            highlights: [{ text: '۴۲' }],
            range: { startFrame: 0, endFrame: 30 },
          },
        ],
      });
      const numberResult = await checkJson([numberDir], numberDir);
      expect(numberResult.exitCode).toBe(1);
      expect(numberResult.envelope.findings.map((item) => item.code)).toContain('CR-E7724');

      writePersistedCaptions(highlightDir, [
        {
          segmentId: 'L01',
          text: 'سلام',
          highlights: [],
          range: { startFrame: 0, endFrame: 30 },
        },
      ]);
      const highlightResult = await checkJson([highlightDir], highlightDir);
      expect(highlightResult.exitCode).toBe(1);
      expect(highlightResult.envelope.findings.map((item) => item.code)).toContain('CR-E7726');
    } finally {
      removeTempDir(numberDir);
      removeTempDir(highlightDir);
    }
  }, 120_000);

  it('reports CR-E7725 for a cue starting inside 150 ms before a cut', async () => {
    const dir = makeWorkspace({
      blocks: ['demo/*'],
      cueLines: [
        '  - block: demo/framing',
        '    at: { frame: 124 }',
        '    layer: front',
        '    vars: { value: "ok" }',
      ],
    });
    try {
      writeFramingBlock(dir, FRAMING_PROBE);
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E7725');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('passes a clean J-cut and L-cut edit and fails picture layers following the audio', async () => {
    const cleanDir = makeWorkspace({
      blocks: ['demo/*'],
    });
    const cleanLcutDir = makeWorkspace({
      blocks: ['demo/*'],
    });
    const jcutDir = makeWorkspace({
      blocks: ['demo/*'],
    });
    const lcutDir = makeWorkspace({
      blocks: ['demo/*'],
    });
    try {
      writeFramingBlock(cleanDir, FRAMING_PROBE);
      writeMotionComponent(cleanDir);
      writeJlcEdit(cleanDir, [
        '  - block: demo/framing',
        '    at: { frame: 0 }',
        '    layer: front',
        '    vars: { value: "l01" }',
        '    effects:',
        '      - component: registry/pop',
        '  - block: demo/framing',
        '    at: { frame: 60 }',
        '    layer: front',
        '    vars: { value: "lead" }',
        '    effects:',
        '      - component: registry/pop',
        '  - block: demo/framing',
        '    at: { frame: 90 }',
        '    layer: back',
        '    vars: { value: "pic" }',
        '    effects:',
        '      - component: registry/pop',
      ]);
      writeMeasuredTimeline(cleanDir, [
        { name: 'L01', durationFrames: 60 },
        { name: 'L02', durationFrames: 150 },
      ]);
      const cleanResult = await checkJson([cleanDir], cleanDir);
      expect(cleanResult.exitCode, JSON.stringify(cleanResult.envelope.findings)).toBe(0);
      expect(cleanResult.envelope.findings.map((item) => item.code)).not.toContain('CR-E7727');

      writeFramingBlock(cleanLcutDir, FRAMING_PROBE);
      writeMotionComponent(cleanLcutDir);
      writeJlcEdit(cleanLcutDir, [
        '  - block: demo/framing',
        '    at: { frame: 95 }',
        '    layer: front',
        '    vars: { value: "tail" }',
        '    effects:',
        '      - component: registry/pop',
        '  - block: demo/framing',
        '    at: { frame: 0 }',
        '    layer: back',
        '    vars: { value: "pic" }',
        '    effects:',
        '      - component: registry/pop',
        '  - block: demo/framing',
        '    at: { frame: 120 }',
        '    layer: front',
        '    vars: { value: "l02" }',
        '    effects:',
        '      - component: registry/pop',
      ]);
      writeMeasuredTimeline(cleanLcutDir, [
        { name: 'L01', durationFrames: 120 },
        { name: 'L02', durationFrames: 90 },
      ]);
      const cleanLcutResult = await checkJson([cleanLcutDir], cleanLcutDir);
      expect(cleanLcutResult.exitCode, JSON.stringify(cleanLcutResult.envelope.findings)).toBe(0);
      expect(cleanLcutResult.envelope.findings.map((item) => item.code)).not.toContain('CR-E7727');

      writeFramingBlock(jcutDir, FRAMING_PROBE);
      writeJlcEdit(jcutDir, [
        '  - block: demo/framing',
        '    at: { frame: 60 }',
        '    layer: back',
        '    vars: { value: "lead" }',
      ]);
      writeMeasuredTimeline(jcutDir, [
        { name: 'L01', durationFrames: 60 },
        { name: 'L02', durationFrames: 150 },
      ]);
      const jcutResult = await checkJson([jcutDir], jcutDir);
      const jcutFinding = jcutResult.envelope.findings.find((item) => item.code === 'CR-E7727');
      expect(jcutFinding).toBeDefined();
      expect(jcutFinding?.data?.lineId).toBe('L02');

      writeFramingBlock(lcutDir, FRAMING_PROBE);
      writeJlcEdit(lcutDir, [
        '  - block: demo/framing',
        '    at: { frame: 95 }',
        '    layer: wall',
        '    vars: { value: "tail" }',
      ]);
      writeMeasuredTimeline(lcutDir, [
        { name: 'L01', durationFrames: 120 },
        { name: 'L02', durationFrames: 90 },
      ]);
      const lcutResult = await checkJson([lcutDir], lcutDir);
      const lcutFinding = lcutResult.envelope.findings.find((item) => item.code === 'CR-E7727');
      expect(lcutFinding).toBeDefined();
      expect(lcutFinding?.data?.lineId).toBe('L01');
    } finally {
      removeTempDir(cleanDir);
      removeTempDir(cleanLcutDir);
      removeTempDir(jcutDir);
      removeTempDir(lcutDir);
    }
  }, 120_000);

  it('reports CR-E7728 when a captured still differs from the rendered final frame', async () => {
    const dir = makeFramingWorkspace(FRAMING_PROBE);
    try {
      writeRenderedFinal(dir, 'blue', { size: '1080x1920', durationSeconds: 1 });
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E7728');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('passes still parity for a multi-layer footage edit with a base and matte artifact', async () => {
    const dir = makeWorkspace({
      blocks: ['demo/*'],
      cueLines: [
        '  - block: demo/backbox',
        '    at: { frame: 0 }',
        '    layer: back',
        '  - block: demo/frontbox',
        '    at: { frame: 0 }',
        '    layer: front',
      ],
    });
    try {
      writeTransparentBoxBlock(dir, 'backbox', '#808080', 100, 100);
      writeTransparentBoxBlock(dir, 'frontbox', '#ffffff', 400, 400);
      mkdirSync(join(dir, 'footage'), { recursive: true });
      mkdirSync(join(dir, 'renders'), { recursive: true });
      const basePath = join(dir, 'footage', 'base.mp4');
      const mattePath = join(dir, 'footage', 'matte.mp4');
      const finalPath = join(dir, 'renders', 'final.mp4');
      const encode = (args: readonly string[]): void => {
        execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args], {
          stdio: 'pipe',
          timeout: 60_000,
        });
      };
      encode([
        '-f',
        'lavfi',
        '-i',
        'color=c=0x202020:s=1080x1920:r=30:d=1',
        '-c:v',
        'libx264',
        '-crf',
        '12',
        '-pix_fmt',
        'yuv420p',
        basePath,
      ]);
      encode([
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=1080x1920:r=30:d=1',
        '-c:v',
        'libx264',
        '-crf',
        '12',
        '-pix_fmt',
        'yuv420p',
        mattePath,
      ]);
      encode([
        '-i',
        basePath,
        '-vf',
        'drawbox=x=100:y=100:w=200:h=200:color=0x808080:t=fill,drawbox=x=400:y=400:w=200:h=200:color=white:t=fill',
        '-c:v',
        'libx264',
        '-crf',
        '12',
        '-pix_fmt',
        'yuv420p',
        finalPath,
      ]);
      writeRunState(dir, {
        base: { status: 'done', outputPaths: { base: basePath } },
        matte: { status: 'done', outputPaths: { matte: mattePath } },
      });
      const { envelope } = await checkJson([dir], dir);
      expect(envelope.findings.map((item) => item.code)).not.toContain('CR-E7728');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('accepts sound cues anchored by seconds and marker through check', async () => {
    const dir = makeWorkspace({
      blocks: ['starter/stat-counter'],
      cueLines: [
        '  - block: starter/stat-counter',
        '    at: { segment: L01 }',
        '    layer: front',
        '    vars: { value: "1234" }',
        '  - block: starter/stat-counter',
        '    at: { segment: L02 }',
        '    layer: front',
        '    vars: { value: "1234" }',
      ],
    });
    try {
      writeFileSync(
        join(dir, 'edit.yaml'),
        [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'title: Check fixture',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'script: script.yaml',
          'takes:',
          '  from: auto',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 0.0',
          '    out: 4.2',
          '    shots:',
          '      - at: 0.0',
          '        layout: F',
          '  - id: L02',
          '    source: A',
          '    in: 5.0',
          '    out: 9.5',
          '    shots:',
          '      - at: 5.0',
          '        layout: F',
          'markers:',
          '  - name: hit',
          '    at: 6.0',
          'cues:',
          '  - block: starter/stat-counter',
          '    at: { segment: L01 }',
          '    layer: front',
          '    vars: { value: "1234" }',
          '  - block: starter/stat-counter',
          '    at: { segment: L02 }',
          '    layer: front',
          '    vars: { value: "1234" }',
          'sound:',
          '  sfx:',
          '    - at: { seconds: 1.5 }',
          '      sound: click-soft',
          '      gain_db: -6',
          '    - at: { marker: hit }',
          '      sound: click-soft',
          '      gain_db: -6',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
        'utf8',
      );
      const { envelope } = await checkJson([dir], dir);
      expect(envelope.findings.map((item) => item.code)).not.toContain('CR-E7705');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('rejects a stale or wrong-variant review approval and accepts a matching one', async () => {
    const staleDir = makeWorkspace();
    const wrongVariantDir = makeWorkspace();
    const validDir = makeWorkspace();
    try {
      for (const dir of [staleDir, wrongVariantDir, validDir]) {
        writeRenderedFinal(dir, 'black');
      }
      writeReviewApproval(staleDir, { approvalSha: '0'.repeat(64) });
      const staleResult = await checkJson([staleDir], staleDir);
      expect(staleResult.envelope.findings.map((item) => item.code)).toContain('CR-E7709');

      writeReviewApproval(wrongVariantDir, {
        draftVariantId: 'cut-b',
        approvalVariantId: 'cut-a',
      });
      const wrongResult = await checkJson([wrongVariantDir], wrongVariantDir);
      expect(wrongResult.envelope.findings.map((item) => item.code)).toContain('CR-E7709');

      writeReviewApproval(validDir, {});
      const validResult = await checkJson([validDir], validDir);
      expect(validResult.envelope.findings.map((item) => item.code)).not.toContain('CR-E7709');
    } finally {
      removeTempDir(staleDir);
      removeTempDir(wrongVariantDir);
      removeTempDir(validDir);
    }
  }, 120_000);

  it('reports CR-E7702 to CR-E7706 for a reel segment with no shots or cues (P7.13)', async () => {
    const dir = makeWorkspace();
    try {
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      const codes = envelope.findings.map((item) => item.code);
      for (const code of ['CR-E7702', 'CR-E7703', 'CR-E7704', 'CR-E7705', 'CR-E7706']) {
        expect(codes, code).toContain(code);
      }
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('requires vars on the graphic block cue and never lets a caption cue hide CR-E7703 (P7.13)', async () => {
    const noVarsDir = makeWorkspace({ blocks: ['demo/*'] });
    const captionOnlyDir = makeWorkspace({ blocks: ['captions/*'] });
    try {
      writeFramingBlock(noVarsDir, FRAMING_PROBE);
      writeFileSync(
        join(noVarsDir, 'edit.yaml'),
        completeEditYaml([
          '  - block: demo/framing',
          '    at: { segment: L01 }',
          '    layer: front',
          '  - block: demo/framing',
          '    at: { frame: 30 }',
          '    layer: front',
          '    vars: { value: "second" }',
        ]),
        'utf8',
      );
      const noVarsResult = await checkJson([noVarsDir], noVarsDir);
      expect(noVarsResult.exitCode).toBe(1);
      expect(noVarsResult.envelope.findings.map((item) => item.code)).toContain('CR-E7707');

      writeCaptionFixtureBlock(captionOnlyDir);
      writeFileSync(
        join(captionOnlyDir, 'edit.yaml'),
        completeEditYaml([
          '  - block: captions/fixture',
          '    at: { segment: L01 }',
          '    layer: front',
        ]),
        'utf8',
      );
      const captionOnlyResult = await checkJson([captionOnlyDir], captionOnlyDir);
      expect(captionOnlyResult.exitCode).toBe(1);
      expect(captionOnlyResult.envelope.findings.map((item) => item.code)).toContain('CR-E7703');
    } finally {
      removeTempDir(noVarsDir);
      removeTempDir(captionOnlyDir);
    }
  }, 120_000);

  it('does not report CR-E7717 for a production lower-third card below the head track (P7.13)', async () => {
    const dir = makeWorkspace({
      blocks: ['starter/lt-dark-card'],
      cueLines: [
        '  - block: starter/lt-dark-card',
        '    at: { segment: L01 }',
        '    layer: front',
        '    vars: { name: "مریم احمدی", role: "پژوهشگر" }',
      ],
    });
    try {
      writeCameraDocument(
        dir,
        steadyCameraRows({
          seg: 'L01',
          shot: 0,
          startFrame: 0,
          frames: 120,
          layout: 'F',
          zoom: 1,
          x0: 0,
          y0: 0,
          scale: 0.5,
        }),
      );
      const { envelope } = await checkJson([dir], dir);
      expect(envelope.findings.map((item) => item.code)).not.toContain('CR-E7717');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('passes still parity when back and front cues start at different frames (P7.13)', async () => {
    const dir = makeWorkspace({
      blocks: ['demo/*'],
      cueLines: [
        '  - block: demo/backbox',
        '    at: { frame: 0 }',
        '    layer: back',
        '  - block: demo/frontbox',
        '    at: { frame: 15 }',
        '    layer: front',
      ],
    });
    try {
      writeTransparentBoxBlock(dir, 'backbox', '#808080', 100, 100);
      writeTransparentBoxBlock(dir, 'frontbox', '#ffffff', 400, 400);
      mkdirSync(join(dir, 'footage'), { recursive: true });
      mkdirSync(join(dir, 'renders'), { recursive: true });
      const basePath = join(dir, 'footage', 'base.mp4');
      const mattePath = join(dir, 'footage', 'matte.mp4');
      const finalPath = join(dir, 'renders', 'final.mp4');
      const encode = (args: readonly string[]): void => {
        execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args], {
          stdio: 'pipe',
          timeout: 60_000,
        });
      };
      encode([
        '-f',
        'lavfi',
        '-i',
        'color=c=0x202020:s=1080x1920:r=30:d=1',
        '-c:v',
        'libx264',
        '-crf',
        '12',
        '-pix_fmt',
        'yuv420p',
        basePath,
      ]);
      encode([
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=1080x1920:r=30:d=1',
        '-c:v',
        'libx264',
        '-crf',
        '12',
        '-pix_fmt',
        'yuv420p',
        mattePath,
      ]);
      encode([
        '-i',
        basePath,
        '-vf',
        "drawbox=x=100:y=100:w=200:h=200:color=0x808080:t=fill,drawbox=x=400:y=400:w=200:h=200:color=white:t=fill:enable='gte(n,15)'",
        '-c:v',
        'libx264',
        '-crf',
        '12',
        '-pix_fmt',
        'yuv420p',
        finalPath,
      ]);
      writeRunState(dir, {
        base: { status: 'done', outputPaths: { base: basePath } },
        matte: { status: 'done', outputPaths: { matte: mattePath } },
      });
      const { envelope } = await checkJson([dir], dir);
      expect(envelope.findings.map((item) => item.code)).not.toContain('CR-E7728');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('hard-stops still capture with CR-E7729 and reports only uncaptured planned frames (P7.13)', async () => {
    const crashBody = [
      '<div id="probe" data-framing-role="label" style="position:absolute;left:120px;top:320px;width:300px;height:80px;font-size:40px;">ok</div>',
      '<script>',
      '(function () {',
      '  function wrap(original) {',
      '    return function (frame) {',
      '      if (frame >= 7) { throw new Error("capture failed"); }',
      '      if (typeof original === "function") { return original(frame); }',
      '    };',
      '  }',
      '  if (typeof window.__CUTWRIGHT_APPLY_FRAMING__ === "function") {',
      '    window.__CUTWRIGHT_APPLY_FRAMING__ = wrap(window.__CUTWRIGHT_APPLY_FRAMING__);',
      '  } else {',
      '    var timer = setInterval(function () {',
      '      if (typeof window.__CUTWRIGHT_APPLY_FRAMING__ === "function") {',
      '        window.__CUTWRIGHT_APPLY_FRAMING__ = wrap(window.__CUTWRIGHT_APPLY_FRAMING__);',
      '        clearInterval(timer);',
      '      }',
      '    }, 1);',
      '  }',
      '})();',
      '</script>',
    ].join('');
    const dir = makeFramingWorkspace(crashBody);
    try {
      const { exitCode, envelope } = await checkJson([dir, '--snapshots'], dir);
      expect(exitCode).toBe(1);
      const crashFindings = envelope.findings.filter((item) => item.code === 'CR-E7729');
      expect(crashFindings.length).toBeGreaterThan(0);
      const missingFrames = crashFindings
        .map((item) => item.data?.frame)
        .filter((frame): frame is number => typeof frame === 'number');
      expect(missingFrames).toEqual([14]);
      expect(existsSync(join(dir, 'renders', 'check', 'front-f0.png'))).toBe(true);
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('reports CR-E7722 for a frozen band under a moving camera shot (P7.13)', async () => {
    const dir = makeWorkspace({
      blocks: ['demo/*'],
      cueLines: [
        '  - block: demo/framing',
        '    at: { segment: L01 }',
        '    layer: front',
        '    vars: { value: "ok" }',
      ],
    });
    try {
      writeFramingBlock(
        dir,
        '<div id="static-band" data-framing-role="band" style="position:absolute;left:100px;top:300px;width:880px;height:700px;font-size:40px;">band</div>',
        undefined,
        4,
      );
      writeCameraDocument(
        dir,
        steadyCameraRows({
          seg: 'L01',
          shot: 0,
          startFrame: 0,
          frames: 120,
          layout: 'F',
          zoom: 1,
          x0: 0,
          y0: 0,
          scale: 0.5,
        }).map((row, index) => ({ ...row, x0: index * 0.5 })),
      );
      const { envelope } = await checkJson([dir], dir);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E7722');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('does not report CR-E7722 for a locked camera shot whose graphic animates (P7.13)', async () => {
    const dir = makeWorkspace({
      blocks: ['starter/lt-dark-card'],
      cueLines: [
        '  - block: starter/lt-dark-card',
        '    at: { segment: L01 }',
        '    layer: front',
        '    vars: { name: "مریم احمدی", role: "پژوهشگر" }',
      ],
    });
    try {
      writeCameraDocument(
        dir,
        steadyCameraRows({
          seg: 'L01',
          shot: 0,
          startFrame: 0,
          frames: 120,
          layout: 'F',
          zoom: 1,
          x0: 0,
          y0: 0,
          scale: 0.5,
        }),
      );
      const { envelope } = await checkJson([dir], dir);
      expect(envelope.findings.map((item) => item.code)).not.toContain('CR-E7722');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('does not report CR-E7719 for a paper-sheet layout with a caption cue (P7.13)', async () => {
    const dir = makeWorkspace({
      blocks: ['series/*', 'captions/*'],
      cueLines: [
        '  - block: series/paper-sheet',
        '    at: { segment: L01 }',
        '    layer: full',
        '    vars: { value: "12" }',
        '  - block: captions/fixture',
        '    at: { segment: L01 }',
        '    layer: front',
      ],
    });
    try {
      writeCaptionFixtureBlock(dir);
      writeCameraDocument(
        dir,
        steadyCameraRows({
          seg: 'L01',
          shot: 0,
          startFrame: 0,
          frames: 120,
          layout: 'P',
          zoom: 1,
          x0: 0,
          y0: 0,
          scale: 0.5,
        }),
      );
      const { envelope } = await checkJson([dir], dir);
      expect(envelope.findings.map((item) => item.code)).not.toContain('CR-E7719');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('reports CR-E7719 for a reel mixing F and S layouts (P7.13)', async () => {
    const dir = makeWorkspace({ blocks: ['demo/*'] });
    try {
      writeFramingBlock(dir, FRAMING_PROBE);
      writeFileSync(
        join(dir, 'edit.yaml'),
        completeEditYaml(
          [
            '  - block: demo/framing',
            '    at: { segment: L01 }',
            '    layer: front',
            '    vars: { value: "ok" }',
          ],
          {
            segments: [
              '  - id: L01',
              '    source: A',
              '    in: 0.0',
              '    out: 4.2',
              '    shots:',
              '      - { at: 0.0, layout: F, zoom: 1.0 }',
              '  - id: L02',
              '    source: A',
              '    in: 5.0',
              '    out: 9.5',
              '    shots:',
              '      - { at: 5.0, layout: S, zoom: 1.0 }',
            ],
          },
        ),
        'utf8',
      );
      const { envelope } = await checkJson([dir], dir);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E7719');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('flags an invented graphic-variable number and a number spoken on another line (P7.13)', async () => {
    const graphicDir = makeWorkspace({
      blocks: ['demo/*'],
      cueLines: [
        '  - block: demo/framing',
        '    at: { segment: L01 }',
        '    layer: front',
        '    vars: { value: "42" }',
      ],
    });
    const crossLineDir = makeWorkspace();
    try {
      writeFramingBlock(graphicDir, FRAMING_PROBE);
      writePersistedWords(graphicDir, [{ text: 'عدد', start: 0.0, end: 0.5 }]);
      const graphicResult = await checkJson([graphicDir], graphicDir);
      const graphicFinding = graphicResult.envelope.findings.find(
        (item) => item.code === 'CR-E7724',
      );
      expect(graphicFinding).toBeDefined();
      expect(graphicFinding?.data?.source).toBe('graphic');
      expect(graphicFinding?.data?.spokenMissingNumber).toBe('42');

      writePersistedArtifacts(crossLineDir, {
        words: [
          { text: 'عدد', start: 0.0, end: 0.5 },
          { text: '42', start: 6.0, end: 6.4 },
        ],
        groups: [
          {
            segmentId: 'L01',
            text: 'عدد 42',
            highlights: [{ text: '42' }],
            range: { startFrame: 0, endFrame: 30 },
          },
        ],
      });
      const crossLineResult = await checkJson([crossLineDir], crossLineDir);
      expect(crossLineResult.envelope.findings.map((item) => item.code)).toContain('CR-E7724');
    } finally {
      removeTempDir(graphicDir);
      removeTempDir(crossLineDir);
    }
  }, 120_000);

  it('reports an unreadable edit subfolder instead of skipping the renderer scan', async () => {
    const dir = makeWorkspace();
    const lockedDir = join(dir, 'locked');
    try {
      mkdirSync(lockedDir);
      writeFileSync(join(lockedDir, 'render.mjs'), '// hidden renderer\n', 'utf8');
      chmodSync(lockedDir, 0o000);
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode).toBe(1);
      const readFinding = envelope.findings.find((item) => item.code === 'CR-E8004');
      expect(readFinding).toBeDefined();
      expect(String(readFinding?.location?.file)).toContain('locked');
    } finally {
      chmodSync(lockedDir, 0o755);
      removeTempDir(dir);
    }
  }, 120_000);
});
