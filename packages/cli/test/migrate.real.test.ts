import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { EditSchema, loadYaml } from '@cutroom/schema';

import { migrateCommand } from '../src/commands/migrate.js';
import { lintCommand } from '../src/commands/lint.js';
import type { CommandContext } from '../src/render.js';
import {
  asRecord,
  makeTempDir,
  readTextFile,
  removeTempDir,
  repoRoot,
  writeWorkspaceFixture,
} from './support.js';

const fixturesRoot = process.env.CUTROOM_FIXTURES ?? '/home/sina/projects/studio';

/** Real reels from `plan/testing.md` RW-5 and the phase P4 done-when. */
const REELS = [
  'creators/sina/reels/10-tl-database',
  'creators/sina/reels/11-1110-engineer',
  'creators/sina/reels/12-dont-say-yes',
  'creators/sina/reels/13-52-minutes',
  'creators/sina/reels/14-ram-307-to-8',
  'creators/sina/reels/15-twenty-times-faster',
];

describe('cutroom migrate against real reels 10 to 15 (@real)', () => {
  it.runIf(existsSync(join(fixturesRoot, REELS[0] ?? '', 'edit', 'cut.yaml')))(
    'migrates every reel with zero errors and a clean lint',
    async () => {
      for (const reel of REELS) {
        const sourceEdit = join(fixturesRoot, reel, 'edit');
        const target = makeTempDir('cutroom-migrate-real-');
        try {
          writeWorkspaceFixture(target);
          mkdirSync(join(target, 'edit'), { recursive: true });
          for (const name of [
            'cut.yaml',
            'cut-a.yaml',
            'cut-b.yaml',
            'takes.yaml',
            'choices.json',
          ]) {
            const source = join(sourceEdit, name);
            if (existsSync(source)) {
              copyFileSync(source, join(target, 'edit', name));
            }
          }
          const context: CommandContext = { cwd: target, env: {}, repoRoot };
          const outcome = await migrateCommand(
            { path: 'edit', preset: 'sina/reel', force: true },
            context,
          );
          expect(outcome.findings, reel).toEqual([]);
          const loaded = loadYaml(readTextFile(join(target, 'edit.yaml')), {
            file: 'edit.yaml',
            envAllowedKeyPaths: [],
          });
          expect(loaded.findings, reel).toEqual([]);
          const generated = EditSchema.safeParse(loaded.data);
          expect(generated.success, reel).toBe(true);
          const result = asRecord(outcome.result, 'result');
          expect(Number(result.segments), reel).toBeGreaterThan(0);
          const lint = lintCommand({ path: target }, context);
          expect(lint.findings, reel).toEqual([]);
        } finally {
          removeTempDir(target);
        }
      }
    },
    60_000,
  );
});
