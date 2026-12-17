import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { stringifyYamlValue } from '@cutwright/schema';
import type { StationName } from '@cutwright/schema';

import { DEMO_EXISTS_CODE, DEMO_INVALID_CODE, DEMO_IO_CODE, demoError } from './codes.js';
import { demoKindFolder, loadDemoSource, readDemoText } from './source.js';
import type { DemoFormatKind, DemoSource } from './source.js';

/** Largest demo footage clip the generator may produce, in bytes (50 MB). */
export const DEMO_MAX_CLIP_BYTES = 50 * 1024 * 1024;

/** Seconds of synthetic footage generated for each demo edit. */
const DEMO_CLIP_SECONDS = 6;

/** Frame rate of synthetic demo footage, matching the base presets. */
const DEMO_CLIP_FPS = 30;

/** Output size per format kind: vertical for reels and stories, 16:9 for YouTube. */
const DEMO_CLIP_SIZES: Readonly<Record<DemoFormatKind, { width: number; height: number }>> = {
  reel: { width: 360, height: 640 },
  story: { width: 360, height: 640 },
  youtube: { width: 640, height: 360 },
};

/** Options for {@link materializeDemoWorkspace}. */
export interface MaterializeDemoOptions {
  /** Absolute path of the demo source folder (the repository's `demo/`). */
  demoDir: string;
  /** Absolute destination folder for the new workspace. */
  targetDir: string;
  /** Workspace name written into `cutwright.workspace.yaml`. */
  workspaceName: string;
  /**
   * Whether to generate the synthetic footage clips. Defaults to true;
   * tests that only check text files pass false to save time.
   */
  generateFootage?: boolean;
}

/** One materialized demo edit in the summary. */
export interface MaterializedDemoEdit {
  /** Creator id. */
  creator: string;
  /** Edit kind. */
  kind: DemoFormatKind;
  /** Edit folder name (`NN-slug`). */
  slug: string;
  /** Station the edit waits at in a seeded instance. */
  station: StationName;
  /** Absolute path of the edit's `edit.yaml`. */
  editFile: string;
  /** Absolute path of the generated footage file. */
  footageFile: string;
}

/** Summary returned by {@link materializeDemoWorkspace}. */
export interface MaterializedDemoWorkspace {
  /** Absolute workspace folder. */
  directory: string;
  /** Absolute path of the created `cutwright.workspace.yaml`. */
  workspaceFile: string;
  /** Workspace name written to the file. */
  name: string;
  /** Creator ids written to the workspace. */
  creators: string[];
  /** Format names (`<creator>/<kind>`) written to the workspace. */
  formats: string[];
  /** Project names and edit counts seeded by the workspace file. */
  projects: { key: string; name: string; editCount: number }[];
  /** Every materialized edit. */
  edits: MaterializedDemoEdit[];
}

/**
 * Writes one text file through a sibling temp path and a rename, so
 * an interrupted demo init never leaves half a spec behind (C4).
 *
 * @param path - Absolute destination file.
 * @param text - UTF-8 content.
 * @throws {CutwrightError} `CR-E8004` when the file cannot be written.
 */
function writeTextAtomic(path: string, text: string): void {
  const tempPath = `${path}.${String(process.pid)}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tempPath, text, 'utf8');
    renameSync(tempPath, path);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw demoError(
      DEMO_IO_CODE,
      `The demo file ${path} could not be written.`,
      'Check the target folder and its permissions, then run cutwright init --demo again.',
      path,
      error,
    );
  }
}

/**
 * Creates a demo output folder and its parents, mapping a filesystem
 * refusal to the registered demo IO finding.
 *
 * @param path - Absolute directory path.
 * @throws {CutwrightError} `CR-E8004` when the directory cannot be created.
 */
function ensureDemoDirectory(path: string): void {
  try {
    mkdirSync(path, { recursive: true });
  } catch (error) {
    throw demoError(
      DEMO_IO_CODE,
      `The demo folder ${path} could not be created.`,
      'Check the target folder and its permissions, then run cutwright init --demo again.',
      path,
      error,
    );
  }
}

/**
 * Generates one small synthetic clip with ffmpeg: a test pattern video
 * and a sine tone, released as CC0 own work (see `demo/SOURCES.md`).
 * The output is size-checked against the 50 MB demo limit before it is
 * renamed into place.
 *
 * @param outputPath - Absolute clip path inside the edit's `footage/` folder.
 * @param kind - Format kind, which chooses the vertical or 16:9 size.
 * @throws {CutwrightError} `CR-E8004` when ffmpeg is missing or fails, and
 *   `CR-E1104` when the clip exceeds the demo size limit.
 */
function generateDemoClip(outputPath: string, kind: DemoFormatKind): void {
  const { width, height } = DEMO_CLIP_SIZES[kind];
  const tempPath = `${outputPath}.tmp.mp4`;
  ensureDemoDirectory(dirname(outputPath));
  const completed = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=size=${String(width)}x${String(height)}:rate=${String(DEMO_CLIP_FPS)}:duration=${String(DEMO_CLIP_SECONDS)}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=48000:duration=${String(DEMO_CLIP_SECONDS)}`,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '35',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '48k',
      '-shortest',
      '-movflags',
      '+faststart',
      tempPath,
    ],
    { encoding: 'utf8' },
  );
  if (completed.error !== undefined || completed.status !== 0) {
    rmSync(tempPath, { force: true });
    throw demoError(
      DEMO_IO_CODE,
      'ffmpeg could not generate the synthetic demo footage.',
      'Run bash setup.sh to install ffmpeg, then run cutwright init --demo again.',
      outputPath,
      completed.error ?? completed.stderr,
    );
  }
  const bytes = statSync(tempPath).size;
  if (bytes <= 0 || bytes > DEMO_MAX_CLIP_BYTES) {
    rmSync(tempPath, { force: true });
    throw demoError(
      DEMO_INVALID_CODE,
      `The generated demo footage file is ${String(bytes)} bytes, outside the 1 byte to 50 MB limit.`,
      'Keep demo footage synthetic and short so each footage file stays under 50 MB.',
      outputPath,
    );
  }
  try {
    renameSync(tempPath, outputPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw demoError(
      DEMO_IO_CODE,
      `The demo footage ${outputPath} could not be written.`,
      'Check the target folder and its permissions, then run cutwright init --demo again.',
      outputPath,
      error,
    );
  }
}

/**
 * Copies the demo text files (workspace, presets, playbooks, edit
 * specs, scripts, provenance and project seed) into a workspace folder.
 * Kept separate from footage generation so the layout is easy to read
 * and tests can skip ffmpeg.
 *
 * @param source - Loaded demo source.
 * @param targetDir - Absolute destination workspace folder.
 * @param workspaceName - Workspace name written to the workspace file.
 * @throws {CutwrightError} `CR-E8004` when a file or folder cannot be read or written.
 */
function writeDemoTextFiles(source: DemoSource, targetDir: string, workspaceName: string): void {
  writeTextAtomic(
    join(targetDir, 'cutwright.workspace.yaml'),
    stringifyYamlValue({
      version: 1,
      name: workspaceName,
      creators: source.creators,
      paths: { presets: 'presets', blocks: 'blocks' },
    }),
  );
  ensureDemoDirectory(join(targetDir, 'blocks'));
  for (const format of source.formats) {
    writeTextAtomic(
      join(targetDir, 'presets', format.creator, `${format.kind}.yaml`),
      format.presetText,
    );
    if (format.playbookText !== '') {
      writeTextAtomic(
        join(targetDir, 'formats', format.creator, format.kind, 'playbook.md'),
        format.playbookText,
      );
    }
    if (format.rubricText !== '') {
      writeTextAtomic(
        join(targetDir, 'formats', format.creator, format.kind, 'rubric.md'),
        format.rubricText,
      );
    }
  }
  for (const edit of source.edits) {
    const editDir = join(targetDir, 'creators', edit.creator, demoKindFolder(edit.kind), edit.slug);
    writeTextAtomic(join(editDir, 'edit.yaml'), edit.editText);
    writeTextAtomic(join(editDir, edit.scriptFile), edit.scriptText);
    for (const folder of ['footage', 'edit', 'renders', 'audio']) {
      ensureDemoDirectory(join(editDir, folder));
    }
  }
  const sourcesPath = join(source.directory, 'SOURCES.md');
  if (existsSync(sourcesPath)) {
    writeTextAtomic(join(targetDir, 'SOURCES.md'), readDemoText(sourcesPath));
  }
  writeTextAtomic(join(targetDir, '.cutwright', 'demo-projects.yaml'), source.projectsText);
}

/**
 * Creates the sibling staging folder for one demo materialization so
 * the workspace appears at its final path only after every file and
 * clip is ready (C4).
 *
 * @param targetDir - Final workspace folder.
 * @returns Absolute staging folder path beside `targetDir`.
 * @throws {CutwrightError} `CR-E8004` when the folder cannot be created.
 */
function createStagingDirectory(targetDir: string): string {
  const parentDir = dirname(targetDir);
  ensureDemoDirectory(parentDir);
  // UUID suffix keeps parallel materializations apart, and plain mkdir
  // keeps the normal umask permissions that mkdtemp's 0700 would drop.
  const stagingDir = join(parentDir, `.cutwright-demo-${String(process.pid)}-${randomUUID()}`);
  ensureDemoDirectory(stagingDir);
  return stagingDir;
}

/**
 * Removes a failed demo staging folder without hiding the original
 * finding from the caller.
 *
 * @param stagingDir - Staging folder created for this call.
 */
function removeStagingDirectory(stagingDir: string): void {
  try {
    rmSync(stagingDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup only: the original failure is what the caller reports (C4).
  }
}

/**
 * Generates footage for every project edit inside the staging folder
 * and returns summary entries whose paths point at the final target.
 *
 * @param source - Loaded demo source.
 * @param stagingDir - Staging workspace folder holding the written text files.
 * @param targetDir - Final workspace folder.
 * @param generateFootage - Whether to generate synthetic clips.
 * @returns Every materialized edit with final absolute paths.
 * @throws {CutwrightError} `CR-E1104` for a missing source edit and
 *   `CR-E8004` when ffmpeg fails.
 */
function materializeDemoEdits(
  source: DemoSource,
  stagingDir: string,
  targetDir: string,
  generateFootage: boolean,
): MaterializedDemoEdit[] {
  const edits: MaterializedDemoEdit[] = [];
  for (const project of source.projects) {
    for (const ref of project.edits) {
      const sourceEdit = source.edits.find(
        (candidate) =>
          candidate.creator === ref.creator &&
          candidate.kind === ref.kind &&
          candidate.slug === ref.slug,
      );
      if (sourceEdit === undefined) {
        throw demoError(
          DEMO_INVALID_CODE,
          `The demo edit ${ref.creator}/${ref.kind}/${ref.slug} has no loaded source.`,
          'Fix the edit reference in demo/projects.yaml.',
          join(source.directory, 'projects.yaml'),
        );
      }
      const relativeEditDir = join('creators', ref.creator, demoKindFolder(ref.kind), ref.slug);
      const editDir = join(targetDir, relativeEditDir);
      const footageRelative = sourceEdit.spec.sources[0]?.path ?? 'footage/host.mp4';
      const footageFile = join(editDir, ...footageRelative.split('/'));
      if (generateFootage) {
        generateDemoClip(
          join(stagingDir, relativeEditDir, ...footageRelative.split('/')),
          ref.kind,
        );
      }
      edits.push({
        creator: ref.creator,
        kind: ref.kind,
        slug: ref.slug,
        station: ref.station,
        editFile: join(editDir, 'edit.yaml'),
        footageFile,
      });
    }
  }
  return edits;
}

/**
 * Materializes the neutral demo workspace into a folder: workspace
 * file with the two demo creators, the six format presets and
 * playbooks, the demo edits with their scripts, synthetic footage and
 * the three-project seed metadata under `.cutwright/`.
 *
 * The whole tree is staged in a sibling temp folder and renamed into
 * place only after every text file and clip succeeds, so a failed
 * init leaves no workspace file behind and a retry starts clean (C4).
 *
 * @param options - Demo source, target folder and footage switch.
 * @returns Summary of the created workspace.
 * @throws {CutwrightError} `CR-E8003` when a workspace already exists,
 *   `CR-E8004` for IO/ffmpeg failures or a target folder that already
 *   holds other files, and `CR-E1104` for an invalid demo source or
 *   oversized clip.
 */
export function materializeDemoWorkspace(
  options: MaterializeDemoOptions,
): MaterializedDemoWorkspace {
  const targetDir = resolve(options.targetDir);
  const workspaceFile = join(targetDir, 'cutwright.workspace.yaml');
  if (existsSync(workspaceFile)) {
    throw demoError(
      DEMO_EXISTS_CODE,
      `A workspace already exists at ${workspaceFile}.`,
      'Choose another folder, or run cutwright lint in the folder that already has a workspace.',
      workspaceFile,
    );
  }
  const source = loadDemoSource(options.demoDir);
  const stagingDir = createStagingDirectory(targetDir);
  try {
    writeDemoTextFiles(source, stagingDir, options.workspaceName);
    const edits = materializeDemoEdits(
      source,
      stagingDir,
      targetDir,
      options.generateFootage !== false,
    );
    try {
      renameSync(stagingDir, targetDir);
    } catch (error) {
      throw demoError(
        DEMO_IO_CODE,
        `The demo workspace could not be moved into ${targetDir}.`,
        'Choose a new or empty folder, or check its permissions, then run cutwright init --demo again.',
        workspaceFile,
        error,
      );
    }
    return {
      directory: targetDir,
      workspaceFile,
      name: options.workspaceName,
      creators: source.creators,
      formats: source.formats.map((format) => `${format.creator}/${format.kind}`),
      projects: source.projects.map((project) => ({
        key: project.key,
        name: project.name,
        editCount: project.edits.length,
      })),
      edits,
    };
  } catch (error) {
    removeStagingDirectory(stagingDir);
    throw error;
  }
}
