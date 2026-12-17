import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readOldCut, readOldTakes, resolveMigrateSourceDir } from '../src/index.js';

const tempDirs: string[] = [];

/**
 * Creates one temporary old reel folder.
 *
 * @returns The folder path.
 */
function makeReel(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-migrate-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'edit'), { recursive: true });
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const CUT_YAML = [
  'source: footage/EVQK9845.MOV',
  'voice: audio/EVQK9845-clean.wav',
  'transcript: transcripts/EVQK9845-aligned.json',
  'fps: 30',
  'camera:',
  '  drift_rate: 0.006',
  '  drift_cap: 0.03',
  '  eye_F: {1.00: 690}',
  'grade:',
  '  person_contrast: 1.06',
  'matte:',
  '  erode_px: 3',
  '  feather_px: 1.5',
  'segments:',
  '  - {id: L01, in: 47.06, out: 52.80, gap: 2, shots: [[47.06, S, 1.00], [49.53, S, 1.08]]}',
  '  - {id: L02, in: 57.08, out: 62.58, gap: 6}',
  '',
].join('\n');

/** Two-line takes.yaml with take 2 picked on line 1 and take 1 on line 2. */
const TAKES_TWO_LINES = [
  'lines:',
  '  - id: "1"',
  '    script: first',
  '    takes:',
  '      - {start: 17.08, end: 22.26}',
  '      - {start: 47.13, end: 52.60, pick: true}',
  '  - id: "2"',
  '    script: second',
  '    takes:',
  '      - {start: 57.16, end: 62.43, pick: true}',
  '',
].join('\n');

describe('resolveMigrateSourceDir (audit #5b m3)', () => {
  it('pins one folder for both readers so mixed layouts cannot split files', async () => {
    const reel = makeReel();
    // Cut at the reel root, takes in the edit neighbour: one folder
    // must win and the other reader must refuse its missing file in
    // that same folder instead of reaching across.
    writeFileSync(join(reel, 'cut.yaml'), CUT_YAML);
    writeFileSync(join(reel, 'edit', 'takes.yaml'), TAKES_TWO_LINES);

    const sourceDir = await resolveMigrateSourceDir(reel);
    expect(sourceDir).toBe(reel);

    const cut = await readOldCut(reel, { sourceDir });
    expect(cut.ok).toBe(true);
    const takes = await readOldTakes(reel, { sourceDir });
    expect(takes.ok).toBe(false);
    if (takes.ok) return;
    expect(takes.findings[0]?.code).toBe('CR-E8004');
    expect(takes.findings[0]?.location?.file).toBe(join(reel, 'takes.yaml'));
  });

  it('resolves the edit folder when the cut lives there', async () => {
    const reel = makeReel();
    writeFileSync(join(reel, 'edit', 'cut.yaml'), CUT_YAML);
    writeFileSync(join(reel, 'edit', 'takes.yaml'), TAKES_TWO_LINES);

    const sourceDir = await resolveMigrateSourceDir(reel);
    expect(sourceDir).toBe(join(reel, 'edit'));

    const takes = await readOldTakes(reel, { sourceDir });
    expect(takes.ok).toBe(true);
  });
});

describe('readOldCut (P4.10)', () => {
  it('maps cut segments, shots and only differing preset values', async () => {
    const reel = makeReel();
    writeFileSync(join(reel, 'edit', 'cut.yaml'), CUT_YAML);

    const result = await readOldCut(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.edit.sources).toEqual([{ id: 'A', path: 'footage/EVQK9845.MOV' }]);
    expect(result.migration.edit.segments).toEqual([
      {
        id: 'L01',
        source: 'A',
        in: 47.06,
        out: 52.8,
        shots: [
          { at: 47.06, layout: 'S', zoom: 1 },
          { at: 49.53, layout: 'S', zoom: 1.08 },
        ],
      },
      { id: 'L02', source: 'A', in: 57.08, out: 62.58 },
    ]);
    expect(result.migration.edit.overrides).toEqual({
      camera: { drift: { rate: 0.006 } },
      matte: { erode_px: 3 },
    });
    const keys = result.migration.report.map((entry) => entry.key);
    expect(keys).toContain('voice');
    expect(keys).toContain('transcript');
    expect(keys).toContain('fps');
    expect(keys).toContain('camera.eye_F');
    expect(keys).toContain('grade.person_contrast');
    expect(keys).toContain('segments[0].gap');
  });

  it('reads cut-b.yaml when cut.yaml is absent and reports the other variant', async () => {
    const reel = makeReel();
    writeFileSync(join(reel, 'edit', 'cut-a.yaml'), CUT_YAML);
    writeFileSync(join(reel, 'edit', 'cut-b.yaml'), CUT_YAML);

    const result = await readOldCut(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.chosenFile).toBe('cut-b.yaml');
    expect(result.migration.report.some((entry) => entry.file === 'cut-a.yaml')).toBe(true);
    // Every dropped key names the file actually read, never cut.yaml.
    expect(result.migration.report.filter((entry) => entry.key === 'voice')).toEqual([
      expect.objectContaining({ file: 'cut-b.yaml' }),
    ]);
    expect(result.migration.report.filter((entry) => entry.key === 'fps')).toEqual([
      expect.objectContaining({ file: 'cut-b.yaml' }),
    ]);
  });

  it('reports an ignored variant when cut.yaml is the chosen file', async () => {
    const reel = makeReel();
    writeFileSync(join(reel, 'edit', 'cut.yaml'), CUT_YAML);
    writeFileSync(join(reel, 'edit', 'cut-a.yaml'), CUT_YAML);

    const result = await readOldCut(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.chosenFile).toBe('cut.yaml');
    expect(result.migration.report).toEqual(
      expect.arrayContaining([expect.objectContaining({ file: 'cut-a.yaml', key: 'variant' })]),
    );
  });

  it('ignores base-equal matte defaults instead of reporting them unmapped', async () => {
    const reel = makeReel();
    writeFileSync(
      join(reel, 'edit', 'cut.yaml'),
      [
        'source: footage/EVQK9845.MOV',
        'matte:',
        '  erode_px: 2',
        '  feather_px: 1.5',
        'segments:',
        '  - {id: L01, in: 1, out: 2}',
        '',
      ].join('\n'),
    );

    const result = await readOldCut(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const matteKeys = result.migration.report
      .map((entry) => entry.key)
      .filter((key) => key.startsWith('matte.'));
    expect(matteKeys).toEqual([]);
    expect(result.migration.edit.overrides).toBeUndefined();
  });

  it('reports a wrong-typed segments value as CR-E1102 with its line', async () => {
    const reel = makeReel();
    writeFileSync(
      join(reel, 'edit', 'cut.yaml'),
      ['source: footage/EVQK9845.MOV', 'segments: not-a-list', ''].join('\n'),
    );

    const result = await readOldCut(reel);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.findings[0]?.code).toBe('CR-E1102');
    expect(result.findings[0]?.location?.line).toBe(2);
  });

  it('passes the YAML syntax finding through with its line', async () => {
    const reel = makeReel();
    writeFileSync(
      join(reel, 'edit', 'cut.yaml'),
      ['source: footage/EVQK9845.MOV', 'segments: [', ''].join('\n'),
    );

    const result = await readOldCut(reel);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.findings[0]?.code).toBe('CR-E1105');
    expect(result.findings[0]?.location?.line).toBeGreaterThan(1);
  });

  it('returns a path finding when no old cut file exists', async () => {
    const reel = makeReel();

    const result = await readOldCut(reel);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.findings[0]?.code).toBe('CR-E8002');
  });

  it('returns a file-IO finding when the chosen cut file cannot be read', async () => {
    const reel = makeReel();
    // A folder named cut.yaml exists but reading it as a file fails.
    mkdirSync(join(reel, 'edit', 'cut.yaml'));

    const result = await readOldCut(reel);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.findings.map((item) => item.code)).toEqual(['CR-E8004']);
    expect(result.findings[0]?.location?.file).toBe(join(reel, 'edit', 'cut.yaml'));
  });

  it('keeps the start zoom of a five-value shot and reports its zoom end and move', async () => {
    const reel = makeReel();
    writeFileSync(
      join(reel, 'edit', 'cut.yaml'),
      [
        'source: footage/EVQK9845.MOV',
        'segments:',
        '  - {id: L01, in: 1, out: 4, shots: [[1, F, 1.00], [2.5, S, 1.00, 1.12, push]]}',
        '',
      ].join('\n'),
    );

    const result = await readOldCut(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.edit.segments[0]?.shots).toEqual([
      { at: 1, layout: 'F', zoom: 1 },
      { at: 2.5, layout: 'S', zoom: 1 },
    ]);
    const shotEntries = result.migration.report.filter((entry) => entry.key.includes('.shots['));
    expect(shotEntries).toEqual([
      expect.objectContaining({ file: 'cut.yaml', key: 'segments[0].shots[1]' }),
    ]);
    expect(shotEntries[0]?.reason).toContain("'push'");
  });

  it('overrides a differing drift cap and feather, and reports an unknown matte key', async () => {
    const reel = makeReel();
    writeFileSync(
      join(reel, 'edit', 'cut.yaml'),
      [
        'source: footage/EVQK9845.MOV',
        'camera:',
        '  drift_rate: 0.005',
        '  drift_cap: 0.05',
        'matte:',
        '  erode_px: 2',
        '  feather_px: 2.5',
        '  model: rvm',
        'segments:',
        '  - {id: L01, in: 1, out: 2}',
        '',
      ].join('\n'),
    );

    const result = await readOldCut(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.edit.overrides).toEqual({
      camera: { drift: { cap: 0.05 } },
      matte: { feather_px: 2.5 },
    });
    const keys = result.migration.report.map((entry) => entry.key);
    expect(keys.filter((key) => key.startsWith('matte.'))).toEqual(['matte.model']);
    expect(keys.filter((key) => key.startsWith('camera.'))).toEqual([]);
  });
});

describe('readOldTakes (P4.10)', () => {
  it('turns saved picks into explicit assignments and reports unmapped settings', async () => {
    const reel = makeReel();
    writeFileSync(
      join(reel, 'edit', 'takes.yaml'),
      [
        'title: Reel 10',
        'port: 8774',
        'handles: 0.4',
        'lines:',
        '  - id: "1"',
        '    script: first',
        '    takes:',
        '      - {start: 17.08, end: 22.26}',
        '      - {start: 47.13, end: 52.60, pick: true}',
        '  - id: "2"',
        '    script: second',
        '    takes:',
        '      - {start: 57.16, end: 62.43, pick: true}',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(reel, 'edit', 'choices.json'),
      JSON.stringify({
        lines: {
          '1': { choice: 'take', take: 2, start: 47.14, end: 52.6, note: '' },
          '2': { choice: 'take', take: 1, start: 57.16, end: 62.43, note: '' },
        },
      }),
    );

    const result = await readOldTakes(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.title).toBe('Reel 10');
    expect(result.migration.assignments).toEqual([
      { line: '1', take: 2, start: 47.14, end: 52.6 },
      { line: '2', take: 1, start: 57.16, end: 62.43 },
    ]);
    expect(result.migration.report.map((entry) => entry.key)).toEqual(
      expect.arrayContaining(['port', 'handles']),
    );
  });

  it('reports dropped script text, source, transcript and the optional flag', async () => {
    const reel = makeReel();
    writeFileSync(
      join(reel, 'edit', 'takes.yaml'),
      [
        'source: footage/EVQK9845.MOV',
        'transcript: transcripts/EVQK9845-aligned.json',
        'questions:',
        '  - {id: landing, text: keep both}',
        'lines:',
        '  - id: "1"',
        '    script: first line',
        '    optional: true',
        '    takes:',
        '      - {start: 17.08, end: 22.26, pick: true}',
        '',
      ].join('\n'),
    );

    const result = await readOldTakes(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const keys = result.migration.report.map((entry) => entry.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'source',
        'transcript',
        'questions',
        'lines.1.script',
        'lines.1.optional',
        'lines',
      ]),
    );
  });

  it('reports malformed choices.json as a CR-E3701 input finding', async () => {
    const reel = makeReel();
    writeFileSync(
      join(reel, 'edit', 'takes.yaml'),
      [
        'lines:',
        '  - id: "1"',
        '    script: first',
        '    takes:',
        '      - {start: 17.08, end: 22.26, pick: true}',
        '',
      ].join('\n'),
    );
    writeFileSync(join(reel, 'edit', 'choices.json'), '{ not json');

    const result = await readOldTakes(reel);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.findings.map((item) => item.code)).toEqual(['CR-E3701']);
  });

  it('falls back to the pick flag and reports a choice outside every take', async () => {
    const reel = makeReel();
    writeFileSync(
      join(reel, 'edit', 'takes.yaml'),
      [
        'lines:',
        '  - id: "1"',
        '    script: first',
        '    takes:',
        '      - {start: 17.08, end: 22.26, pick: true}',
        '  - id: "2"',
        '    script: second',
        '    takes:',
        '      - {start: 57.16, end: 62.43}',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(reel, 'edit', 'choices.json'),
      JSON.stringify({
        lines: { '2': { choice: 'take', take: 1, start: 80, end: 90, note: '' } },
      }),
    );

    const result = await readOldTakes(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.assignments).toEqual([
      { line: '1', take: 1, start: 17.08, end: 22.26 },
    ]);
    expect(result.migration.report.some((entry) => entry.key === 'lines.2')).toBe(true);
  });

  it('reads takes.yaml from the given folder when it has no edit folder copy', async () => {
    const reel = makeReel();
    writeFileSync(join(reel, 'takes.yaml'), TAKES_TWO_LINES);

    const result = await readOldTakes(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.assignments).toEqual([
      { line: '1', take: 2, start: 47.13, end: 52.6 },
      { line: '2', take: 1, start: 57.16, end: 62.43 },
    ]);
  });

  it('returns a file-IO finding when takes.yaml is missing', async () => {
    const reel = makeReel();

    const result = await readOldTakes(reel);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.findings.map((item) => item.code)).toEqual(['CR-E8004']);
    expect(result.findings[0]?.location?.file).toBe(join(reel, 'takes.yaml'));
  });

  it('returns the schema finding when takes.yaml has no lines', async () => {
    const reel = makeReel();
    writeFileSync(join(reel, 'edit', 'takes.yaml'), ['title: Reel 10', ''].join('\n'));

    const result = await readOldTakes(reel);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.findings.length).toBeGreaterThan(0);
    expect(result.findings[0]?.location?.file).toBe('takes.yaml');
  });

  it('returns a file-IO finding when choices.json exists but cannot be read', async () => {
    const reel = makeReel();
    writeFileSync(join(reel, 'edit', 'takes.yaml'), TAKES_TWO_LINES);
    // A folder named choices.json is present, so it is not "missing".
    mkdirSync(join(reel, 'edit', 'choices.json'));

    const result = await readOldTakes(reel);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.findings.map((item) => item.code)).toEqual(['CR-E8004']);
  });

  it('reports choices.json with the wrong shape as a CR-E3701 input finding', async () => {
    const reel = makeReel();
    writeFileSync(join(reel, 'edit', 'takes.yaml'), TAKES_TWO_LINES);
    writeFileSync(join(reel, 'edit', 'choices.json'), JSON.stringify({ lines: ['take'] }));

    const result = await readOldTakes(reel);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.findings.map((item) => item.code)).toEqual(['CR-E3701']);
    expect(result.findings[0]?.data).toHaveProperty('issues');
  });

  it('matches a saved pick by range when its take number points at another take', async () => {
    const reel = makeReel();
    writeFileSync(join(reel, 'edit', 'takes.yaml'), TAKES_TWO_LINES);
    writeFileSync(
      join(reel, 'edit', 'choices.json'),
      JSON.stringify({
        lines: {
          // Take 1 of line 1 is 17.08-22.26; the range names take 2.
          '1': { choice: 'take', take: 1, start: 47.1, end: 52.65 },
          // No take number at all: the range alone decides.
          '2': { choice: 'take', start: 57.2, end: 62.4 },
        },
      }),
    );

    const result = await readOldTakes(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.assignments).toEqual([
      { line: '1', take: 2, start: 47.1, end: 52.65 },
      { line: '2', take: 1, start: 57.2, end: 62.4 },
    ]);
  });

  it('reports a saved pick with no range and a non-take choice, leaving both lines out', async () => {
    const reel = makeReel();
    writeFileSync(join(reel, 'edit', 'takes.yaml'), TAKES_TWO_LINES);
    writeFileSync(
      join(reel, 'edit', 'choices.json'),
      JSON.stringify({
        lines: {
          '1': { choice: 'take', take: 2 },
          '2': { choice: 'skip', note: 'cut this line' },
        },
      }),
    );

    const result = await readOldTakes(reel);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.migration.assignments).toEqual([]);
    const lineEntries = result.migration.report.filter(
      (entry) => entry.file === 'choices.json' && entry.key.startsWith('lines.'),
    );
    expect(lineEntries.map((entry) => entry.key)).toEqual(['lines.1', 'lines.2']);
    expect(lineEntries[0]?.reason).toContain('no time range');
    expect(lineEntries[1]?.reason).toContain("'skip'");
  });
});
