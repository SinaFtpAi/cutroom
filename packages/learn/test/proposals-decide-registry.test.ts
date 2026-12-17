import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  PROPOSAL_DECISION_EVALS_CODE,
  PROPOSAL_DECISION_INVALID_CODE,
  PROPOSAL_DECISION_ROLE_CODE,
} from '../src/proposals/decide.js';

/** Repository root resolved from `packages/learn/test/`. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** Every finding code proposal decisions can raise. */
const decisionCodes = [
  PROPOSAL_DECISION_ROLE_CODE,
  PROPOSAL_DECISION_INVALID_CODE,
  PROPOSAL_DECISION_EVALS_CODE,
] as const;

describe('proposal decision finding codes (P13.08)', () => {
  it('registers and documents every code decision errors can raise', () => {
    const findingsDir = join(repoRoot, 'packages', 'core', 'src', 'findings');
    const registry = readdirSync(findingsDir)
      .filter((name) => name.startsWith('registry') && name.endsWith('.ts'))
      .map((name) => readFileSync(join(findingsDir, name), 'utf8'))
      .join('\n');
    const index = readFileSync(join(repoRoot, 'docs', 'findings', 'README.md'), 'utf8');
    for (const code of decisionCodes) {
      expect(registry, code).toContain(`'${code}':`);
      expect(index, code).toContain(code);
      const docsPath = join(repoRoot, 'docs', 'findings', `${code}.md`);
      expect(existsSync(docsPath), code).toBe(true);
      expect(readFileSync(docsPath, 'utf8').trim(), code).not.toBe('');
    }
  });
});
