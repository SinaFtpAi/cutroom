import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Tests for task P0.08 (fixtures manifest and synthetic media).
 *
 * Two behaviours are pinned here:
 * 1. `tests/fixtures/media/make.sh` is deterministic: running it twice into
 *    two different output directories yields byte-identical SHA-256 hashes
 *    for every generated file, and every file stays under the 5 MB git
 *    ceiling (constitution C7).
 * 2. `fixtures.manifest.yaml` (written by `scripts/fixtures.mjs scan`)
 *    parses cleanly and carries the required schema keys: `version`,
 *    `fixtures_root_default`, and `fixtures` with `RW-1` through `RW-7`
 *    (plan/testing.md section 5).
 * 3. `ffprobe` reports the expected dimensions, frame counts and audio
 *    sample rates for the generated media.
 * 4. `scripts/fixtures.mjs scan` into a temp `$CUTWRIGHT_FIXTURES` root and
 *    temp manifest path, then `verify`, passes; flipping one byte in a
 *    fixture file makes `verify` exit 1.
 *
 * The manifest is emitted as plain block YAML with no external dependency
 * (there is no `yaml` package until P1), so the parser below is a small
 * purpose-built reader for exactly that emitted shape. It validates types
 * and values instead of merely checking that lines exist.
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const makeScript = join(repoRoot, 'tests', 'fixtures', 'media', 'make.sh');
const fixturesScript = join(repoRoot, 'scripts', 'fixtures.mjs');
const manifestPath = join(repoRoot, 'fixtures.manifest.yaml');

/** Files `make.sh` must produce, sorted. */
const expectedMediaFiles = [
  'claps.wav',
  'pattern-1080p.mp4',
  'pattern-4k.mp4',
  'probe-709.mp4',
  'probe-hlg.mp4',
  'probe-pq.mp4',
  'probe-rotated.mov',
  'talking-head-matte.mp4',
  'talking-head.mp4',
  'tone-silences.wav',
] as const;

/** Fixture ids `plan/testing.md` section 5 requires in the manifest. */
const expectedFixtureIds = ['RW-1', 'RW-2', 'RW-3', 'RW-4', 'RW-5', 'RW-6', 'RW-7'] as const;

/** Per-fixture categories `scripts/fixtures.mjs scan` must record. */
const expectedCategories = [
  'footage',
  'cleaned_audio',
  'transcripts',
  'edit_inputs',
  'renders',
] as const;

/** Constitution C7: a file over 5 MB never enters git. */
const maxMediaBytes = 5 * 1024 * 1024;

/**
 * Run `bash tests/fixtures/media/make.sh <outDir>` and return its result.
 *
 * @param outDir - Directory the script must write synthetic media into.
 * @returns Spawn result with exit status and captured output.
 */
function runMakeScript(outDir: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('bash', [makeScript, outDir], {
    cwd: repoRoot,
    env: { ...process.env },
    encoding: 'utf8',
    timeout: 600_000,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Run `node scripts/fixtures.mjs <command>` against a temp fixtures root
 * and temp manifest path, so the checked-in manifest is never touched.
 *
 * @param command - `scan` or `verify`.
 * @param fixturesRoot - Temp `$CUTWRIGHT_FIXTURES` root.
 * @param tempManifestPath - Temp `$CUTWRIGHT_FIXTURES_MANIFEST` path.
 * @returns Spawn result with exit status and captured output.
 */
function runFixturesCommand(
  command: 'scan' | 'verify',
  fixturesRoot: string,
  tempManifestPath: string,
): CommandResult {
  const result = spawnSync('node', [fixturesScript, command], {
    cwd: repoRoot,
    env: {
      ...process.env,
      CUTWRIGHT_FIXTURES: fixturesRoot,
      CUTWRIGHT_FIXTURES_MANIFEST: tempManifestPath,
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * Narrow an unknown JSON value to a plain record, throwing a readable
 * assertion error otherwise.
 *
 * @param value - The value to check.
 * @param label - Human-readable name used in the failure message.
 * @returns The value as a record.
 */
function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object, got: ${JSON.stringify(value)}`);
  }
  return value as Record<string, unknown>;
}

/**
 * Run `ffprobe` and return its first stream object (ffprobe emits numeric
 * fields such as width as numbers and counts/sample rates as strings).
 *
 * @param args - ffprobe arguments, with the file path last.
 * @returns The first stream as a record.
 */
function probeFirstStream(args: string[]): Record<string, unknown> {
  const result = spawnSync('ffprobe', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`ffprobe ${args.join(' ')} failed: ${result.stderr}`);
  }
  const parsed: unknown = JSON.parse(result.stdout);
  const root = asRecord(parsed, 'ffprobe output');
  const streams: unknown = root.streams;
  if (!Array.isArray(streams) || streams.length === 0) {
    throw new Error(`ffprobe output has no streams: ${result.stdout}`);
  }
  const first: unknown = streams[0];
  return asRecord(first, 'ffprobe stream');
}

/**
 * Read one integer stream field that ffprobe may emit as a number or a
 * decimal string (width/height vs nb_read_frames/sample_rate).
 *
 * @param stream - Stream record from `probeFirstStream`.
 * @param field - Field name to read.
 * @param filePath - Media file, for failure messages.
 * @returns The field as an integer.
 */
function streamIntegerField(
  stream: Record<string, unknown>,
  field: string,
  filePath: string,
): number {
  const value: unknown = stream[field];
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  if (!Number.isInteger(parsed)) {
    throw new Error(
      `ffprobe ${filePath}: stream.${field} must be an integer, got: ${JSON.stringify(value)}`,
    );
  }
  return parsed;
}

interface VideoProbe {
  width: number;
  height: number;
  frameCount: number;
}

/**
 * Probe a video file's dimensions and actual decoded frame count.
 *
 * @param filePath - Video file to probe.
 * @returns Width, height and frame count.
 */
function probeVideo(filePath: string): VideoProbe {
  const stream = probeFirstStream([
    '-v',
    'error',
    '-count_frames',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=width,height,nb_read_frames',
    '-of',
    'json',
    filePath,
  ]);
  return {
    width: streamIntegerField(stream, 'width', filePath),
    height: streamIntegerField(stream, 'height', filePath),
    frameCount: streamIntegerField(stream, 'nb_read_frames', filePath),
  };
}

/**
 * Probe an audio file's sample rate in Hz.
 *
 * @param filePath - Audio file to probe.
 * @returns Sample rate as an integer.
 */
function probeAudioSampleRate(filePath: string): number {
  const stream = probeFirstStream([
    '-v',
    'error',
    '-select_streams',
    'a:0',
    '-show_entries',
    'stream=sample_rate',
    '-of',
    'json',
    filePath,
  ]);
  return streamIntegerField(stream, 'sample_rate', filePath);
}

/**
 * SHA-256 hex digest of a small synthetic media file.
 *
 * The generated files are each under 5 MB, so reading them fully here is
 * safe; the streaming requirement applies to the real studio footage in
 * `scripts/fixtures.mjs`, not to these test artefacts.
 *
 * @param filePath - File to hash.
 * @returns Lowercase hex SHA-256 digest.
 */
function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

interface ManifestEntry {
  path: string;
  sha256: string;
  bytes: number;
}

interface ManifestFixture {
  path: string;
  present: boolean;
  categories: Record<string, ManifestEntry[]>;
  missing: string[];
  notes: string;
}

interface Manifest {
  version: number;
  fixturesRootDefault: string;
  fixtures: Record<string, ManifestFixture>;
}

/**
 * Remove YAML double-quoting from a scalar emitted by `fixtures.mjs`.
 * The emitter uses JSON-compatible double-quoted strings, so JSON.parse
 * is the correct inverse.
 *
 * @param raw - Raw scalar text after `key:`.
 * @returns The unquoted string value.
 */
function unquote(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== 'string') {
      throw new Error(`expected a quoted string, got: ${trimmed}`);
    }
    return parsed;
  }
  return trimmed;
}

/**
 * Parse `fixtures.manifest.yaml` in the exact block shape emitted by
 * `scripts/fixtures.mjs`, validating scalar types as it goes. Any line
 * that does not fit the schema throws, so a clean parse is meaningful.
 * This one function runs past 50 lines because the indentation state
 * (current fixture, category and entry) is shared by every branch;
 * splitting it would pass that state around for no gain.
 *
 * @param text - Manifest file contents.
 * @returns The parsed manifest with checked field types.
 */
function parseManifest(text: string): Manifest {
  let version: number | undefined;
  let fixturesRootDefault: string | undefined;
  const fixtures: Record<string, ManifestFixture> = {};
  let currentFixtureId: string | undefined;
  let currentCategory: string | undefined;
  let currentEntry: ManifestEntry | undefined;
  let inMissingList = false;

  const currentFixture = (): ManifestFixture => {
    if (currentFixtureId === undefined) {
      throw new Error('manifest entry found before any fixture id');
    }
    const fixture = fixtures[currentFixtureId];
    if (fixture === undefined) {
      throw new Error(`unknown fixture id: ${currentFixtureId}`);
    }
    return fixture;
  };

  for (const rawLine of text.split('\n')) {
    if (rawLine.trim() === '' || rawLine.trim().startsWith('#')) {
      continue;
    }
    const indent = rawLine.length - rawLine.trimStart().length;
    const line = rawLine.trim();

    if (indent === 0) {
      currentFixtureId = undefined;
      currentCategory = undefined;
      currentEntry = undefined;
      inMissingList = false;
      if (line.startsWith('version:')) {
        version = Number(line.slice('version:'.length).trim());
      } else if (line.startsWith('fixtures_root_default:')) {
        fixturesRootDefault = unquote(line.slice('fixtures_root_default:'.length));
      } else if (line === 'fixtures:') {
        continue;
      } else {
        throw new Error(`unexpected top-level manifest line: ${line}`);
      }
      continue;
    }

    if (indent === 2) {
      if (!line.endsWith(':') || line.startsWith('-')) {
        throw new Error(`unexpected fixture line: ${line}`);
      }
      currentFixtureId = line.slice(0, -1);
      currentCategory = undefined;
      currentEntry = undefined;
      inMissingList = false;
      fixtures[currentFixtureId] = {
        path: '',
        present: false,
        categories: {},
        missing: [],
        notes: '',
      };
      continue;
    }

    if (indent === 4) {
      const fixture = currentFixture();
      currentCategory = undefined;
      currentEntry = undefined;
      inMissingList = false;
      const colonIndex = line.indexOf(':');
      if (colonIndex < 0) {
        throw new Error(`unexpected fixture key line: ${line}`);
      }
      const key = line.slice(0, colonIndex);
      const value = line.slice(colonIndex + 1).trim();
      if (key === 'path') {
        fixture.path = unquote(value);
      } else if (key === 'present') {
        if (value !== 'true' && value !== 'false') {
          throw new Error(
            `fixture ${String(currentFixtureId)} present must be true/false, got: ${value}`,
          );
        }
        fixture.present = value === 'true';
      } else if (key === 'notes') {
        fixture.notes = unquote(value);
      } else if (key === 'missing') {
        if (value === '[]') {
          fixture.missing = [];
        } else if (value === '') {
          inMissingList = true;
        } else {
          throw new Error(
            `fixture ${String(currentFixtureId)} missing must be [] or a list, got: ${value}`,
          );
        }
      } else if ((expectedCategories as readonly string[]).includes(key)) {
        if (value === '[]') {
          fixture.categories[key] = [];
        } else if (value === '') {
          fixture.categories[key] = [];
          currentCategory = key;
        } else {
          throw new Error(
            `fixture ${String(currentFixtureId)} ${key} must be [] or a list, got: ${value}`,
          );
        }
      } else {
        throw new Error(`unexpected fixture key: ${key}`);
      }
      continue;
    }

    if (indent === 6 && line.startsWith('- ')) {
      const item = line.slice(2).trim();
      if (inMissingList) {
        currentFixture().missing.push(unquote(item));
        continue;
      }
      if (currentCategory === undefined) {
        throw new Error(`manifest list item outside a category: ${line}`);
      }
      if (!item.startsWith('path:')) {
        throw new Error(`manifest entry must start with path:, got: ${line}`);
      }
      currentEntry = { path: unquote(item.slice('path:'.length)), sha256: '', bytes: -1 };
      const list = currentFixture().categories[currentCategory];
      if (list === undefined) {
        throw new Error(`missing category list: ${currentCategory}`);
      }
      list.push(currentEntry);
      continue;
    }

    if (indent === 8 && currentEntry !== undefined) {
      if (line.startsWith('sha256:')) {
        currentEntry.sha256 = unquote(line.slice('sha256:'.length));
      } else if (line.startsWith('bytes:')) {
        currentEntry.bytes = Number(line.slice('bytes:'.length).trim());
      } else {
        throw new Error(`unexpected manifest entry line: ${line}`);
      }
      continue;
    }

    throw new Error(`unexpected manifest line (indent ${String(indent)}): ${line}`);
  }

  if (version === undefined || !Number.isInteger(version)) {
    throw new Error('manifest version must be an integer');
  }
  if (fixturesRootDefault === undefined || fixturesRootDefault === '') {
    throw new Error('manifest fixtures_root_default must be a non-empty string');
  }
  return { version, fixturesRootDefault, fixtures };
}

describe('tests/fixtures/media/make.sh', () => {
  it('is executable and twice-run deterministic with every output under 5 MB', () => {
    expect(existsSync(makeScript), 'make.sh must exist').toBe(true);
    const mode = statSync(makeScript).mode;
    expect(mode & 0o111, 'make.sh must be executable').not.toBe(0);

    const scratchRoot = mkdtempSync(join(tmpdir(), 'cutwright-fixtures-media-'));
    try {
      const firstOutDir = join(scratchRoot, 'first');
      const secondOutDir = join(scratchRoot, 'second');

      const firstRun = runMakeScript(firstOutDir);
      expect(firstRun.status, `first make.sh run failed: ${firstRun.stderr}`).toBe(0);
      const secondRun = runMakeScript(secondOutDir);
      expect(secondRun.status, `second make.sh run failed: ${secondRun.stderr}`).toBe(0);

      const firstFiles = readdirSync(firstOutDir).sort();
      const secondFiles = readdirSync(secondOutDir).sort();
      expect(firstFiles).toEqual([...expectedMediaFiles].sort());
      expect(secondFiles).toEqual(firstFiles);

      for (const fileName of expectedMediaFiles) {
        const firstPath = join(firstOutDir, fileName);
        const secondPath = join(secondOutDir, fileName);
        const firstBytes = statSync(firstPath).size;
        const secondBytes = statSync(secondPath).size;
        expect(firstBytes, `${fileName} must be non-empty`).toBeGreaterThan(0);
        expect(firstBytes, `${fileName} must be under 5 MB`).toBeLessThan(maxMediaBytes);
        expect(secondBytes, `${fileName} must be under 5 MB`).toBeLessThan(maxMediaBytes);
        expect(
          sha256File(firstPath),
          `${fileName} must be byte-identical across two make.sh runs`,
        ).toBe(sha256File(secondPath));
      }
    } finally {
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  }, 600_000);

  it('ffprobe reports expected dimensions, frame counts, and audio sample rates', () => {
    const scratchRoot = mkdtempSync(join(tmpdir(), 'cutwright-fixtures-probe-'));
    try {
      const outDir = join(scratchRoot, 'media');
      const run = runMakeScript(outDir);
      expect(run.status, `make.sh run failed: ${run.stderr}`).toBe(0);

      const pattern1080 = probeVideo(join(outDir, 'pattern-1080p.mp4'));
      expect(pattern1080, 'pattern-1080p.mp4 probe').toEqual({
        width: 1080,
        height: 1920,
        frameCount: 90,
      });

      const pattern4k = probeVideo(join(outDir, 'pattern-4k.mp4'));
      expect(pattern4k, 'pattern-4k.mp4 probe').toEqual({
        width: 3840,
        height: 2160,
        frameCount: 60,
      });

      expect(
        probeAudioSampleRate(join(outDir, 'tone-silences.wav')),
        'tone-silences.wav sample rate',
      ).toBe(48000);
      expect(probeAudioSampleRate(join(outDir, 'claps.wav')), 'claps.wav sample rate').toBe(48000);
    } finally {
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  }, 600_000);
});

describe('scripts/fixtures.mjs scan/verify with a temp $CUTWRIGHT_FIXTURES', () => {
  it('scans into a temp manifest, verifies clean, then fails verify after one flipped byte', () => {
    const scratchRoot = mkdtempSync(join(tmpdir(), 'cutwright-fixtures-scan-'));
    try {
      const fixturesRoot = join(scratchRoot, 'fixtures-root');
      // RW-1 is the first fixture `fixtures.mjs` scans; its footage/
      // directory is the one file this integration test needs.
      const footageFile = join(
        fixturesRoot,
        'creators/sina/reels/15-twenty-times-faster/footage/sample.txt',
      );
      mkdirSync(dirname(footageFile), { recursive: true });
      writeFileSync(footageFile, 'cutwright scan/verify fixture\n');
      const tempManifestPath = join(scratchRoot, 'fixtures.manifest.yaml');

      const scanRun = runFixturesCommand('scan', fixturesRoot, tempManifestPath);
      expect(scanRun.status, `scan failed: ${scanRun.stderr}`).toBe(0);
      expect(existsSync(tempManifestPath), 'scan must write the temp manifest').toBe(true);

      const scanned = parseManifest(readFileSync(tempManifestPath, 'utf8'));
      const rw1 = scanned.fixtures['RW-1'];
      if (rw1 === undefined) {
        throw new Error('temp manifest is missing RW-1');
      }
      const rw1Footage = rw1.categories.footage ?? [];
      expect(rw1Footage, 'RW-1 footage recorded in temp manifest').toHaveLength(1);
      expect(rw1Footage[0]?.path).toBe(
        'creators/sina/reels/15-twenty-times-faster/footage/sample.txt',
      );

      const verifyRun = runFixturesCommand('verify', fixturesRoot, tempManifestPath);
      expect(verifyRun.status, `verify failed: ${verifyRun.stderr}`).toBe(0);

      // Flip exactly one byte; verify must now exit 1 (not 0, not 2).
      const flipped = readFileSync(footageFile);
      const firstByte = flipped[0];
      if (firstByte === undefined) {
        throw new Error(`fixture file is empty: ${footageFile}`);
      }
      flipped[0] = firstByte ^ 0xff;
      writeFileSync(footageFile, flipped);

      const tamperedRun = runFixturesCommand('verify', fixturesRoot, tempManifestPath);
      expect(
        tamperedRun.status,
        `verify must exit 1 after a flipped byte: ${tamperedRun.stdout} ${tamperedRun.stderr}`,
      ).toBe(1);
      expect(tamperedRun.stderr, 'verify must report the mismatch').toContain('MISMATCH');
    } finally {
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('fixtures.manifest.yaml', () => {
  it('parses cleanly and validates the required schema keys', () => {
    expect(existsSync(manifestPath), 'fixtures.manifest.yaml must exist at the repo root').toBe(
      true,
    );
    const manifest = parseManifest(readFileSync(manifestPath, 'utf8'));

    expect(manifest.version).toBe(1);
    expect(manifest.fixturesRootDefault).toBe('/home/sina/projects/studio');
    expect(Object.keys(manifest.fixtures).sort()).toEqual([...expectedFixtureIds].sort());

    for (const fixtureId of expectedFixtureIds) {
      const fixture = manifest.fixtures[fixtureId];
      expect(fixture, `missing fixture ${fixtureId}`).toBeDefined();
      if (fixture === undefined) {
        throw new Error(`missing fixture ${fixtureId}`);
      }
      expect(fixture.path, `${fixtureId} path must be a relative studio path`).toMatch(
        /^creators\//,
      );
      expect(typeof fixture.present).toBe('boolean');
      expect(Array.isArray(fixture.missing)).toBe(true);
      expect(typeof fixture.notes).toBe('string');

      for (const category of expectedCategories) {
        const entries = fixture.categories[category];
        expect(entries, `${fixtureId} must record category ${category}`).toBeDefined();
        if (entries === undefined) {
          throw new Error(`${fixtureId} missing category ${category}`);
        }
        for (const entry of entries) {
          expect(entry.path.startsWith(`${fixture.path}/`), `${fixtureId} entry path`).toBe(true);
          expect(entry.path.startsWith('/'), `${fixtureId} entry path must be relative`).toBe(
            false,
          );
          expect(entry.sha256, `${fixtureId} ${entry.path} sha256`).toMatch(/^[0-9a-f]{64}$/);
          expect(Number.isInteger(entry.bytes), `${fixtureId} ${entry.path} bytes`).toBe(true);
          expect(entry.bytes, `${fixtureId} ${entry.path} bytes`).toBeGreaterThan(0);
        }
        // A category with no files present is listed under `missing`
        // instead of silently implying an empty fixture was scanned.
        if (entries.length === 0) {
          expect(
            fixture.missing,
            `${fixtureId} ${category} is empty but not listed as missing`,
          ).toContain(category);
        }
      }
    }

    // RW-7 (testing.md section 5): when the Siavash footage is absent on
    // this machine, the fallback (a story cut from reel 15's footage) must
    // be noted in the fixture entry.
    const rw7 = manifest.fixtures['RW-7'];
    if (rw7 === undefined) {
      throw new Error('missing fixture RW-7');
    }
    const rw7Footage = rw7.categories.footage ?? [];
    if (rw7Footage.length === 0) {
      expect(rw7.missing).toContain('footage');
      expect(rw7.notes.toLowerCase()).toContain('fallback');
    }
  });
});
