import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/** Repository root, resolved from this test file (`packages/learn/test/`). */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

describe('learning skill (P13.05)', () => {
  it('ships the generic learning skill with evidence and rejected-proposal rules', () => {
    const skillPath = join(repoRoot, 'skills', 'cutwright-learn', 'SKILL.md');
    const text = readFileSync(skillPath, 'utf8');
    expect(text).toMatch(/^---\nname: cutwright-learn\n/u);
    expect(text).toContain('Done when');
    expect(text).toContain('evidenceEventIds');
    expect(text).toContain('rejected');
    expect(text).toContain('engine-issue');
    expect(text).toContain('never');
    expect(text).not.toMatch(/[\u2013\u2014]/u);
  });
});
