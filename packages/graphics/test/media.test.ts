import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import type { BlockManifest } from '@cutwright/schema';
import { describe, expect, it } from 'vitest';

import {
  copyMediaAssets,
  extractCompositionAudio,
  findRemoteFontReferences,
  isMediaStoreHash,
  localizeHtmlFonts,
  localizeStageFonts,
  placeBlockSounds,
  resolveMediaVariables,
  validateBlockSounds,
} from '../src/media.js';
import type { FontLocalizeOutcome, FontLocalizeRunner, MediaStoreIndex } from '../src/media.js';

import { withTempDir } from './support.js';

/**
 * Block media, sounds, and font localization (task P5.13): a variable
 * of type `media` takes a media-store hash and becomes a
 * root-relative asset path for HyperFrames; the block's `<audio>`
 * elements are listed in the manifest `sounds` and placed in the mix
 * at the cue frame; fonts are localised before a render so no render
 * fetches from the network.
 */

/** SHA-256 of the fake b-roll bytes used across these tests. */
const BROLL_BYTES = 'fake-broll-bytes';
/** Media-store hash of {@link BROLL_BYTES}. */
const BROLL_HASH = createHash('sha256').update(BROLL_BYTES, 'utf8').digest('hex');
/** Store index holding the one fake b-roll object. */
const STORE_INDEX: MediaStoreIndex = { [BROLL_HASH]: { path: 'broll/clip.mp4' } };

/** Manifest of a b-roll block with one whoosh sound. */
const BROLL_MANIFEST: BlockManifest = {
  version: 1,
  name: 'series/broll-card',
  description: 'Shows a b-roll clip with a whoosh.',
  layer: ['full'],
  duration: { min_s: 0.6, default: 2 },
  variables: [
    { id: 'brollClip', type: 'media' },
    { id: 'caption', type: 'string', default: 'clip' },
  ],
  sounds: [{ id: 'whoosh', gain_db: -12 }],
  composition: 'index.html',
};

/** Composition whose `<audio id="whoosh">` matches the manifest sound. */
const WHOOSH_COMPOSITION = [
  '<!doctype html>',
  '<html><body>',
  '<div data-composition-id="broll-card"></div>',
  '<audio id="whoosh" src="whoosh.wav"></audio>',
  '</body></html>',
  '',
].join('\n');

/**
 * Writes the fake media store below one folder: the b-roll bytes at
 * their store path.
 *
 * @param mediaRoot - Folder holding store objects by path.
 */
function writeMediaStore(mediaRoot: string): void {
  mkdirSync(join(mediaRoot, 'broll'), { recursive: true });
  writeFileSync(join(mediaRoot, 'broll/clip.mp4'), BROLL_BYTES, 'utf8');
}

/**
 * Runs a function expecting a CutwrightError and returns its finding
 * code, failing the test when nothing (or something else) throws.
 *
 * @param run - Function expected to throw.
 * @returns The finding code of the thrown error.
 */
function thrownFindingCode(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error.finding.code;
    }
    throw error;
  }
  throw new Error('expected the call to throw a CutwrightError');
}

describe('media variables (P5.13)', () => {
  it('recognises a lowercase SHA-256 store hash and rejects other shapes', () => {
    expect(isMediaStoreHash(BROLL_HASH)).toBe(true);
    expect(isMediaStoreHash('not-a-hash')).toBe(false);
    expect(isMediaStoreHash(BROLL_HASH.toUpperCase())).toBe(false);
    expect(isMediaStoreHash(42)).toBe(false);
    expect(isMediaStoreHash(undefined)).toBe(false);
  });

  it('resolves a media-store hash to a root-relative asset path', () => {
    const resolved = resolveMediaVariables(
      BROLL_MANIFEST,
      { brollClip: BROLL_HASH, caption: 'beach' },
      STORE_INDEX,
      0,
    );
    expect(resolved.findings).toEqual([]);
    expect(resolved.values).toEqual({
      brollClip: `media/${BROLL_HASH}/clip.mp4`,
      caption: 'beach',
    });
    expect(resolved.assets).toEqual([
      {
        variableId: 'brollClip',
        hash: BROLL_HASH,
        storePath: 'broll/clip.mp4',
        assetPath: `media/${BROLL_HASH}/clip.mp4`,
      },
    ]);
  });

  it('reports a non-hash media value as a cue-variable finding', () => {
    const resolved = resolveMediaVariables(
      BROLL_MANIFEST,
      { brollClip: 'footage/clip.mp4' },
      STORE_INDEX,
      2,
    );
    expect(resolved.findings.map((finding) => finding.code)).toEqual(['CR-E6101']);
    expect(resolved.findings[0]?.location?.keyPath).toBe('cues[2].vars.brollClip');
    expect(resolved.assets).toEqual([]);
  });

  it('reports a hash the store does not hold as a path finding', () => {
    const unknownHash = 'b'.repeat(64);
    const resolved = resolveMediaVariables(BROLL_MANIFEST, { brollClip: unknownHash }, STORE_INDEX);
    expect(resolved.findings.map((finding) => finding.code)).toEqual(['CR-E8002']);
    expect(resolved.findings[0]?.message).toContain(unknownHash);
  });

  it('reports a missing store index instead of guessing a path', () => {
    const resolved = resolveMediaVariables(BROLL_MANIFEST, { brollClip: BROLL_HASH }, undefined);
    expect(resolved.findings.map((finding) => finding.code)).toEqual(['CR-E8002']);
    expect(resolved.findings[0]?.hint).toContain('media store');
  });

  it('leaves a media variable the cue never sets untouched', () => {
    const resolved = resolveMediaVariables(BROLL_MANIFEST, { caption: 'x' }, STORE_INDEX);
    expect(resolved.findings).toEqual([]);
    expect(resolved.values).toEqual({ caption: 'x' });
    expect(resolved.assets).toEqual([]);
  });

  it('copies store objects into the stage folder under their asset path', async () => {
    await withTempDir((directory) => {
      const mediaRoot = join(directory, 'store');
      writeMediaStore(mediaRoot);
      const resolved = resolveMediaVariables(
        BROLL_MANIFEST,
        { brollClip: BROLL_HASH },
        STORE_INDEX,
      );
      const stageDir = join(directory, 'stage');
      copyMediaAssets({ stageDir, mediaRoot, assets: resolved.assets });
      const stagedFile = join(stageDir, 'media', BROLL_HASH, 'clip.mp4');
      expect(readFileSync(stagedFile, 'utf8')).toBe(BROLL_BYTES);
    });
  });

  it('refuses a store object whose bytes no longer match its hash', async () => {
    await withTempDir((directory) => {
      const mediaRoot = join(directory, 'store');
      mkdirSync(join(mediaRoot, 'broll'), { recursive: true });
      writeFileSync(join(mediaRoot, 'broll/clip.mp4'), 'tampered bytes', 'utf8');
      const resolved = resolveMediaVariables(
        BROLL_MANIFEST,
        { brollClip: BROLL_HASH },
        STORE_INDEX,
      );
      expect(() => {
        copyMediaAssets({ stageDir: join(directory, 'stage'), mediaRoot, assets: resolved.assets });
      }).toThrow();
      expect(
        thrownFindingCode(() => {
          copyMediaAssets({
            stageDir: join(directory, 'stage'),
            mediaRoot,
            assets: resolved.assets,
          });
        }),
      ).toBe('CR-E1104');
      expect(existsSync(join(directory, 'stage', 'media', BROLL_HASH, 'clip.mp4'))).toBe(false);
    });
  });

  it('refuses a missing store file with a path finding', async () => {
    await withTempDir((directory) => {
      const resolved = resolveMediaVariables(
        BROLL_MANIFEST,
        { brollClip: BROLL_HASH },
        STORE_INDEX,
      );
      expect(
        thrownFindingCode(() => {
          copyMediaAssets({
            stageDir: join(directory, 'stage'),
            mediaRoot: join(directory, 'no-store'),
            assets: resolved.assets,
          });
        }),
      ).toBe('CR-E8002');
    });
  });

  it('refuses store paths that name no usable file', () => {
    const unusablePaths = [
      '/absolute/clip.mp4',
      '../clip.mp4',
      'broll/my clip.mp4',
      'C:/clip.mp4',
      'broll/',
    ];
    for (const storePath of unusablePaths) {
      const badIndex: MediaStoreIndex = { [BROLL_HASH]: { path: storePath } };
      const resolved = resolveMediaVariables(BROLL_MANIFEST, { brollClip: BROLL_HASH }, badIndex);
      expect(
        resolved.findings.map((finding) => finding.code),
        storePath,
      ).toEqual(['CR-E1104']);
      expect(resolved.assets, storePath).toEqual([]);
    }
  });

  it('reports a store object that cannot be read as an IO finding', async () => {
    await withTempDir((directory) => {
      const mediaRoot = join(directory, 'store');
      // A directory where the clip file should be: it exists, but its
      // bytes cannot be read to prove the store hash.
      mkdirSync(join(mediaRoot, 'broll/clip.mp4'), { recursive: true });
      const resolved = resolveMediaVariables(
        BROLL_MANIFEST,
        { brollClip: BROLL_HASH },
        STORE_INDEX,
      );
      expect(
        thrownFindingCode(() => {
          copyMediaAssets({
            stageDir: join(directory, 'stage'),
            mediaRoot,
            assets: resolved.assets,
          });
        }),
      ).toBe('CR-E8004');
    });
  });
});

describe('block sounds (P5.13)', () => {
  it('extracts audio elements with id, src, and line', () => {
    const audio = extractCompositionAudio(WHOOSH_COMPOSITION);
    expect(audio).toEqual([{ id: 'whoosh', src: 'whoosh.wav', line: 4 }]);
  });

  it('extracts audio elements written with single quotes, bare values, and capitals', () => {
    const composition = [
      "<audio id='click' src=click.wav></audio>",
      '<AUDIO ID="Shout" SRC="s.wav"></AUDIO>',
    ].join('\n');
    expect(extractCompositionAudio(composition)).toEqual([
      { line: 1, id: 'click', src: 'click.wav' },
      { line: 2, id: 'Shout', src: 's.wav' },
    ]);
  });

  it('reports a duplicate audio element id in one composition', () => {
    const findings = validateBlockSounds(
      BROLL_MANIFEST,
      '<audio id="whoosh" src="a.wav"></audio><audio id="whoosh" src="b.wav"></audio>',
    );
    expect(findings.map((finding) => finding.message)).toEqual([
      expect.stringContaining("Duplicate audio id 'whoosh'"),
    ]);
  });

  it('accepts a composition whose audio matches the manifest sounds', () => {
    expect(validateBlockSounds(BROLL_MANIFEST, WHOOSH_COMPOSITION)).toEqual([]);
  });

  it('reports an audio element the manifest does not list', () => {
    const findings = validateBlockSounds({ ...BROLL_MANIFEST, sounds: [] }, WHOOSH_COMPOSITION, {
      compositionFile: 'index.html',
    });
    expect(findings.map((finding) => finding.code)).toEqual(['CR-E1104']);
    expect(findings[0]?.message).toContain('whoosh');
    expect(findings[0]?.location?.line).toBe(4);
  });

  it('reports a manifest sound with no audio element', () => {
    const findings = validateBlockSounds(BROLL_MANIFEST, '<audio id="click" src="c.wav"></audio>');
    expect(findings.map((finding) => finding.message)).toEqual(
      expect.arrayContaining([expect.stringContaining('whoosh'), expect.stringContaining('click')]),
    );
  });

  it('reports an audio element without an id and duplicate sounds', () => {
    const findings = validateBlockSounds(
      { ...BROLL_MANIFEST, sounds: [{ id: 'whoosh' }, { id: 'whoosh' }] },
      '<audio src="whoosh.wav"></audio><audio id="whoosh" src="whoosh.wav"></audio>',
    );
    expect(findings.map((finding) => finding.message)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('no id'),
        expect.stringContaining('Duplicate'),
      ]),
    );
  });

  it('refuses a remote audio source so rendering stays offline', () => {
    const findings = validateBlockSounds(
      BROLL_MANIFEST,
      '<audio id="whoosh" src="https://example.test/whoosh.wav"></audio>',
    );
    expect(findings.map((finding) => finding.message)).toEqual(
      expect.arrayContaining([expect.stringContaining('remote')]),
    );
  });

  it('places the whoosh at the cue frame within 1 ms with its gain', () => {
    const result = placeBlockSounds(
      [{ block: 'series/broll-card', startFrame: 210, cueIndex: 0 }],
      new Map([[BROLL_MANIFEST.name, BROLL_MANIFEST]]),
      new Map([['series/broll-card', extractCompositionAudio(WHOOSH_COMPOSITION)]]),
      { num: 30, den: 1 },
    );
    expect(result.findings).toEqual([]);
    expect(result.placements).toHaveLength(1);
    const placement = result.placements[0];
    expect(placement?.soundId).toBe('whoosh');
    expect(placement?.startFrame).toBe(210);
    expect(placement?.gainDb).toBe(-12);
    expect(placement?.src).toBe('blocks/series/broll-card/whoosh.wav');
    // Frame 210 at 30 fps is exactly 7 s; the error must stay under 1 ms.
    expect(Math.abs((placement?.startSeconds ?? -1) - 7)).toBeLessThan(0.001);
  });

  it('places sounds at exact seconds for a rational rate', () => {
    const result = placeBlockSounds(
      [{ block: 'series/broll-card', startFrame: 1001, cueIndex: 3 }],
      new Map([[BROLL_MANIFEST.name, BROLL_MANIFEST]]),
      new Map([['series/broll-card', extractCompositionAudio(WHOOSH_COMPOSITION)]]),
      { num: 30000, den: 1001 },
    );
    const placement = result.placements[0];
    // 1001 frames at 30000/1001 fps is 1001 * 1001 / 30000 seconds.
    expect(Math.abs((placement?.startSeconds ?? -1) - (1001 * 1001) / 30000)).toBeLessThan(0.001);
    expect(placement?.cueIndex).toBe(3);
  });

  it('reports a manifest sound with no element instead of dropping it silently', () => {
    const result = placeBlockSounds(
      [{ block: 'series/broll-card', startFrame: 210, cueIndex: 0 }],
      new Map([[BROLL_MANIFEST.name, BROLL_MANIFEST]]),
      new Map([['series/broll-card', []]]),
      { num: 30, den: 1 },
    );
    expect(result.placements).toEqual([]);
    expect(result.findings.map((finding) => finding.code)).toEqual(['CR-E1104']);
    expect(result.findings[0]?.message).toContain('whoosh');
  });

  it('defaults the gain to 0 dB when the manifest sets none', () => {
    const silentManifest: BlockManifest = {
      ...BROLL_MANIFEST,
      sounds: [{ id: 'whoosh' }],
    };
    const result = placeBlockSounds(
      [{ block: 'series/broll-card', startFrame: 30, cueIndex: 0 }],
      new Map([[BROLL_MANIFEST.name, silentManifest]]),
      new Map([['series/broll-card', extractCompositionAudio(WHOOSH_COMPOSITION)]]),
      { num: 30, den: 1 },
    );
    expect(result.placements[0]?.gainDb).toBe(0);
  });

  it('reports a cue naming an unknown block instead of placing its sounds', () => {
    const result = placeBlockSounds(
      [{ block: 'series/no-such-block', startFrame: 30, cueIndex: 4 }],
      new Map([[BROLL_MANIFEST.name, BROLL_MANIFEST]]),
      new Map(),
      { num: 30, den: 1 },
    );
    expect(result.placements).toEqual([]);
    expect(result.findings.map((finding) => finding.code)).toEqual(['CR-E6110']);
    expect(result.findings[0]?.location?.keyPath).toBe('cues[4].block');
  });

  it('reports an audio element with no src instead of dropping the sound', () => {
    const result = placeBlockSounds(
      [{ block: 'series/broll-card', startFrame: 30, cueIndex: 0 }],
      new Map([[BROLL_MANIFEST.name, BROLL_MANIFEST]]),
      new Map([['series/broll-card', [{ line: 1, id: 'whoosh' }]]]),
      { num: 30, den: 1 },
    );
    expect(result.placements).toEqual([]);
    expect(result.findings.map((finding) => finding.message)).toEqual([
      expect.stringContaining('has no src'),
    ]);
  });

  it('reports remote and escaping audio sources instead of placing them', () => {
    for (const src of ['https://example.test/whoosh.wav', '../../escape.wav']) {
      const result = placeBlockSounds(
        [{ block: 'series/broll-card', startFrame: 30, cueIndex: 0 }],
        new Map([[BROLL_MANIFEST.name, BROLL_MANIFEST]]),
        new Map([['series/broll-card', [{ line: 1, id: 'whoosh', src }]]]),
        { num: 30, den: 1 },
      );
      expect(result.placements, src).toEqual([]);
      expect(
        result.findings.map((finding) => finding.message),
        src,
      ).toEqual([expect.stringContaining('remote or escapes')]);
    }
  });

  it('resolves a sound one folder up from a nested composition inside the block', () => {
    const nestedManifest: BlockManifest = {
      ...BROLL_MANIFEST,
      composition: 'compositions/scene/index.html',
    };
    const result = placeBlockSounds(
      [{ block: 'series/broll-card', startFrame: 30, cueIndex: 0 }],
      new Map([[nestedManifest.name, nestedManifest]]),
      new Map([['series/broll-card', [{ line: 1, id: 'whoosh', src: '../whoosh.wav' }]]]),
      { num: 30, den: 1 },
    );
    expect(result.findings).toEqual([]);
    expect(result.placements[0]?.src).toBe('blocks/series/broll-card/compositions/whoosh.wav');
  });
});

describe('font localization (P5.13)', () => {
  /** Page loading a Google font over the network. */
  const REMOTE_PAGE = [
    '<!doctype html>',
    '<html><head>',
    '<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400&display=swap" rel="stylesheet">',
    '</head><body></body></html>',
    '',
  ].join('\n');
  /** The same page with the remote font replaced by a local face. */
  const LOCAL_PAGE = REMOTE_PAGE.replace(
    'https://fonts.googleapis.com/css2?family=Inter:wght@400&display=swap',
    'fonts/Inter-Regular.ttf',
  );

  it('finds remote font references with their line', () => {
    expect(findRemoteFontReferences(REMOTE_PAGE)).toEqual([
      {
        url: 'https://fonts.googleapis.com/css2?family=Inter:wght@400&display=swap',
        line: 3,
      },
    ]);
    expect(findRemoteFontReferences(LOCAL_PAGE)).toEqual([]);
  });

  it('finds remote fonts in imports, url values, and protocol-relative links, but not plain pages', () => {
    const page = [
      '<style>@import "https://fonts.example.test/a.css";</style>',
      '<link href="//cdn.example.test/font.woff2" rel="stylesheet">',
      '<style>.face { background: url(https://cdn.example.test/font.woff2); }</style>',
      '<a href="https://example.test/page">plain page</a>',
    ].join('\n');
    expect(findRemoteFontReferences(page)).toEqual([
      { url: 'https://fonts.example.test/a.css', line: 1 },
      { url: '//cdn.example.test/font.woff2', line: 2 },
      { url: 'https://cdn.example.test/font.woff2', line: 3 },
    ]);
  });

  it('ignores commented-out references, finds unquoted attributes, and does not flag remote images (fix round finding 9)', () => {
    const page = [
      '<!-- <link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet"> -->',
      '<style>/* url(https://cdn.example.test/font.woff2) */</style>',
      '<link href=https://cdn.example.test/font.woff2 rel=stylesheet>',
      '<style>.hero { background: url(https://cdn.example.test/hero.png); }</style>',
      '<style>.face { background: url(https://cdn.example.test/face.woff2); }</style>',
    ].join('\n');
    expect(findRemoteFontReferences(page)).toEqual([
      { url: 'https://cdn.example.test/font.woff2', line: 3 },
      { url: 'https://cdn.example.test/face.woff2', line: 5 },
    ]);
  });

  it('localises fonts through the runner and verifies no remote reference remains', async () => {
    /** Runner stubbing `hyperframes-localize-fonts` output. */
    const runner: FontLocalizeRunner = (html: string): Promise<FontLocalizeOutcome> =>
      Promise.resolve({
        status: 'ran',
        html: LOCAL_PAGE.replace(
          'fonts/Inter-Regular.ttf',
          html.includes('Inter') ? 'fonts/Inter-Regular.ttf' : '',
        ),
      });
    const localized = await localizeHtmlFonts(REMOTE_PAGE, runner);
    expect(findRemoteFontReferences(localized)).toEqual([]);
  });

  it('leaves a page with only local fonts untouched and never calls the runner', async () => {
    let calls = 0;
    /** Counting runner proving the clean page short-circuits. */
    const runner: FontLocalizeRunner = (): Promise<FontLocalizeOutcome> => {
      calls += 1;
      return Promise.resolve({ status: 'ran', html: LOCAL_PAGE });
    };
    expect(await localizeHtmlFonts(LOCAL_PAGE, runner)).toBe(LOCAL_PAGE);
    expect(calls).toBe(0);
  });

  it('refuses output that still fetches fonts from the network', async () => {
    /** Runner stubbing a localizer that left the remote link in place. */
    const runner: FontLocalizeRunner = (html: string): Promise<FontLocalizeOutcome> =>
      Promise.resolve({ status: 'ran', html });
    await expect(localizeHtmlFonts(REMOTE_PAGE, runner)).rejects.toMatchObject({
      finding: { code: 'CR-E1104' },
    });
  });

  it('maps a failed localizer run to a process finding', async () => {
    /** Runner stubbing a failed `hyperframes-localize-fonts` run. */
    const runner: FontLocalizeRunner = (): Promise<FontLocalizeOutcome> =>
      Promise.resolve({ status: 'failed', detail: 'exit 1' });
    await expect(localizeHtmlFonts(REMOTE_PAGE, runner)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  });

  it('localises fonts across a staged layer project', async () => {
    await withTempDir(async (directory) => {
      const stageDir = join(directory, 'stage');
      mkdirSync(join(stageDir, 'blocks/series/broll-card'), { recursive: true });
      writeFileSync(join(stageDir, 'index.html'), LOCAL_PAGE, 'utf8');
      writeFileSync(join(stageDir, 'blocks/series/broll-card/index.html'), REMOTE_PAGE, 'utf8');
      /** Runner stubbing `hyperframes-localize-fonts` output. */
      const runner: FontLocalizeRunner = (): Promise<FontLocalizeOutcome> =>
        Promise.resolve({ status: 'ran', html: LOCAL_PAGE });
      const result = await localizeStageFonts(stageDir, runner);
      expect(result.filesLocalized).toEqual(['blocks/series/broll-card/index.html']);
      expect(readFileSync(join(stageDir, 'blocks/series/broll-card/index.html'), 'utf8')).toBe(
        LOCAL_PAGE,
      );
      expect(readFileSync(join(stageDir, 'index.html'), 'utf8')).toBe(LOCAL_PAGE);
    });
  });

  it('maps a runner that throws to a process finding', async () => {
    /** Runner stubbing a missing localizer executable. */
    const runner: FontLocalizeRunner = (): Promise<FontLocalizeOutcome> =>
      Promise.reject(new Error('spawn hyperframes-localize-fonts ENOENT'));
    await expect(localizeHtmlFonts(REMOTE_PAGE, runner)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  });

  it('refuses a staged folder that does not exist or is a file', async () => {
    await withTempDir(async (directory) => {
      /** Runner that must never run when the stage folder is unusable. */
      const runner: FontLocalizeRunner = (): Promise<FontLocalizeOutcome> =>
        Promise.resolve({ status: 'ran', html: LOCAL_PAGE });
      await expect(localizeStageFonts(join(directory, 'no-stage'), runner)).rejects.toMatchObject({
        finding: { code: 'CR-E8002' },
      });
      const stageFile = join(directory, 'stage.html');
      writeFileSync(stageFile, LOCAL_PAGE, 'utf8');
      await expect(localizeStageFonts(stageFile, runner)).rejects.toMatchObject({
        finding: { code: 'CR-E8002' },
      });
    });
  });

  it('reports a staged page that cannot be read', async () => {
    await withTempDir(async (directory) => {
      const stageDir = join(directory, 'stage');
      mkdirSync(stageDir, { recursive: true });
      const pageFile = join(stageDir, 'index.html');
      writeFileSync(pageFile, REMOTE_PAGE, 'utf8');
      chmodSync(pageFile, 0o000);
      try {
        /** Runner that must never run when the page cannot be read. */
        const runner: FontLocalizeRunner = (): Promise<FontLocalizeOutcome> =>
          Promise.resolve({ status: 'ran', html: LOCAL_PAGE });
        await expect(localizeStageFonts(stageDir, runner)).rejects.toMatchObject({
          finding: { code: 'CR-E8004' },
        });
      } finally {
        chmodSync(pageFile, 0o644);
      }
    });
  });

  it('reports a staged page that cannot be rewritten after localizing', async () => {
    await withTempDir(async (directory) => {
      const stageDir = join(directory, 'stage');
      mkdirSync(stageDir, { recursive: true });
      const pageFile = join(stageDir, 'index.html');
      writeFileSync(pageFile, REMOTE_PAGE, 'utf8');
      chmodSync(pageFile, 0o444);
      try {
        /** Runner stubbing `hyperframes-localize-fonts` output. */
        const runner: FontLocalizeRunner = (): Promise<FontLocalizeOutcome> =>
          Promise.resolve({ status: 'ran', html: LOCAL_PAGE });
        await expect(localizeStageFonts(stageDir, runner)).rejects.toMatchObject({
          finding: { code: 'CR-E8004' },
        });
      } finally {
        chmodSync(pageFile, 0o644);
      }
    });
  });
});
