import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { loadYaml } from '@cutwright/schema';
import { afterEach, describe, expect, it } from 'vitest';

import { migrateCommand } from '../src/commands/migrate.js';
import { lintCommand } from '../src/commands/lint.js';
import type { CommandContext } from '../src/render.js';
import {
  asArray,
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
  const dir = makeTempDir('cutwright-migrate-cli-');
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

describe('cutwright migrate (P4.10)', () => {
  it('writes edit.yaml at the edit root and a migration report the lint gate accepts', async () => {
    const dir = makeFixture();
    const context: CommandContext = { cwd: dir, env: {}, repoRoot };

    // The fixture edit.yaml already exists, so the overwrite needs --force (audit #5b m1).
    const outcome = await migrateCommand(
      { path: 'edit', preset: 'demo/reel', force: true },
      context,
    );

    expect(outcome.findings).toEqual([]);
    const result = asRecord(outcome.result, 'result');
    expect(result.segments).toBe(1);
    // Architecture 3.3 freezes edit.yaml at the edit root and generated
    // files, such as choices.json, under edit/.
    expect(pathExists(join(dir, 'edit.yaml'))).toBe(true);
    expect(pathExists(join(dir, 'edit', 'migration-report.json'))).toBe(true);
    expect(pathExists(join(dir, 'edit', 'edit.yaml'))).toBe(false);
    const editYaml = readTextFile(join(dir, 'edit.yaml'));
    expect(editYaml).toContain('preset: demo/reel');
    expect(editYaml).toContain('choices: edit/choices.json');

    const lint = lintCommand({ path: dir }, context);
    expect(lint.findings).toEqual([]);
  });

  it('migrates a reel folder beside its footage so sources resolve from edit.yaml', async () => {
    const dir = makeTempDir('cutwright-migrate-cli-');
    tempDirs.push(dir);
    writeWorkspaceFixture(dir);
    const reel = join(dir, 'reel');
    writeTextFile(join(reel, 'footage', 'EVQK9845.MOV'), '');
    writeTextFile(
      join(reel, 'edit', 'cut.yaml'),
      [
        'source: footage/EVQK9845.MOV',
        'camera:',
        '  drift_rate: 0.005',
        'segments:',
        '  - {id: L01, in: 47.06, out: 52.80}',
        '',
      ].join('\n'),
    );
    writeTextFile(
      join(reel, 'edit', 'takes.yaml'),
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
    const context: CommandContext = { cwd: dir, env: {}, repoRoot };

    const outcome = await migrateCommand({ path: 'reel', preset: 'demo/reel' }, context);

    expect(outcome.findings).toEqual([]);
    expect(pathExists(join(reel, 'edit.yaml'))).toBe(true);
    expect(pathExists(join(reel, 'edit', 'migration-report.json'))).toBe(true);
    const loaded = loadYaml(readTextFile(join(reel, 'edit.yaml')), {
      file: 'edit.yaml',
      envAllowedKeyPaths: [],
    });
    expect(loaded.findings).toEqual([]);
    const edit = asRecord(loaded.data, 'edit');
    const sources = asArray(edit.sources, 'sources');
    const sourcePath = asRecord(sources[0], 'source').path;
    expect(sourcePath).toBe('footage/EVQK9845.MOV');
    expect(pathExists(join(reel, String(sourcePath)))).toBe(true);
    expect(edit.choices).toBeUndefined();
    expect(edit.title).toBe('Reel 10');

    const lint = lintCommand({ path: reel }, context);
    expect(lint.findings).toEqual([]);
  });

  it('refuses to overwrite an existing edit.yaml without --force (audit #5b m1)', async () => {
    const dir = makeFixture();
    const context: CommandContext = { cwd: dir, env: {}, repoRoot };
    writeTextFile(
      join(dir, 'edit.yaml'),
      'version: 1\nkind: reel\npreset: demo/reel\ntitle: Mine\n',
    );

    const refused = await migrateCommand({ path: 'edit', preset: 'demo/reel' }, context);
    expect(refused.findings[0]?.code).toBe('CR-E8003');
    expect(readTextFile(join(dir, 'edit.yaml'))).toContain('title: Mine');

    const forced = await migrateCommand(
      { path: 'edit', preset: 'demo/reel', force: true },
      context,
    );
    expect(forced.findings).toEqual([]);
    expect(readTextFile(join(dir, 'edit.yaml'))).toContain('preset: demo/reel');
  });

  it('refuses a mixed layout instead of splitting cut and takes across folders (audit #5b m3)', async () => {
    const dir = makeFixture();
    const context: CommandContext = { cwd: dir, env: {}, repoRoot };
    // Move the cut to the reel root while takes stay in edit/: the
    // pinned source folder is the root, so takes.yaml is missing there.
    writeTextFile(join(dir, 'cut.yaml'), readTextFile(join(dir, 'edit', 'cut.yaml')));

    const before = readTextFile(join(dir, 'edit.yaml'));
    const outcome = await migrateCommand({ path: '.', preset: 'demo/reel' }, context);

    expect(outcome.findings[0]?.code).toBe('CR-E8004');
    // The readers refuse before any write, so the fixture edit is untouched.
    expect(readTextFile(join(dir, 'edit.yaml'))).toBe(before);
  });

  it('removes the report and temp file when the edit write fails (audit #5b m2)', async () => {
    const dir = makeFixture();
    const context: CommandContext = { cwd: dir, env: {}, repoRoot };
    // A folder named edit.yaml makes the atomic rename fail after the
    // report was written; both must roll back, temp included.
    rmSync(join(dir, 'edit.yaml'));
    mkdirSync(join(dir, 'edit.yaml'));

    const outcome = await migrateCommand(
      { path: 'edit', preset: 'demo/reel', force: true },
      context,
    );

    expect(outcome.findings[0]?.code).toBe('CR-E8004');
    expect(pathExists(join(dir, 'edit', 'migration-report.json'))).toBe(false);
    const leftovers = readdirSync(dir).filter((name) => name.includes('.tmp-'));
    expect(leftovers).toEqual([]);
  });

  it('migrates captions, sound and scene cues and drops scenes outside the chosen cut', async () => {
    const dir = makeTempDir('cutwright-migrate-cli-');
    tempDirs.push(dir);
    writeWorkspaceFixture(dir);
    writeTextFile(
      join(dir, 'edit', 'cut.yaml'),
      [
        'source: footage/EVQK9845.MOV',
        'segments:',
        '  - {id: L01, in: 47.06, out: 52.80}',
        '  - {id: L04, in: 57.08, out: 62.58}',
        '',
      ].join('\n'),
    );
    writeTextFile(
      join(dir, 'edit', 'takes.yaml'),
      [
        'title: Reel 15',
        'lines:',
        '  - id: "1"',
        '    script: first',
        '    takes:',
        '      - {start: 47.06, end: 52.8, pick: true}',
        '',
      ].join('\n'),
    );
    writeTextFile(
      join(dir, 'edit', 'captions.yaml'),
      ['L01:', '  - [1, "سلام", []]', ''].join('\n'),
    );
    writeTextFile(
      join(dir, 'edit', 'sfx-src.yaml'),
      [
        'bed:',
        '  file: audio/music/bed.wav',
        'cues:',
        '  - {name: hit, file: sfx/pro_impact-short.wav, rel_db: -18, at_src: [47.2]}',
        '',
      ].join('\n'),
    );
    writeTextFile(
      join(dir, 'edit', 'timeline.json'),
      JSON.stringify({
        fps: 30,
        segments: [
          { id: 'L01', f0: 0, f1: 90 },
          { id: 'L04', f0: 120, f1: 240 },
          { id: 'X99', f0: 300, f1: 360 },
        ],
      }),
    );
    writeTextFile(
      join(dir, 'stage', 'scenes.js'),
      [
        'S.L01 = (ctx, f) => {',
        '  const hit = f >= A.l1_20;',
        '};',
        'S.L04 = (ctx, f) => drawRpsCompare(ctx, f, 0, A.l4_70, A.l4_1400);',
        'S.X99 = (ctx, f) => {',
        '  ctx.fillRect(0, 0, 1, 1);',
        '};',
        '',
      ].join('\n'),
    );
    const context: CommandContext = { cwd: dir, env: {}, repoRoot };

    const outcome = await migrateCommand(
      { path: 'edit', preset: 'demo/reel', force: true },
      context,
    );

    expect(outcome.findings).toEqual([]);
    const loaded = loadYaml(readTextFile(join(dir, 'edit.yaml')), {
      file: 'edit.yaml',
      envAllowedKeyPaths: [],
    });
    expect(loaded.findings).toEqual([]);
    const edit = asRecord(loaded.data, 'edit');
    expect(asRecord(edit.captions, 'captions').overrides).toEqual({ L01: [[1, 'سلام']] });
    expect(edit.sound).toEqual({
      bed: { path: 'audio/music/bed.wav' },
      sfx: [{ at: { seconds: 47.2 }, sound: 'pro_impact-short', gain_db: -18 }],
    });
    const cues = asArray(edit.cues, 'cues');
    expect(cues).toHaveLength(6);
    expect(cues[0]).toEqual({
      block: 'series/server',
      at: { segment: 'L01' },
      layer: 'back',
      vars: { state: 'ok', x: 215, y: 385, scale_pct: 86 },
    });
    const report = JSON.parse(readTextFile(join(dir, 'edit', 'migration-report.json'))) as {
      unmapped: { key: string; reason?: string; code?: string; frames?: number[] }[];
    };
    expect(report.unmapped).toContainEqual(
      expect.objectContaining({
        key: 'X99',
        reason:
          'Legacy placement belongs to a segment outside the chosen cut; its cues were dropped.',
      }),
    );
    expect(report.unmapped.find((entry) => entry.key === 'X99')?.code).toBeUndefined();
    const lint = lintCommand({ path: dir }, context);
    expect(lint.findings).toEqual([]);
  });

  it('returns a path finding for a missing old folder', async () => {
    const dir = makeTempDir('cutwright-migrate-cli-');
    tempDirs.push(dir);

    const outcome = await migrateCommand({ path: 'missing' }, { cwd: dir, env: {}, repoRoot });

    expect(outcome.findings[0]?.code).toBe('CR-E8002');
  });
});
