import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { migrateCommand } from '../src/commands/migrate.js';
import { lintCommand } from '../src/commands/lint.js';
import type { CommandContext } from '../src/render.js';
import {
  asRecord,
  makeTempDir,
  pathExists,
  readTextFile,
  repoRoot,
  removeTempDir,
  writeTextFile,
  writeWorkspaceFixture,
} from './support.js';

const tempDirs: string[] = [];

/**
 * Creates one workspace fixture with an old reel folder beside it.
 *
 * @returns The workspace folder.
 */
function makeFixture(): string {
  const dir = makeTempDir('cutroom-migrate-cli-');
  tempDirs.push(dir);
  writeWorkspaceFixture(dir);
  writeTextFile(
    join(dir, 'edit', 'cut.yaml'),
    [
      'source: footage/EVQK9845.MOV',
      'voice: audio/EVQK9845-clean.wav',
      'fps: 30',
      'camera:',
      '  drift_rate: 0.005',
      'segments:',
      '  - {id: L01, in: 47.06, out: 52.80, shots: [[47.06, S, 1.00]]}',
      '',
    ].join('\n'),
  );
  writeTextFile(
    join(dir, 'edit', 'takes.yaml'),
    [
      'title: Reel 10',
      'lines:',
      '  - id: "1"',
      '    script: first',
      '    takes:',
      '      - {start: 47.06, end: 52.8, pick: true}',
      '',
    ].join('\n'),
  );
  writeTextFile(
    join(dir, 'edit', 'choices.json'),
    JSON.stringify({ lines: { '1': { choice: 'take', take: 1, start: 47.06, end: 52.8 } } }),
  );
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    removeTempDir(dir);
  }
});

describe('cutroom migrate (P4.10)', () => {
  it('writes edit.yaml and a migration report the lint gate accepts', async () => {
    const dir = makeFixture();
    const context: CommandContext = { cwd: dir, env: {}, repoRoot };

    const outcome = await migrateCommand({ path: 'edit', preset: 'sina/reel' }, context);

    expect(outcome.findings).toEqual([]);
    const result = asRecord(outcome.result, 'result');
    expect(result.segments).toBe(1);
    expect(pathExists(join(dir, 'edit', 'edit.yaml'))).toBe(true);
    expect(pathExists(join(dir, 'edit', 'migration-report.json'))).toBe(true);
    const editYaml = readTextFile(join(dir, 'edit', 'edit.yaml'));
    expect(editYaml).toContain('preset: sina/reel');
    expect(editYaml).toContain('choices');

    const lint = lintCommand({ path: join(dir, 'edit', 'edit.yaml') }, context);
    expect(lint.findings).toEqual([]);
  });

  it('returns a path finding for a missing old folder', async () => {
    const dir = makeTempDir('cutroom-migrate-cli-');
    tempDirs.push(dir);

    const outcome = await migrateCommand({ path: 'missing' }, { cwd: dir, env: {}, repoRoot });

    expect(outcome.findings[0]?.code).toBe('CR-E8002');
  });
});
