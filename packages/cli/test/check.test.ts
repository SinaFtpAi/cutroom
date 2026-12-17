import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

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
 * Runs `cutroom check` once and returns the exit code and parsed envelope.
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
function writeRenderedFinal(editDir: string, colour: string): void {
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
      `color=c=${colour}:s=320x240:r=30:d=2`,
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
    '  id: sina',
    'language:',
    '  ui: fa',
    '  digits: persian',
    '  latin_terms: latin',
    ...(blocks === undefined
      ? []
      : blocks.length === 0
        ? ['graphics:', '  blocks: []']
        : ['graphics:', '  blocks:', ...blocks.map((block) => `    - ${block}`)]),
    '',
  ].join('\n');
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
    'preset: sina/reel',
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
  const dir = makeTempDir('cutroom-check-');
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
 * Writes one persisted run state naming the current run's output paths,
 * the same file the runner saves under `.cutroom/runs/run-current/`.
 *
 * @param editDir - Fixture edit folder.
 * @param nodes - Node records keyed by node id.
 */
function writeRunState(
  editDir: string,
  nodes: Record<string, { status: string; outputPaths: Record<string, string> }>,
): void {
  const runDir = join(editDir, '.cutroom', 'runs', 'run-current');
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
  const path = join(editDir, 'align-words.json');
  writeFileSync(path, `${JSON.stringify({ words }, null, 2)}\n`, 'utf8');
  writeRunState(editDir, { align: { status: 'done', outputPaths: { words: path } } });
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
  const path = join(editDir, 'captions.json');
  writeFileSync(path, `${JSON.stringify({ engine: 'hyperframes', groups }, null, 2)}\n`, 'utf8');
  writeRunState(editDir, {
    captions: { status: 'done', outputPaths: { captionsAss: path } },
  });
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

describe('cutroom check', () => {
  it('passes examples/reel-min without a rendered final and under the 20 s budget', async () => {
    const startedAt = Date.now();
    const { exitCode, envelope } = await checkJson(['examples/reel-min'], repoRoot);
    const elapsed = Date.now() - startedAt;
    expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
    expect(envelope.command).toBe('check');
    expect(envelope.findings).toEqual([]);
    expect(envelope.result).toMatchObject({ framesAudited: 0, mediaAudited: false });
    expect(envelope.durationMs).toBeLessThan(20_000);
    expect(elapsed).toBeLessThan(20_000);
  });

  it('times a real browser session with cues under the 20 s budget', async () => {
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
      const startedAt = Date.now();
      const { exitCode, envelope } = await checkJson([dir], dir);
      const elapsed = Date.now() - startedAt;
      expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
      expect(envelope.result).toMatchObject({ framesAudited: 2, mediaAudited: false });
      expect(envelope.durationMs).toBeLessThan(20_000);
      expect(elapsed).toBeLessThan(20_000);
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
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
      expect(envelope.findings).toEqual([]);
      expect(envelope.result).toMatchObject({ framesAudited: 2, mediaAudited: false });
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
    const dir = makeWorkspace({
      blocks: ['starter/stat-counter'],
      cueLines: [
        '  - block: starter/stat-counter',
        '    at: { segment: L01, word: hello }',
        '    layer: front',
        '    vars: { value: "1234" }',
      ],
    });
    try {
      const { exitCode, envelope } = await checkJson([dir], dir);
      expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
      expect(envelope.findings).toEqual([]);
      expect(envelope.result).toMatchObject({ framesAudited: 0, mediaAudited: false });
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('resolves a word-anchored cue from the persisted align words when present', async () => {
    const dir = makeWorkspace({
      blocks: ['starter/stat-counter'],
      cueLines: [
        '  - block: starter/stat-counter',
        '    at: { segment: L01, word: hello }',
        '    layer: front',
        '    vars: { value: "1234" }',
      ],
    });
    try {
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
          'preset: sina/reel',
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
