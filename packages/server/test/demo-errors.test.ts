import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutwrightError } from '@cutwright/core';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DEMO_INVALID_CODE,
  DEMO_IO_CODE,
  InMemoryStationStore,
  createServerApp,
  loadDemoSource,
  materializeDemoWorkspace,
  seedDemoInstance,
} from '../src/index.js';
import type { DemoSeedServices, ServerApp, StationRecord } from '../src/index.js';

/** Repository root, derived from this test file location (`packages/server/test/`). */
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
/** Repository demo source folder. */
const demoDir = join(repoRoot, 'demo');
/** Fixed account id used as seed owner in these tests. */
const OWNER_ID = 'demo-owner';
/** Temp folders created by these tests, removed after each one. */
const tempDirs: string[] = [];
/** Apps created by these tests, closed after each one. */
const apps: ServerApp[] = [];

/**
 * Creates a temp folder under the OS temp directory and tracks it for
 * cleanup.
 *
 * @param prefix - Folder name prefix.
 * @returns Absolute temp folder path.
 */
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Copies the repository demo source into a temp folder so a test can
 * break one file without touching the checkout.
 *
 * @param prefix - Temp folder prefix.
 * @returns Absolute path of the copied `demo/` folder.
 */
function copyDemoSource(prefix: string): string {
  const copyDir = join(makeTempDir(prefix), 'demo');
  cpSync(demoDir, copyDir, { recursive: true });
  return copyDir;
}

/**
 * Rewrites one text file inside a copied demo source folder.
 *
 * @param demoRoot - Copied demo folder.
 * @param relativePath - File path relative to the demo folder.
 * @param from - Exact text that must exist in the file.
 * @param to - Replacement text.
 */
function rewriteDemoFile(demoRoot: string, relativePath: string, from: string, to: string): void {
  const path = join(demoRoot, relativePath);
  const text = readFileSync(path, 'utf8');
  expect(text).toContain(from);
  writeFileSync(path, text.replace(from, to), 'utf8');
}

/**
 * Runs one synchronous call and returns the CutwrightError it throws.
 *
 * @param run - Call expected to throw a CutwrightError.
 * @returns The thrown CutwrightError.
 */
function caughtCutwrightError(run: () => unknown): CutwrightError {
  try {
    run();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to throw a CutwrightError');
}

/**
 * Awaits one call and returns the CutwrightError it rejects with.
 *
 * @param run - Call expected to reject with a CutwrightError.
 * @returns The thrown CutwrightError.
 */
async function rejectedCutwrightError(run: () => Promise<unknown>): Promise<CutwrightError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to reject with a CutwrightError');
}

/**
 * Builds one clean server app with its own station store.
 *
 * @returns The app.
 */
function makeCleanApp(): ServerApp {
  const app = createServerApp({ stationStore: new InMemoryStationStore() });
  apps.push(app);
  return app;
}

afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('demo source validation (P11.13)', () => {
  it('rejects two demo edits waiting at the same station with CR-E1104', () => {
    const brokenDemo = copyDemoSource('cutwright-demo-duplicate-station-');
    rewriteDemoFile(brokenDemo, 'projects.yaml', 'station: rough-cut', 'station: script');
    const error = caughtCutwrightError(() => loadDemoSource(brokenDemo));
    expect(error.finding.code).toBe(DEMO_INVALID_CODE);
    expect(error.finding.message).toContain("station 'script'");
  });

  it('rejects a station that is not on the format station line with CR-E1104', () => {
    const brokenDemo = copyDemoSource('cutwright-demo-off-line-');
    rewriteDemoFile(brokenDemo, 'projects.yaml', 'station: captions', 'station: takes');
    const error = caughtCutwrightError(() => loadDemoSource(brokenDemo));
    expect(error.finding.code).toBe(DEMO_INVALID_CODE);
    expect(error.finding.message).toContain('station line');
  });

  it('rejects an edit whose kind differs from its folder with CR-E1104', () => {
    const brokenDemo = copyDemoSource('cutwright-demo-kind-mismatch-');
    rewriteDemoFile(
      brokenDemo,
      join('creators', 'demo-en', 'reels', '01-language-basics', 'edit.yaml'),
      'kind: reel',
      'kind: story',
    );
    const error = caughtCutwrightError(() => loadDemoSource(brokenDemo));
    expect(error.finding.code).toBe(DEMO_INVALID_CODE);
    expect(error.finding.message).toContain('kind');
  });

  it('reports an unreadable demo formats folder as CR-E8004', () => {
    const brokenDemo = copyDemoSource('cutwright-demo-formats-io-');
    const formatsPath = join(brokenDemo, 'formats');
    rmSync(formatsPath, { recursive: true, force: true });
    writeFileSync(formatsPath, 'not a directory', 'utf8');
    const error = caughtCutwrightError(() => loadDemoSource(brokenDemo));
    expect(error.finding.code).toBe(DEMO_IO_CODE);
  });
});

describe('demo workspace failures (P11.13)', () => {
  it('leaves no workspace file or staging folder when ffmpeg is missing, and a retry succeeds', () => {
    const parentDir = makeTempDir('cutwright-demo-ffmpeg-');
    const targetDir = join(parentDir, 'workspace');
    const emptyBinDir = join(parentDir, 'empty-bin');
    mkdirSync(emptyBinDir);
    const originalPath = process.env.PATH;
    process.env.PATH = emptyBinDir;
    try {
      const error = caughtCutwrightError(() =>
        materializeDemoWorkspace({
          demoDir,
          targetDir,
          workspaceName: 'demo-workspace',
          generateFootage: true,
        }),
      );
      expect(error.finding.code).toBe(DEMO_IO_CODE);
    } finally {
      process.env.PATH = originalPath;
    }
    expect(existsSync(join(targetDir, 'cutwright.workspace.yaml'))).toBe(false);
    expect(readdirSync(parentDir).sort()).toEqual(['empty-bin']);
    const materialized = materializeDemoWorkspace({
      demoDir,
      targetDir,
      workspaceName: 'demo-workspace',
      generateFootage: true,
    });
    expect(existsSync(materialized.workspaceFile)).toBe(true);
  }, 30_000);

  it('reports an unreadable demo text file as CR-E8004 without leaving a workspace', () => {
    const brokenDemo = copyDemoSource('cutwright-demo-sources-io-');
    const sourcesPath = join(brokenDemo, 'SOURCES.md');
    rmSync(sourcesPath, { force: true });
    mkdirSync(sourcesPath);
    const targetDir = join(makeTempDir('cutwright-demo-sources-target-'), 'workspace');
    const error = caughtCutwrightError(() =>
      materializeDemoWorkspace({
        demoDir: brokenDemo,
        targetDir,
        workspaceName: 'demo-workspace',
        generateFootage: false,
      }),
    );
    expect(error.finding.code).toBe(DEMO_IO_CODE);
    expect(existsSync(join(targetDir, 'cutwright.workspace.yaml'))).toBe(false);
  });

  it('rejects a non-empty target folder with CR-E8004 and writes no workspace file', () => {
    const targetDir = join(makeTempDir('cutwright-demo-blocked-'), 'workspace');
    mkdirSync(join(targetDir, 'blocks'), { recursive: true });
    writeFileSync(join(targetDir, 'blocks', 'keep.txt'), 'keep', 'utf8');
    const error = caughtCutwrightError(() =>
      materializeDemoWorkspace({
        demoDir,
        targetDir,
        workspaceName: 'demo-workspace',
        generateFootage: false,
      }),
    );
    expect(error.finding.code).toBe(DEMO_IO_CODE);
    expect(existsSync(join(targetDir, 'cutwright.workspace.yaml'))).toBe(false);
  });
});

describe('demo seed guards (P11.13)', () => {
  it('reports a missing seeded waiting station as CR-E1104', async () => {
    const app = makeCleanApp();
    const original = app.stationService;
    const services: DemoSeedServices = {
      versionService: app.versionService,
      projectService: app.projectService,
      stationService: {
        createEditStations: original.createEditStations.bind(original),
        listStationsForEdit: () => Promise.resolve([]),
        runManualDraft: original.runManualDraft.bind(original),
        approveStation: original.approveStation.bind(original),
      },
    };
    const error = await rejectedCutwrightError(() =>
      seedDemoInstance(services, { demoDir, ownerId: OWNER_ID }),
    );
    expect(error.finding.code).toBe(DEMO_INVALID_CODE);
  }, 30_000);

  it('reports a missing seeded station ordinal as CR-E1104', async () => {
    const app = makeCleanApp();
    const original = app.stationService;
    let listCalls = 0;
    const firstStation: StationRecord = {
      id: 'station-1',
      editId: 'edit-1',
      projectId: 'project-1',
      name: 'script',
      ordinal: 0,
      state: 'queued',
      assigneeId: null,
      draftVersionId: null,
      approvedVersionId: null,
      outputHashes: {},
      rounds: 0,
      createdAt: '2026-12-15T10:00:00.000Z',
    };
    const services: DemoSeedServices = {
      versionService: app.versionService,
      projectService: app.projectService,
      stationService: {
        createEditStations: original.createEditStations.bind(original),
        listStationsForEdit: () => {
          listCalls += 1;
          return Promise.resolve(listCalls === 1 ? [firstStation] : []);
        },
        runManualDraft: original.runManualDraft.bind(original),
        approveStation: original.approveStation.bind(original),
      },
    };
    const error = await rejectedCutwrightError(() =>
      seedDemoInstance(services, { demoDir, ownerId: OWNER_ID }),
    );
    expect(error.finding.code).toBe(DEMO_INVALID_CODE);
  }, 30_000);
});
