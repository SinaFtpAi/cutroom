#!/usr/bin/env node
/**
 * Fixtures manifest tool (task P0.08).
 *
 * Scans the real-world fixtures listed in `plan/testing.md` section 5 under
 * `$CUTWRIGHT_FIXTURES` (default `/home/sina/projects/studio`) and writes
 * `fixtures.manifest.yaml` at the repo root, recording for every fixture the
 * relative paths of its footage, cleaned audio, transcripts, edit inputs
 * and final renders together with each file's SHA-256 and byte size.
 * `verify` re-hashes every entry against the current fixtures root and
 * exits non-zero on any mismatch.
 *
 * Constitution C7: no media is ever copied into the repo; the manifest only
 * references files by path and hash. Files are hashed by streaming
 * (constitution C9: kind to the machine), never read whole into memory.
 *
 * Zero external dependencies (no `yaml` package exists until P1): the
 * manifest is emitted as plain block YAML with JSON-compatible quoted
 * scalars, and `verify` reads it back with the small purpose-built parser
 * below that accepts exactly the shape this tool emits.
 *
 * Usage:
 *   node scripts/fixtures.mjs scan
 *   node scripts/fixtures.mjs verify
 *
 * `$CUTWRIGHT_FIXTURES_MANIFEST` overrides the manifest path (default
 * `<repo>/fixtures.manifest.yaml`); tests use it to scan into a temp
 * manifest instead of overwriting the checked-in one.
 */

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Default fixtures root when `$CUTWRIGHT_FIXTURES` is not set. */
const DEFAULT_FIXTURES_ROOT = '/home/sina/projects/studio';

/** Repo root: this script lives in `<repo>/scripts/`. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Default manifest path, at the repo root regardless of the caller's cwd. */
const DEFAULT_MANIFEST_PATH = join(REPO_ROOT, 'fixtures.manifest.yaml');

/**
 * The real-world fixtures of `plan/testing.md` section 5, in table order.
 * RW-6 is pinned to reel 13 (`13-52-minutes`), a reel no earlier RW fixture
 * uses (reel 12 `12-dont-say-yes` is the documented alternative).
 */
const FIXTURE_DEFINITIONS = [
  { id: 'RW-1', path: 'creators/sina/reels/15-twenty-times-faster' },
  { id: 'RW-2', path: 'creators/sina/reels/14-ram-307-to-8' },
  { id: 'RW-3', path: 'creators/sina/reels/11-1110-engineer' },
  { id: 'RW-4', path: 'creators/sina/reels/06-sqlite-postgres' },
  { id: 'RW-5', path: 'creators/sina/reels/10-tl-database' },
  { id: 'RW-6', path: 'creators/sina/reels/13-52-minutes' },
  { id: 'RW-7', path: 'creators/siavash/stories/01-first-story' },
];

/**
 * Category names in manifest order. A category whose directory or file
 * pattern matches nothing is emitted as an empty list and named under the
 * fixture's `missing` list, so absence is visible rather than silent.
 */
const CATEGORY_NAMES = ['footage', 'cleaned_audio', 'transcripts', 'edit_inputs', 'renders'];

/**
 * Whether a file name inside `edit/` is one of the edit inputs the manifest
 * records: `cut*.yaml`, `takes.yaml`, `choices.json`, `captions.yaml` or
 * `sfx*.yaml` (the latter also matches `sfx-src.yaml`).
 *
 * @param fileName - Bare file name (last path segment).
 * @returns True when the file is a recorded edit input.
 */
function isEditInputName(fileName) {
  return (
    /^cut.*\.yaml$/i.test(fileName) ||
    fileName === 'takes.yaml' ||
    fileName === 'choices.json' ||
    fileName === 'captions.yaml' ||
    /^sfx.*\.yaml$/i.test(fileName)
  );
}

/**
 * Category rules: which subdirectory of a fixture directory to walk and
 * which files inside it count. `null` predicate means every file.
 */
const CATEGORY_RULES = {
  footage: { subdir: 'footage', include: null },
  cleaned_audio: { subdir: 'audio', include: (name) => /clean/i.test(name) },
  transcripts: { subdir: 'transcripts', include: null },
  edit_inputs: { subdir: 'edit', include: isEditInputName },
  renders: { subdir: 'renders', include: (name) => /\.(mp4|mov|m4v)$/i.test(name) },
};

/**
 * List every regular file under a directory, recursively, in deterministic
 * (name-sorted, depth-first) order. A missing directory yields no files:
 * missing fixtures and missing categories are listed, never fatal.
 *
 * @param dirAbsolute - Absolute directory to walk.
 * @returns Absolute paths of all regular files found, sorted by walk order.
 */
async function walkFiles(dirAbsolute) {
  let entries;
  try {
    entries = await readdir(dirAbsolute, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const files = [];
  for (const entry of entries) {
    const entryPath = join(dirAbsolute, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkFiles(entryPath)));
    } else if (entry.isFile()) {
      files.push(entryPath);
    }
  }
  return files;
}

/**
 * Stream-hash one file with SHA-256, counting bytes as they pass. The file
 * is never held in memory, so multi-gigabyte footage is safe (C9).
 *
 * @param fileAbsolute - Absolute path of the file to hash.
 * @returns Its lowercase hex SHA-256 digest and exact byte count.
 */
async function hashFile(fileAbsolute) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(fileAbsolute)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

/**
 * Convert an absolute path under the fixtures root to the relative,
 * forward-slash path stored in the manifest.
 *
 * @param fixturesRoot - Absolute fixtures root.
 * @param fileAbsolute - Absolute file path.
 * @returns Relative POSIX-style path.
 */
function toManifestPath(fixturesRoot, fileAbsolute) {
  return relative(fixturesRoot, fileAbsolute).split(sep).join('/');
}

/**
 * Scan one fixture directory into its manifest record.
 *
 * @param fixturesRoot - Absolute fixtures root.
 * @param definition - Fixture id and relative directory from FIXTURE_DEFINITIONS.
 * @returns The manifest record for this fixture.
 */
async function scanFixture(fixturesRoot, definition) {
  const fixtureDir = join(fixturesRoot, definition.path);
  const present = await stat(fixtureDir)
    .then((stats) => stats.isDirectory())
    .catch(() => false);

  const categories = {};
  for (const category of CATEGORY_NAMES) {
    const rule = CATEGORY_RULES[category];
    const entries = [];
    if (present) {
      const files = await walkFiles(join(fixtureDir, rule.subdir));
      for (const fileAbsolute of files) {
        const fileName = fileAbsolute.split(sep).pop() ?? '';
        if (rule.include !== null && !rule.include(fileName)) {
          continue;
        }
        const { sha256, bytes } = await hashFile(fileAbsolute);
        entries.push({ path: toManifestPath(fixturesRoot, fileAbsolute), sha256, bytes });
      }
    }
    categories[category] = entries;
  }

  const missing = CATEGORY_NAMES.filter((category) => categories[category].length === 0);
  let notes = '';
  if (definition.id === 'RW-7' && categories.footage.length === 0) {
    // plan/testing.md RW-7: only if its footage is on the run machine;
    // otherwise a story cut from reel 15's footage is the fallback.
    notes =
      'footage missing on this machine; fallback per plan/testing.md RW-7: ' +
      'cut a story from reel 15 footage (creators/sina/reels/15-twenty-times-faster/footage)';
  } else if (!present) {
    notes = 'fixture directory is missing under the fixtures root; listed, not fatal';
  }

  return { id: definition.id, path: definition.path, present, categories, missing, notes };
}

/**
 * Emit one manifest entry as block-YAML lines.
 *
 * @param entry - Path, SHA-256 and byte size of one file.
 * @returns YAML lines for the entry (6-space list indent).
 */
function entryLines(entry) {
  return [
    `      - path: ${JSON.stringify(entry.path)}`,
    `        sha256: ${JSON.stringify(entry.sha256)}`,
    `        bytes: ${entry.bytes}`,
  ];
}

/**
 * Render the whole manifest as block YAML. Scalars are JSON.stringify-quoted
 * so any conforming YAML reader (and the parser below) reads them exactly.
 *
 * @param fixtures - Scanned fixture records in FIXTURE_DEFINITIONS order.
 * @returns Complete manifest text ending with a newline.
 */
function renderManifest(fixtures) {
  const lines = [
    'version: 1',
    `fixtures_root_default: ${JSON.stringify(DEFAULT_FIXTURES_ROOT)}`,
    'fixtures:',
  ];
  for (const fixture of fixtures) {
    lines.push(`  ${fixture.id}:`);
    lines.push(`    path: ${JSON.stringify(fixture.path)}`);
    lines.push(`    present: ${fixture.present}`);
    for (const category of CATEGORY_NAMES) {
      const entries = fixture.categories[category];
      if (entries.length === 0) {
        lines.push(`    ${category}: []`);
      } else {
        lines.push(`    ${category}:`);
        for (const entry of entries) {
          lines.push(...entryLines(entry));
        }
      }
    }
    if (fixture.missing.length === 0) {
      lines.push('    missing: []');
    } else {
      lines.push('    missing:');
      for (const category of fixture.missing) {
        lines.push(`      - ${JSON.stringify(category)}`);
      }
    }
    lines.push(`    notes: ${JSON.stringify(fixture.notes)}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Undo the JSON-compatible quoting used for manifest scalars.
 *
 * @param raw - Raw scalar text after `key:`.
 * @returns The unquoted string value.
 */
function unquote(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    return JSON.parse(trimmed);
  }
  return trimmed;
}

/**
 * Parse `fixtures.manifest.yaml` in exactly the shape `renderManifest`
 * emits. Anything unexpected throws, so `verify` never silently accepts a
 * manifest this tool did not produce. This one function runs past 50 lines
 * because the indentation state (current fixture, category and entry) is
 * shared by every branch; splitting it would pass that state around for
 * no gain.
 *
 * @param text - Manifest file contents.
 * @returns Parsed manifest: root default plus per-fixture records.
 */
function parseManifest(text) {
  let fixturesRootDefault;
  const fixtures = {};
  let currentFixture;
  let currentCategory;
  let currentEntry;
  let inMissingList = false;

  for (const rawLine of text.split('\n')) {
    if (rawLine.trim() === '' || rawLine.trim().startsWith('#')) {
      continue;
    }
    const indent = rawLine.length - rawLine.trimStart().length;
    const line = rawLine.trim();

    if (indent === 0) {
      currentFixture = undefined;
      currentCategory = undefined;
      currentEntry = undefined;
      inMissingList = false;
      if (line.startsWith('version:')) {
        continue;
      }
      if (line.startsWith('fixtures_root_default:')) {
        fixturesRootDefault = unquote(line.slice('fixtures_root_default:'.length));
        continue;
      }
      if (line === 'fixtures:') {
        continue;
      }
      throw new Error(`unexpected top-level manifest line: ${line}`);
    }

    if (indent === 2) {
      if (!line.endsWith(':')) {
        throw new Error(`unexpected fixture line: ${line}`);
      }
      const id = line.slice(0, -1);
      currentFixture = { id, path: '', present: false, categories: {}, missing: [], notes: '' };
      fixtures[id] = currentFixture;
      currentCategory = undefined;
      currentEntry = undefined;
      inMissingList = false;
      continue;
    }

    if (currentFixture === undefined) {
      throw new Error(`manifest line before any fixture: ${line}`);
    }

    if (indent === 4) {
      currentCategory = undefined;
      currentEntry = undefined;
      inMissingList = false;
      const colonIndex = line.indexOf(':');
      const key = line.slice(0, colonIndex);
      const value = line.slice(colonIndex + 1).trim();
      if (key === 'path') {
        currentFixture.path = unquote(value);
      } else if (key === 'present') {
        currentFixture.present = value === 'true';
      } else if (key === 'notes') {
        currentFixture.notes = unquote(value);
      } else if (key === 'missing') {
        if (value === '') {
          inMissingList = true;
        } else if (value !== '[]') {
          throw new Error(`unexpected missing value: ${value}`);
        }
      } else if (CATEGORY_NAMES.includes(key)) {
        currentFixture.categories[key] = [];
        if (value === '') {
          currentCategory = key;
        } else if (value !== '[]') {
          throw new Error(`unexpected ${key} value: ${value}`);
        }
      } else {
        throw new Error(`unexpected fixture key: ${key}`);
      }
      continue;
    }

    if (indent === 6 && line.startsWith('- ')) {
      const item = line.slice(2).trim();
      if (inMissingList) {
        currentFixture.missing.push(unquote(item));
        continue;
      }
      if (currentCategory === undefined || !item.startsWith('path:')) {
        throw new Error(`unexpected manifest list item: ${line}`);
      }
      currentEntry = { path: unquote(item.slice('path:'.length)), sha256: '', bytes: -1 };
      currentFixture.categories[currentCategory].push(currentEntry);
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

    throw new Error(`unexpected manifest line (indent ${indent}): ${line}`);
  }

  return { fixturesRootDefault, fixtures };
}

/** Resolve the fixtures root: `$CUTWRIGHT_FIXTURES`, else the given fallback. */
function resolveFixturesRoot(fallback) {
  const fromEnv = process.env['CUTWRIGHT_FIXTURES'];
  return resolve(fromEnv !== undefined && fromEnv !== '' ? fromEnv : fallback);
}

/**
 * Resolve the manifest path: `$CUTWRIGHT_FIXTURES_MANIFEST`, else the
 * checked-in manifest at the repo root. The override lets tests scan and
 * verify against a temp manifest without touching the real one.
 *
 * @returns Absolute manifest path.
 */
function resolveManifestPath() {
  const fromEnv = process.env['CUTWRIGHT_FIXTURES_MANIFEST'];
  return resolve(fromEnv !== undefined && fromEnv !== '' ? fromEnv : DEFAULT_MANIFEST_PATH);
}

/** `scan`: hash every fixture and write `fixtures.manifest.yaml` atomically. */
async function scanCommand() {
  const fixturesRoot = resolveFixturesRoot(DEFAULT_FIXTURES_ROOT);
  const fixtures = [];
  for (const definition of FIXTURE_DEFINITIONS) {
    const fixture = await scanFixture(fixturesRoot, definition);
    fixtures.push(fixture);
    const counts = CATEGORY_NAMES.map((c) => `${c}=${fixture.categories[c].length}`).join(' ');
    console.log(`${fixture.id} ${fixture.path}: ${counts}`);
  }
  const manifestPath = resolveManifestPath();
  const temporaryPath = `${manifestPath}.tmp`;
  await writeFile(temporaryPath, renderManifest(fixtures), 'utf8');
  await rename(temporaryPath, manifestPath);
  console.log(`wrote ${manifestPath} (root: ${fixturesRoot})`);
}

/**
 * `verify`: re-hash every manifest entry under the fixtures root.
 *
 * @returns True when every entry matches its recorded hash and size.
 */
async function verifyCommand() {
  const manifestText = await readFile(resolveManifestPath(), 'utf8');
  const manifest = parseManifest(manifestText);
  const fixturesRoot = resolveFixturesRoot(manifest.fixturesRootDefault ?? DEFAULT_FIXTURES_ROOT);

  let checked = 0;
  const mismatches = [];
  for (const fixtureId of Object.keys(manifest.fixtures)) {
    const fixture = manifest.fixtures[fixtureId];
    for (const category of CATEGORY_NAMES) {
      for (const entry of fixture.categories[category] ?? []) {
        checked += 1;
        const fileAbsolute = join(fixturesRoot, entry.path);
        let actual;
        try {
          actual = await hashFile(fileAbsolute);
        } catch {
          mismatches.push(`${entry.path}: missing under ${fixturesRoot}`);
          continue;
        }
        if (actual.sha256 !== entry.sha256 || actual.bytes !== entry.bytes) {
          mismatches.push(
            `${entry.path}: manifest sha256=${entry.sha256} bytes=${entry.bytes}, ` +
              `actual sha256=${actual.sha256} bytes=${actual.bytes}`,
          );
        }
      }
    }
  }

  if (mismatches.length > 0) {
    for (const mismatch of mismatches) {
      console.error(`MISMATCH ${mismatch}`);
    }
    console.error(`verify failed: ${mismatches.length} of ${checked} entries do not match`);
    return false;
  }
  console.log(`verify ok: ${checked} entries match under ${fixturesRoot}`);
  return true;
}

/** CLI entry point: dispatch on the first argument. */
async function main() {
  const command = process.argv[2];
  if (command === 'scan') {
    await scanCommand();
  } else if (command === 'verify') {
    if (!(await verifyCommand())) {
      process.exitCode = 1;
    }
  } else {
    console.error('usage: node scripts/fixtures.mjs scan|verify');
    process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error(`fixtures.mjs: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
