import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutwrightError } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { STATION_NAMES } from '@cutwright/schema';
import type { Note, StationName } from '@cutwright/schema';
import { describe, expect, it } from 'vitest';

import {
  BUNDLE_MAX_FINDINGS,
  BUNDLE_MAX_PART_BYTES,
  BUNDLE_MAX_TOTAL_BYTES,
  buildStationBundleContents,
  parseStationSkillManifest,
  playbookSectionFor,
  readStationSkillText,
} from '../src/agents/bundle.js';
import type { StationSkillManifest } from '../src/agents/bundle.js';

/** Fixture skills folder beside the repository root. */
const fixturesDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'tests',
  'fixtures',
  'agents',
);

/** Folder holding the seven fixture station skill files. */
const skillsDir = join(fixturesDir, 'station-skills');

/** Path of the fixture skill manifest. */
const manifestPath = join(fixturesDir, 'station-skill-manifest.yaml');

/**
 * One playbook with a section per station, each carrying a unique
 * marker so a bundle test can prove no other station section leaked in.
 *
 * @returns The full fixture playbook text.
 */
function fullPlaybook(): string {
  return [
    '# Format playbook',
    '',
    ...STATION_NAMES.map((station) => `## ${station}\n\nPLAYBOOK-${station} rule.\n`),
  ].join('\n');
}

/**
 * One stored note for the bundle tests.
 *
 * @param overrides - Field overrides for the note under test.
 * @returns A stored range note at frames 120 to 240.
 */
function sampleNote(overrides: Partial<Note> = {}): Note {
  return {
    id: 'note-range',
    stationId: 'station-1',
    authorId: 'user-1',
    scope: 'range',
    startFrame: 120,
    endFrame: 240,
    text: 'Soften the caption.',
    resolvedByVersionId: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

/**
 * Runs one call and returns the finding code of the CutwrightError it
 * threw, so rejection tests can pin the exact code.
 *
 * @param run - Call expected to throw.
 * @returns The thrown finding code.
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
  throw new Error('expected the call to throw');
}

/** One current finding the bundle carries unchanged. */
const SAMPLE_FINDING: Finding = {
  code: 'CR-W2103',
  severity: 'warning',
  message: 'A caption is long.',
  hint: 'Split it.',
};

describe('station bundle (P12.03)', () => {
  it('reads every fixture station skill through the fixture manifest', async () => {
    const manifestText = await readFile(manifestPath, 'utf8');
    const manifest = parseStationSkillManifest(manifestText);
    expect(Object.keys(manifest).sort()).toEqual([...STATION_NAMES].sort());
    for (const station of STATION_NAMES) {
      const skillText = await readStationSkillText(manifest, station, skillsDir);
      expect(skillText).toContain(`SKILL-${station}`);
      for (const other of STATION_NAMES) {
        if (other !== station) {
          expect(skillText).not.toContain(`SKILL-${other}`);
        }
      }
    }
  });

  it('builds exactly the expected parts for every station', async () => {
    const manifestText = await readFile(manifestPath, 'utf8');
    const manifest = parseStationSkillManifest(manifestText);
    const resolvedNote = sampleNote({
      id: 'note-resolved',
      startFrame: 600,
      endFrame: 720,
      resolvedByVersionId: 'version-9',
      createdAt: '2026-12-02T10:00:00.000Z',
    });
    const stationNote = sampleNote({
      id: 'note-station',
      scope: 'station',
      startFrame: undefined,
      endFrame: undefined,
      text: 'Whole station note.',
      createdAt: '2026-12-03T10:00:00.000Z',
    });
    for (const station of STATION_NAMES) {
      const skillText = await readStationSkillText(manifest, station, skillsDir);
      const contents = buildStationBundleContents({
        station,
        skillText,
        playbookText: fullPlaybook(),
        preset: { format: { export: `PRESET-${station}` } },
        examples: [
          { name: 'golden-b.yaml', text: 'title: B\n' },
          { name: 'golden-a.yaml', text: 'title: A\n' },
        ],
        notes: [resolvedNote, stationNote, sampleNote()],
        stills: [
          { name: 'at-resolved.png', data: 'resolved', startFrame: 600, endFrame: 720 },
          { name: 'at-range.png', data: 'range', startFrame: 120, endFrame: 240 },
          { name: 'far.png', data: 'far', startFrame: 1200, endFrame: 1320 },
        ],
        transcriptText: 'Spoken words.\n',
        findings: [SAMPLE_FINDING],
      });
      expect(contents.skillText).toContain(`SKILL-${station}`);
      expect(contents.playbookText).toContain(`PLAYBOOK-${station}`);
      for (const other of STATION_NAMES) {
        if (other !== station) {
          expect(contents.playbookText).not.toContain(`PLAYBOOK-${other}`);
          expect(contents.skillText).not.toContain(`SKILL-${other}`);
        }
      }
      expect(contents.presetText).toContain(`PRESET-${station}`);
      expect(contents.examples.map((example) => example.name)).toEqual([
        'golden-a.yaml',
        'golden-b.yaml',
      ]);
      // Open notes only, oldest first; the resolved note is gone.
      expect(contents.notes.map((note) => note.id)).toEqual(['note-range', 'note-station']);
      // Only the still at an open note range survives.
      expect(contents.stills).toEqual([{ name: 'at-range.png', data: 'range' }]);
      expect(contents.transcriptText).toBe('Spoken words.\n');
      expect(contents.findings).toEqual([SAMPLE_FINDING]);
    }
  });

  it('keeps a still at an open frame note and drops it without one', () => {
    const frameNote = sampleNote({
      id: 'note-frame',
      scope: 'frame',
      startFrame: 150,
      endFrame: undefined,
    });
    const base = {
      station: 'captions' as StationName,
      skillText: 'skill\n',
      playbookText: '# Playbook\n',
      preset: {},
      findings: [],
    };
    const withFrame = buildStationBundleContents({
      ...base,
      notes: [frameNote],
      stills: [{ name: 'frame.png', data: 'bytes', startFrame: 120, endFrame: 240 }],
    });
    expect(withFrame.stills).toEqual([{ name: 'frame.png', data: 'bytes' }]);
    const withoutNote = buildStationBundleContents({
      ...base,
      notes: [],
      stills: [{ name: 'frame.png', data: 'bytes', startFrame: 120, endFrame: 240 }],
    });
    expect(withoutNote.stills).toEqual([]);
    expect(withoutNote.transcriptText).toBeUndefined();
  });

  it('falls back to the whole playbook when the station has no section', () => {
    expect(playbookSectionFor('# Format playbook\n\nAll stations.\n', 'look')).toBe(
      '# Format playbook\n\nAll stations.\n',
    );
  });

  it('extracts one station section with its subheadings', () => {
    const text =
      '# Playbook\n\n## look\n\nWarm grade.\n\n### Skin\n\nProtect faces.\n\n## captions\n\nShort lines.\n';
    expect(playbookSectionFor(text, 'look')).toBe(
      '## look\n\nWarm grade.\n\n### Skin\n\nProtect faces.\n',
    );
    expect(playbookSectionFor(text, 'captions')).toBe('## captions\n\nShort lines.\n');
  });

  it('rejects a manifest with an unknown station key', () => {
    expect(thrownFindingCode(() => parseStationSkillManifest('bogus: bogus.md\n'))).toBe(
      'CR-E1101',
    );
  });

  it('rejects a manifest missing a station skill', () => {
    const partial = STATION_NAMES.filter((station) => station !== 'final')
      .map((station) => `${station}: ${station}.md`)
      .join('\n');
    expect(thrownFindingCode(() => parseStationSkillManifest(partial))).toBe('CR-E1103');
  });

  it('rejects a manifest entry that escapes the skills folder', async () => {
    const manifest = parseStationSkillManifest(
      [
        ...STATION_NAMES.map((station) =>
          station === 'look' ? 'look: ../escape.md' : `${station}: ${station}.md`,
        ),
      ].join('\n'),
    );
    await expect(readStationSkillText(manifest, 'look', skillsDir)).rejects.toMatchObject({
      finding: { code: 'CR-E1104' },
    });
  });

  it('rejects a manifest with broken YAML and a non-object manifest', () => {
    expect(thrownFindingCode(() => parseStationSkillManifest('script: [1,\n'))).toBe('CR-E1105');
    expect(thrownFindingCode(() => parseStationSkillManifest('- script.md\n'))).toBe('CR-E1102');
    expect(thrownFindingCode(() => parseStationSkillManifest('script: 3\n'))).toBe('CR-E1102');
  });

  it('rejects reading a skill the manifest does not name', async () => {
    const partialManifest = { script: 'script.md' } as StationSkillManifest;
    await expect(readStationSkillText(partialManifest, 'final', skillsDir)).rejects.toMatchObject({
      finding: { code: 'CR-E1103' },
    });
  });

  it('rejects a skill file that does not exist', async () => {
    const manifest = parseStationSkillManifest(
      STATION_NAMES.map((station) =>
        station === 'look' ? 'look: missing.md' : `${station}: ${station}.md`,
      ).join('\n'),
    );
    await expect(readStationSkillText(manifest, 'look', skillsDir)).rejects.toMatchObject({
      finding: { code: 'CR-E1103' },
    });
  });

  it('rejects an empty skill text and duplicate example names', () => {
    const base = {
      station: 'captions' as StationName,
      playbookText: '# Playbook\n',
      preset: {},
      findings: [],
    };
    expect(thrownFindingCode(() => buildStationBundleContents({ ...base, skillText: ' ' }))).toBe(
      'CR-E1103',
    );
    expect(
      thrownFindingCode(() =>
        buildStationBundleContents({
          ...base,
          skillText: 'skill\n',
          examples: [
            { name: 'a.yaml', text: 'one\n' },
            { name: 'a.yaml', text: 'two\n' },
          ],
        }),
      ),
    ).toBe('CR-E1104');
  });

  it('does not pull a still for a caption note and adds a trailing newline at EOF', () => {
    const captionNote = sampleNote({ id: 'note-caption', scope: 'caption', ref: 'L01' });
    const contents = buildStationBundleContents({
      station: 'captions',
      skillText: 'skill\n',
      playbookText: '# Playbook\n',
      preset: {},
      notes: [captionNote],
      stills: [{ name: 'frame.png', data: 'bytes', startFrame: 120, endFrame: 240 }],
      findings: [],
    });
    expect(contents.stills).toEqual([]);
    expect(playbookSectionFor('## look\n\nWarm.', 'look')).toBe('## look\n\nWarm.\n');
  });

  it('rejects a still whose end is not after its start', () => {
    expect(
      thrownFindingCode(() =>
        buildStationBundleContents({
          station: 'captions',
          skillText: 'skill\n',
          playbookText: '# Playbook\n',
          preset: {},
          findings: [],
          stills: [{ name: 'bad.png', data: 'bytes', startFrame: 240, endFrame: 240 }],
        }),
      ),
    ).toBe('CR-E1104');
  });

  it('drops non-preset keys at every nesting level and finding data from the agent bundle', () => {
    const contents = buildStationBundleContents({
      station: 'captions',
      skillText: 'skill\n',
      playbookText: '# Playbook\n',
      preset: {
        format: { export: 'reel', nestedSecret: 'do-not-leak' },
        apiSecret: 'do-not-leak',
      },
      findings: [
        {
          code: 'CR-W2103',
          severity: 'warning',
          message: 'A caption is long.',
          hint: 'Split it.',
          data: { hostPath: '/private/host/path' },
        },
      ],
    });
    expect(contents.presetText).toContain('reel');
    expect(contents.presetText).not.toContain('do-not-leak');
    expect(contents.presetText).not.toContain('apiSecret');
    expect(contents.presetText).not.toContain('nestedSecret');
    expect(contents.findings).toEqual([
      {
        code: 'CR-W2103',
        severity: 'warning',
        message: 'A caption is long.',
        hint: 'Split it.',
      },
    ]);
  });

  it('refuses a bundle whose parts exceed the aggregate byte cap even when each part fits', () => {
    const partText = 'x'.repeat(4 * 1024 * 1024);
    const examples = Array.from({ length: 17 }, (_item, index) => ({
      name: `example-${String(index)}.md`,
      text: partText,
    }));
    expect(examples.length * partText.length).toBeGreaterThan(BUNDLE_MAX_TOTAL_BYTES);
    expect(
      thrownFindingCode(() =>
        buildStationBundleContents({
          station: 'captions',
          skillText: 'skill\n',
          playbookText: '# Playbook\n',
          preset: {},
          examples,
          findings: [],
        }),
      ),
    ).toBe('CR-E1104');
  });

  it('refuses a skill symlink that points outside the skills folder', async () => {
    const skillsRoot = await mkdtemp(join(tmpdir(), 'cutwright-bundle-skills-'));
    const outsideFile = join(tmpdir(), `cutwright-bundle-outside-${String(process.pid)}.md`);
    try {
      await writeFile(outsideFile, 'OUTSIDE-SECRET-SKILL\n', 'utf8');
      await symlink(outsideFile, join(skillsRoot, 'look.md'));
      const manifest = { look: 'look.md' } as StationSkillManifest;
      await expect(readStationSkillText(manifest, 'look', skillsRoot)).rejects.toMatchObject({
        finding: { code: 'CR-E1104' },
      });
    } finally {
      await rm(skillsRoot, { recursive: true, force: true });
      await rm(outsideFile, { force: true });
    }
  });

  it('refuses an oversized skill text', () => {
    expect(
      thrownFindingCode(() =>
        buildStationBundleContents({
          station: 'captions',
          skillText: 'x'.repeat(BUNDLE_MAX_PART_BYTES + 1),
          playbookText: '# Playbook\n',
          preset: {},
          findings: [],
        }),
      ),
    ).toBe('CR-E1104');
  });

  it('refuses more findings than the bundle limit allows', () => {
    const findings = Array.from({ length: BUNDLE_MAX_FINDINGS + 1 }, () => SAMPLE_FINDING);
    expect(
      thrownFindingCode(() =>
        buildStationBundleContents({
          station: 'captions',
          skillText: 'skill\n',
          playbookText: '# Playbook\n',
          preset: {},
          findings,
        }),
      ),
    ).toBe('CR-E1104');
  });
});
