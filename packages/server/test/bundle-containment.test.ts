import { link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { StationSkillManifest } from '../src/agents/bundle.js';
import { readStationSkillText } from '../src/agents/bundle.js';

const hooks = vi.hoisted(() => ({
  openPath: '',
  beforeOpen: undefined as (() => Promise<void>) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const [targetPath] = args;
      if (typeof targetPath === 'string' && targetPath === hooks.openPath) {
        const hook = hooks.beforeOpen;
        hooks.beforeOpen = undefined;
        if (hook !== undefined) {
          await hook();
        }
      }
      return actual.open(...args);
    },
  };
});

describe('station skill containment at open time (P12.03)', () => {
  const scratchDirs: string[] = [];

  afterEach(async () => {
    hooks.openPath = '';
    hooks.beforeOpen = undefined;
    for (const dir of scratchDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses an ancestor swap after path checks even when the outside file shares the inode', async () => {
    const skillsRoot = await mkdtemp(join(tmpdir(), 'cutwright-skill-root-'));
    const outside = await mkdtemp(join(tmpdir(), 'cutwright-skill-outside-'));
    scratchDirs.push(skillsRoot, outside);
    await mkdir(join(skillsRoot, 'sub'));
    const skillPath = join(skillsRoot, 'sub', 'look.md');
    await writeFile(skillPath, 'SKILL-look\n', 'utf8');
    await link(skillPath, join(outside, 'look.md'));
    hooks.openPath = skillPath;
    hooks.beforeOpen = async () => {
      await rename(join(skillsRoot, 'sub'), join(skillsRoot, 'sub-old'));
      await symlink(outside, join(skillsRoot, 'sub'));
    };
    const manifest = { look: 'sub/look.md' } as StationSkillManifest;
    await expect(readStationSkillText(manifest, 'look', skillsRoot)).rejects.toMatchObject({
      finding: { code: 'CR-E1104' },
    });
  });
});
