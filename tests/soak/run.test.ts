import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { renderSoakMarkdown, runLocalSoak } from './index.js';

/**
 * Entry point for running the local accelerated P14.04 soak. When
 * `CUTWRIGHT_SOAK_REPORT` names a path, the rendered review markdown is
 * written there; without it the test only asserts all row S checks pass.
 */
describe('soak report runner', () => {
  it('runs the local soak and optionally writes the review markdown', async () => {
    const report = await runLocalSoak();
    expect(report.passed, JSON.stringify(report.checks, null, 2)).toBe(true);
    const target = process.env.CUTWRIGHT_SOAK_REPORT;
    if (target !== undefined && target !== '') {
      await writeFile(resolve(target), renderSoakMarkdown(report), 'utf8');
    }
  }, 120_000);
});
