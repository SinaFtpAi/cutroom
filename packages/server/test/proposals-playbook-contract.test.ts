import { readFileSync } from 'node:fs';

import { STATION_NAMES } from '@cutwright/schema';
import type { StationName } from '@cutwright/schema';
import { describe, expect, it } from 'vitest';

import { buildStationBundleContents, playbookSectionFor } from '../src/agents/bundle.js';

/** One playbook-heading contract case shared with the learn tests. */
interface PlaybookHeadingCase {
  name: string;
  station: string;
  playbook: string;
  rule: string;
  edited: string;
  bundleContains: string[];
  bundleExcludes: string[];
}

/** Path of the shared heading contract fixture, resolved from this test file. */
const FIXTURE_URL = new URL(
  '../../../tests/fixtures/proposals/playbook-headings.json',
  import.meta.url,
);

/**
 * Reads the shared heading fixture from disk.
 *
 * @returns The fixture cases.
 */
function readCases(): PlaybookHeadingCase[] {
  const parsed: unknown = JSON.parse(readFileSync(FIXTURE_URL, 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !Array.isArray((parsed as { cases?: unknown }).cases)
  ) {
    throw new Error('playbook-headings.json must carry a cases array.');
  }
  return (parsed as { cases: PlaybookHeadingCase[] }).cases;
}

/**
 * Narrows a fixture station string against the schema station line.
 *
 * @param station - Station name from the fixture.
 * @returns The same station as a typed StationName.
 */
function stationName(station: string): StationName {
  if (!(STATION_NAMES as readonly string[]).includes(station)) {
    throw new Error(`Unknown fixture station "${station}".`);
  }
  return station as StationName;
}

describe('proposal playbook edits reach the real station bundle (P13.08)', () => {
  it.each(readCases().map((entry) => [entry.name, entry] as const))(
    'extracts the approved rule for %s',
    (_name, entry) => {
      const station = stationName(entry.station);
      const section = playbookSectionFor(entry.edited, station);
      const bundle = buildStationBundleContents({
        station,
        skillText: 'Station skill text.',
        playbookText: entry.edited,
        preset: {},
        findings: [],
      });
      for (const expected of entry.bundleContains) {
        expect(section).toContain(expected);
        expect(bundle.playbookText).toContain(expected);
      }
      for (const absent of entry.bundleExcludes) {
        expect(section).not.toContain(absent);
        expect(bundle.playbookText).not.toContain(absent);
      }
    },
  );
});
