import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PARITY_DIR, REPO_ROOT } from './support.js';

/**
 * The generated parity documentation stays in sync with the suite
 * manifest and covers every HyperFrames row that plan/parity.md marks
 * **suite**, so removing a suite row cannot leave documentation and
 * tests out of step.
 */

function suiteCapabilitiesFromLedger(): string[] {
  const ledger = readFileSync(join(REPO_ROOT, 'plan/parity.md'), 'utf8');
  const hyperframes = ledger.slice(
    ledger.indexOf('## HyperFrames'),
    ledger.indexOf("## The old Studio repo's tools"),
  );
  const capabilities: string[] = [];
  for (const line of hyperframes.split('\n')) {
    if (!line.startsWith('|') || !/\|\s*suite\b/u.test(line)) {
      continue;
    }
    const firstCell = line.split('|')[1]?.trim() ?? '';
    if (firstCell !== '' && !firstCell.startsWith('Capability') && !firstCell.startsWith('---')) {
      capabilities.push(firstCell);
    }
  }
  return capabilities;
}

describe('hyperframes parity: documentation', () => {
  it('keeps docs/parity.md generated from the suite manifest', () => {
    const result = spawnSync(process.execPath, [join(PARITY_DIR, 'generate-docs.mjs'), '--check'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  });

  it('lists every suite row of plan/parity.md in the suite manifest', () => {
    const manifestText = readFileSync(join(PARITY_DIR, 'suite.json'), 'utf8');
    const manifest = JSON.parse(manifestText) as {
      rows: { capability: string }[];
    };
    const listed = new Set(manifest.rows.map((row) => row.capability));
    for (const capability of suiteCapabilitiesFromLedger()) {
      expect(listed.has(capability), `suite manifest covers ${capability}`).toBe(true);
    }
    expect(listed.has('`telemetry`, `feedback`, `events` (off in Cutwright)')).toBe(true);
    const docs = readFileSync(join(REPO_ROOT, 'docs/parity.md'), 'utf8');
    expect(docs).not.toContain('/home/');
    expect(docs).toContain('HYPERFRAMES_NO_TELEMETRY');
  });
});
