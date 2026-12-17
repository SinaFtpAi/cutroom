import { execFileSync } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentSandbox, SandboxBundleContents } from '../src/sandbox/index.js';
import {
  checkAgentOutput,
  createSandbox,
  disposeSandbox,
  readContainedSandboxFile,
} from '../src/sandbox/index.js';

const hooks = vi.hoisted(() => ({
  openPath: '',
  requireNonBlock: false,
  beforeOpen: undefined as (() => Promise<void>) | undefined,
  lstatPath: '',
  afterLstat: undefined as (() => Promise<void>) | undefined,
  failUnlinkInDispose: false,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const result = await actual.lstat(...args);
      if (typeof args[0] === 'string' && args[0] === hooks.lstatPath) {
        const hook = hooks.afterLstat;
        hooks.afterLstat = undefined;
        if (hook !== undefined) {
          await hook();
        }
      }
      return result;
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const [targetPath, flags] = args;
      if (typeof targetPath === 'string' && targetPath === hooks.openPath) {
        const hook = hooks.beforeOpen;
        hooks.beforeOpen = undefined;
        if (hook !== undefined) {
          await hook();
        }
        if (hooks.requireNonBlock) {
          const flagNumber = typeof flags === 'number' ? flags : 0;
          if ((flagNumber & constants.O_NONBLOCK) === 0) {
            throw new Error('would block opening a substituted FIFO without O_NONBLOCK');
          }
        }
      }
      return actual.open(...args);
    },
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      const [targetPath] = args;
      if (
        hooks.failUnlinkInDispose &&
        typeof targetPath === 'string' &&
        targetPath.startsWith('/proc/self/fd/')
      ) {
        hooks.failUnlinkInDispose = false;
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return actual.unlink(...args);
    },
  };
});

/**
 * Bundle contents for the containment tests.
 *
 * @returns Valid minimal bundle contents.
 */
function bundleContents(): SandboxBundleContents {
  return {
    skillText: '# Skill\n',
    playbookText: '# Playbook\n',
    presetText: 'format: reel\n',
    examples: [],
    stills: [],
    notes: [],
    findings: [],
  };
}

describe('sandbox containment at open time (P12.03)', () => {
  const scratchDirs: string[] = [];

  afterEach(async () => {
    hooks.openPath = '';
    hooks.requireNonBlock = false;
    hooks.beforeOpen = undefined;
    hooks.lstatPath = '';
    hooks.afterLstat = undefined;
    hooks.failUnlinkInDispose = false;
    for (const dir of scratchDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses an ancestor swap after path checks even when the outside file shares the inode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cutwright-contained-root-'));
    const outside = await mkdtemp(join(tmpdir(), 'cutwright-contained-outside-'));
    scratchDirs.push(root, outside);
    await mkdir(join(root, 'sub'));
    const target = join(root, 'sub', 'file.txt');
    await writeFile(target, 'inside\n', 'utf8');
    await link(target, join(outside, 'file.txt'));
    hooks.openPath = target;
    hooks.beforeOpen = async () => {
      await rename(join(root, 'sub'), join(root, 'sub-old'));
      await symlink(outside, join(root, 'sub'));
    };
    await expect(readContainedSandboxFile(root, target)).rejects.toMatchObject({
      finding: { code: 'CR-E1104' },
    });
  });

  it('does not block on a FIFO substituted between lstat and open', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cutwright-contained-fifo-'));
    scratchDirs.push(root);
    const target = join(root, 'file.yaml');
    await writeFile(target, 'title: Inside\n', 'utf8');
    hooks.openPath = target;
    hooks.requireNonBlock = true;
    hooks.beforeOpen = async () => {
      await rm(target);
      execFileSync('mkfifo', [target]);
    };
    await expect(readContainedSandboxFile(root, target)).rejects.toMatchObject({
      finding: { code: 'CR-E1104' },
    });
  });

  it('never deletes a replacement directory planted after dispose opens its lstat', async () => {
    const source = await mkdtemp(join(tmpdir(), 'cutwright-contained-source-'));
    scratchDirs.push(source);
    await writeFile(join(source, 'edit.yaml'), 'version: 1\ntitle: Demo\n', 'utf8');
    const sandbox: AgentSandbox = await createSandbox({
      sourceEditDir: source,
      contents: bundleContents(),
    });
    const backup = `${sandbox.dir}-original`;
    scratchDirs.push(sandbox.dir, backup);
    hooks.lstatPath = sandbox.dir;
    hooks.openPath = sandbox.dir;
    const replace = async (): Promise<void> => {
      await rename(sandbox.dir, backup);
      await mkdir(sandbox.dir);
      await writeFile(join(sandbox.dir, 'marker.txt'), 'keep\n', 'utf8');
    };
    hooks.afterLstat = replace;
    hooks.beforeOpen = replace;
    await expect(disposeSandbox(sandbox)).rejects.toBeInstanceOf(CutwrightError);
    expect(existsSync(join(sandbox.dir, 'marker.txt'))).toBe(true);
  });

  it('reports a file that disappears between the output-check scan and read as CR-E1104', async () => {
    const source = await mkdtemp(join(tmpdir(), 'cutwright-contained-source-'));
    scratchDirs.push(source);
    await writeFile(join(source, 'edit.yaml'), 'version: 1\ntitle: Demo\n', 'utf8');
    const sandbox = await createSandbox({ sourceEditDir: source, contents: bundleContents() });
    scratchDirs.push(sandbox.dir);
    await writeFile(join(sandbox.dir, 'edit.yaml'), 'version: 1\ntitle: Changed\n', 'utf8');
    hooks.lstatPath = join(sandbox.dir, 'edit.yaml');
    hooks.afterLstat = async () => {
      await rm(join(sandbox.dir, 'edit.yaml'));
    };
    const verdict = await checkAgentOutput({
      sandbox,
      result: {
        outcome: 'changed',
        changedFiles: ['edit.yaml'],
        summary: 'Changed the title.',
        reportEvents: [],
      },
      runId: 'run-1',
      editId: 'edit-1',
      lintSandbox: () => Promise.resolve([]),
      storeEditVersion: () => Promise.resolve('version-1'),
    });
    expect(verdict).toMatchObject({
      status: 'lint-failed',
      findings: [{ code: 'CR-E1104' }],
    });
  });

  it('wraps a dispose filesystem failure in a CutwrightError', async () => {
    const source = await mkdtemp(join(tmpdir(), 'cutwright-contained-source-'));
    scratchDirs.push(source);
    await writeFile(join(source, 'edit.yaml'), 'version: 1\ntitle: Demo\n', 'utf8');
    const sandbox = await createSandbox({ sourceEditDir: source, contents: bundleContents() });
    scratchDirs.push(sandbox.dir);
    hooks.failUnlinkInDispose = true;
    await expect(disposeSandbox(sandbox)).rejects.toMatchObject({
      finding: { code: 'CR-E1104' },
    });
    expect(existsSync(join(sandbox.dir, 'edit.yaml'))).toBe(true);
  });

  it('still disposes a normal sandbox through its opened directory handle', async () => {
    const source = await mkdtemp(join(tmpdir(), 'cutwright-contained-source-'));
    scratchDirs.push(source);
    await writeFile(join(source, 'edit.yaml'), 'version: 1\ntitle: Demo\n', 'utf8');
    const sandbox = await createSandbox({ sourceEditDir: source, contents: bundleContents() });
    scratchDirs.push(sandbox.dir);
    await disposeSandbox(sandbox);
    const missing = await lstat(sandbox.dir).catch(() => undefined);
    expect(missing).toBeUndefined();
  });
});
