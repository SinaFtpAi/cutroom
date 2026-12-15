import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { appendRule } from '../src/proposals/playbook-edit.js';

/** One playbook-heading contract case shared with the server bundle tests. */
interface PlaybookHeadingCase {
  name: string;
  station: string;
  playbook: string;
  rule: string;
  edited: string;
  bundleContains: string[];
  bundleExcludes: string[];
}

/** Shared fixture path resolved from this test file to the repo root. */
const FIXTURE_URL = new URL(
  '../../../tests/fixtures/proposals/playbook-headings.json',
  import.meta.url,
);

/**
 * Reads the shared playbook-heading fixture.
 *
 * @returns The fixture cases.
 */
function readCases(): PlaybookHeadingCase[] {
  const parsed: unknown = JSON.parse(readFileSync(FIXTURE_URL, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('playbook-headings.json must be an object.');
  }
  const cases = (parsed as { cases?: unknown }).cases;
  if (!Array.isArray(cases)) {
    throw new Error('playbook-headings.json must carry a cases array.');
  }
  return cases as PlaybookHeadingCase[];
}

describe('playbook heading contract (P13.08)', () => {
  it.each(readCases().map((entry) => [entry.name, entry] as const))(
    'edits the exact heading case for %s',
    (_name, entry) => {
      expect(appendRule(entry.playbook, entry.station, entry.rule)).toBe(entry.edited);
    },
  );

  it('appends a global rule at the end and a bullet already prefixed once', () => {
    expect(appendRule('', undefined, 'Never put words on cards.')).toBe(
      '- Never put words on cards.\n',
    );
    expect(appendRule('# Playbook\n', undefined, '- Already a bullet.')).toBe(
      '# Playbook\n- Already a bullet.\n',
    );
  });

  it('matches trailing heading hashes and inserts inside the exact section only', () => {
    const playbook = '# Playbook\n\n## captions ##\n- Keep lines short.\n\n## final\n- Done.\n';
    const edited = appendRule(playbook, 'captions', 'Highlight numbers in red.');
    expect(edited).toBe(
      '# Playbook\n\n## captions ##\n- Keep lines short.\n- Highlight numbers in red.\n\n## final\n- Done.\n',
    );
    expect(edited).not.toContain('## Captions');
  });

  it('normalises CRLF line endings before appending', () => {
    const playbook = '# Playbook\r\n\r\n## captions\r\n- Keep lines short.\r\n';
    expect(appendRule(playbook, 'captions', 'New rule.')).toBe(
      '# Playbook\n\n## captions\n- Keep lines short.\n- New rule.\n',
    );
  });
});
