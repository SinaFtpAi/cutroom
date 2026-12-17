import { mkdir, readdir, rmdir, unlink } from 'node:fs/promises';

import { CutwrightError, finding } from '@cutwright/core';
import { stringifyYamlValue } from '@cutwright/schema';

import { compareText } from '../compare-text.js';
import { isEmptyGoldenSet } from '../import/sources.js';
import { EXPORT_IO_CODE } from '../versions/codes.js';
import { filesystemErrorCode } from '../versions/fs-errors.js';
import { kindFolderFor } from '../versions/slug.js';
import type { VersionService } from '../versions/service.js';
import type { FormatRecord, FormatVersionRecord } from '../versions/types.js';
import type { StationEditRecord, StationVersionRecord } from '../stations/index.js';
import {
  editFolderRelativePath,
  editSpecRelativePath,
  exportIoError,
  goldenRelativePath,
  playbookRelativePath,
  presetRelativePath,
  readExistingNonEmptyText,
  resolveExportPath,
  rubricRelativePath,
  WORKSPACE_FILE_NAME,
  writeTextFileAtomic,
} from './layout.js';
import { mirrorExportToGit } from './mirror.js';
import type { GitMirrorResult } from './mirror.js';

/** Options of {@link ExportService.exportAll}. */
export interface ExportAllOptions {
  /** Destination folder for the plain-file export. */
  dir: string;
  /** Git working tree mirror, when configured. */
  gitMirror?: string | null | undefined;
  /** Workspace name override; defaults to the first format's workspace. */
  workspaceName?: string | undefined;
}

/** Result of one plain-file export. */
export interface ExportResult {
  /** Export folder path. */
  dir: string;
  /** Relative POSIX paths written, sorted. */
  files: string[];
  /** How many formats with a current version were written. */
  formats: number;
  /** How many edits were written. */
  edits: number;
  /** Git mirror outcome, when a mirror was configured. */
  gitMirror?: GitMirrorResult | undefined;
}

/** Knobs for {@link ExportService}. */
export interface ExportServiceOptions {
  /** Version service supplying formats, edits and specs. */
  versions: VersionService;
  /** Clock for the mirror commit message; defaults to the wall clock. */
  now?: (() => Date) | undefined;
}

/** One format with its current version, ready to write. */
interface FormatExportEntry {
  /** Format record. */
  format: FormatRecord;
  /** Current format version. */
  version: FormatVersionRecord;
}

/** One edit with its latest version and location metadata. */
interface EditExportEntry {
  /** Edit record. */
  edit: StationEditRecord;
  /** Latest edit version. */
  version: StationVersionRecord;
  /** Creator slug. */
  creatorSlug: string;
  /** Edit slug. */
  slug: string;
  /** Edit number in its creator and kind. */
  number: number;
}

/** Folders the export owns and prunes of stale files. */
const MANAGED_ROOTS = ['presets', 'formats', 'creators'];

/** Format files the export writes and may prune when a format disappears. */
const MANAGED_FORMAT_FILES = new Set(['playbook.md', 'rubric.md', 'golden.yaml']);

/**
 * Says whether a relative path under `formats/` is one of the files the
 * export owns. Other format content, such as `examples/`, belongs to the
 * workspace and must not be pruned.
 *
 * @param relativePath - POSIX path relative to the export root.
 * @returns True for `formats/<creator>/<kind>/{playbook.md,rubric.md,golden.yaml}`.
 */
function isManagedFormatFile(relativePath: string): boolean {
  const segments = relativePath.split('/');
  return (
    segments.length === 4 &&
    segments[0] === 'formats' &&
    MANAGED_FORMAT_FILES.has(segments[3] ?? '')
  );
}

/**
 * Removes an empty directory, ignoring a missing or still non-empty one
 * but mapping every other filesystem failure to `CR-E9634`.
 *
 * @param path - Absolute directory path.
 */
async function removeEmptyDirectory(path: string): Promise<void> {
  try {
    await rmdir(path);
  } catch (error) {
    const code = filesystemErrorCode(error);
    if (code === 'ENOENT' || code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOTDIR') {
      return;
    }
    throw exportIoError(path, 'could not be removed', error);
  }
}

/**
 * Removes files under the managed export folders that this export did
 * not produce, including any stale media; unmodeled format content
 * (such as `formats/<creator>/<kind>/examples/`) and other top-level
 * files stay.
 * Filesystem failures propagate as `CR-E9634` so a partial prune never
 * passes as a successful export.
 *
 * @param directory - Export root.
 * @param expected - Relative POSIX paths the export produced.
 */
async function pruneStaleFiles(directory: string, expected: ReadonlySet<string>): Promise<void> {
  /**
   * Walks one managed folder depth-first, removing stale modeled files
   * and empty directories.
   *
   * @param absolute - Absolute directory path.
   * @param relativeDir - POSIX path relative to the export root.
   */
  const walk = async (absolute: string, relativeDir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(absolute, { withFileTypes: true });
    } catch (error) {
      if (filesystemErrorCode(error) === 'ENOENT') {
        return;
      }
      throw exportIoError(absolute, 'could not be read', error);
    }
    for (const entry of entries) {
      const childRelative = `${relativeDir}/${entry.name}`;
      const childAbsolute = resolveExportPath(directory, childRelative);
      if (entry.isDirectory()) {
        // Under formats/ only formats/<creator>/<kind> are modeled
        // folders; deeper directories (examples/, media) are workspace data.
        const underFormats = relativeDir === 'formats' || relativeDir.startsWith('formats/');
        if (underFormats && childRelative.split('/').length > 3) {
          continue;
        }
        await walk(childAbsolute, childRelative);
        await removeEmptyDirectory(childAbsolute);
      } else if (!expected.has(childRelative)) {
        if (childRelative.startsWith('formats/') && !isManagedFormatFile(childRelative)) {
          continue;
        }
        try {
          await unlink(childAbsolute);
        } catch (error) {
          if (filesystemErrorCode(error) === 'ENOENT') {
            continue;
          }
          throw exportIoError(childAbsolute, 'could not be removed', error);
        }
      }
    }
  };
  for (const root of MANAGED_ROOTS) {
    const rootPath = resolveExportPath(directory, root);
    await walk(rootPath, root);
    await removeEmptyDirectory(rootPath);
  }
}

/**
 * Plain-file export of every format and edit (`spec.md` section 1.1,
 * F-106): writes presets, format playbooks, rubrics and golden files,
 * edit specs and the workspace file, then prunes stale files and
 * optionally commits and pushes to a configured git mirror. Media never
 * enters the export because only spec and format text is ever written.
 */
export class ExportService {
  /** Version source. */
  readonly #versions: VersionService;
  /** Clock for the mirror commit message. */
  readonly #now: () => Date;

  /**
   * @param options - Version service and clock.
   */
  constructor(options: ExportServiceOptions) {
    this.#versions = options.versions;
    this.#now = options.now ?? ((): Date => new Date());
  }

  /**
   * Exports every format and every edit as plain files.
   *
   * @param options - Destination folder and optional git mirror.
   * @returns The written file list and counts.
   */
  async exportAll(options: ExportAllOptions): Promise<ExportResult> {
    const fileMap = new Map<string, string>();
    const preservedFiles = new Set<string>();
    const formatEntries: FormatExportEntry[] = [];
    const formatKeys = new Set<string>();
    for (const format of await this.#versions.listFormats()) {
      if (format.currentVersionId === null) {
        continue;
      }
      const version = await this.#versions.getFormatVersion(format.currentVersionId);
      const key = `${format.creatorSlug}/${format.kind}`;
      if (formatKeys.has(key)) {
        throw new CutwrightError(
          finding(EXPORT_IO_CODE, {
            message: `Two formats named ${key} would write the same preset file.`,
            hint: 'Give each format of a creator a distinct kind before running the export.',
            data: { format: key },
          }),
        );
      }
      formatKeys.add(key);
      formatEntries.push({ format, version });
      fileMap.set(
        presetRelativePath(format.creatorSlug, format.kind),
        stringifyYamlValue(version.preset),
      );
      fileMap.set(playbookRelativePath(format.creatorSlug, format.kind), version.playbook);
      if (version.rubric.trim() !== '') {
        fileMap.set(rubricRelativePath(format.creatorSlug, format.kind), version.rubric);
      }
      const goldenPath = goldenRelativePath(format.creatorSlug, format.kind);
      const storedGolden = version.golden ?? '';
      if (!isEmptyGoldenSet(storedGolden)) {
        // A golden set imported into the version writes its exact text so
        // export then import into a fresh service reproduces it.
        fileMap.set(goldenPath, storedGolden);
      } else {
        const existingGolden = await readExistingNonEmptyText(
          resolveExportPath(options.dir, goldenPath),
        );
        if (existingGolden !== undefined && !isEmptyGoldenSet(existingGolden)) {
          // Golden sets without a stored version belong to the workspace;
          // never replace a curated one.
          fileMap.set(goldenPath, existingGolden);
          preservedFiles.add(goldenPath);
        } else {
          fileMap.set(goldenPath, stringifyYamlValue([]));
        }
      }
    }

    const editEntries: EditExportEntry[] = [];
    for (const edit of await this.#versions.listEdits()) {
      if (edit.latestVersionId === null) {
        continue;
      }
      const meta = await this.#versions.getEditExportMeta(edit);
      const version = await this.#versions.latestVersion(edit.id);
      editEntries.push({
        edit,
        version,
        creatorSlug: meta.creatorSlug,
        slug: meta.slug,
        number: meta.number,
      });
    }
    editEntries.sort((left, right) => {
      return (
        compareText(left.creatorSlug, right.creatorSlug) ||
        compareText(kindFolderFor(left.edit.kind), kindFolderFor(right.edit.kind)) ||
        left.number - right.number ||
        compareText(left.slug, right.slug) ||
        compareText(left.edit.id, right.edit.id)
      );
    });
    const editFolders = new Map<string, string>();
    for (const entry of editEntries) {
      const folder = editFolderRelativePath(
        entry.creatorSlug,
        entry.edit.kind,
        entry.number,
        entry.slug,
      );
      const previousEditId = editFolders.get(folder);
      if (previousEditId !== undefined) {
        throw new CutwrightError(
          finding(EXPORT_IO_CODE, {
            message: `Two edits would write the same folder ${folder}.`,
            hint: 'Give each edit a distinct creator, kind, number or slug before running the export.',
            data: { folder, editIds: [previousEditId, entry.edit.id] },
          }),
        );
      }
      editFolders.set(folder, entry.edit.id);
      fileMap.set(editSpecRelativePath(folder), stringifyYamlValue(entry.version.spec));
    }

    const creators = new Set<string>();
    for (const entry of formatEntries) {
      creators.add(entry.format.creatorSlug);
    }
    for (const entry of editEntries) {
      creators.add(entry.creatorSlug);
    }
    const workspaceName =
      options.workspaceName ?? formatEntries[0]?.format.workspaceName ?? 'cutwright';
    fileMap.set(
      WORKSPACE_FILE_NAME,
      stringifyYamlValue({
        version: 1,
        name: workspaceName,
        creators: [...creators].sort(compareText),
        paths: { presets: 'presets', blocks: 'blocks' },
      }),
    );

    const files = [...fileMap.keys()].sort(compareText);
    // Resolve every target before writing so one escaping path cannot
    // leave a half-written export behind.
    const targetPaths = new Map<string, string>();
    for (const relativePath of files) {
      targetPaths.set(relativePath, resolveExportPath(options.dir, relativePath));
    }
    try {
      await mkdir(options.dir, { recursive: true });
    } catch (error) {
      throw exportIoError(options.dir, 'could not be created', error);
    }
    for (const [relativePath, targetPath] of targetPaths) {
      if (preservedFiles.has(relativePath)) {
        continue;
      }
      const content = fileMap.get(relativePath) ?? '';
      await writeTextFileAtomic(targetPath, content);
    }
    await pruneStaleFiles(options.dir, new Set(files));

    const result: ExportResult = {
      dir: options.dir,
      files,
      formats: formatEntries.length,
      edits: editEntries.length,
    };
    if (options.gitMirror !== undefined && options.gitMirror !== null && options.gitMirror !== '') {
      result.gitMirror = await mirrorExportToGit(
        options.dir,
        options.gitMirror,
        files,
        this.#now(),
      );
    }
    return result;
  }
}
