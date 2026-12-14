import { mkdir, readdir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import { stringifyYamlValue } from '@cutroom/schema';

import { EXPORT_IO_CODE } from '../versions/codes.js';
import { kindFolderFor } from '../versions/slug.js';
import type { VersionService } from '../versions/service.js';
import type { FormatRecord, FormatVersionRecord } from '../versions/types.js';
import type { StationEditRecord, StationVersionRecord } from '../stations/index.js';
import {
  editFolderRelativePath,
  editSpecRelativePath,
  goldenRelativePath,
  playbookRelativePath,
  presetRelativePath,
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

/**
 * Compares two text values by UTF-16 code unit, for stable ordering.
 *
 * @param left - First text.
 * @param right - Second text.
 * @returns Comparator result.
 */
function compareText(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/**
 * Removes files under the managed export folders that this export did
 * not produce, including any stale media; other top-level files stay.
 *
 * @param directory - Export root.
 * @param expected - Relative POSIX paths the export produced.
 */
async function pruneStaleFiles(directory: string, expected: ReadonlySet<string>): Promise<void> {
  /**
   * Walks one managed folder depth-first, removing stale files and empty
   * directories.
   *
   * @param absolute - Absolute directory path.
   * @param relativeDir - POSIX path relative to the export root.
   */
  const walk = async (absolute: string, relativeDir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(absolute, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childRelative = `${relativeDir}/${entry.name}`;
      const childAbsolute = join(absolute, entry.name);
      if (entry.isDirectory()) {
        await walk(childAbsolute, childRelative);
        await rmdir(childAbsolute).catch(() => undefined);
      } else if (!expected.has(childRelative)) {
        await unlink(childAbsolute).catch(() => undefined);
      }
    }
  };
  for (const root of MANAGED_ROOTS) {
    await walk(join(directory, root), root);
    await rmdir(join(directory, root)).catch(() => undefined);
  }
}

/**
 * Plain-file export of every format and edit (`spec.md` section 1.1,
 * F-106): writes presets, format playbooks and golden files, edit specs
 * and the workspace file, then prunes stale files and optionally commits
 * and pushes to a configured git mirror. Media never enters the export
 * because only spec and format text is ever written.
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
    const formatEntries: FormatExportEntry[] = [];
    const formatKeys = new Set<string>();
    for (const format of await this.#versions.listFormats()) {
      if (format.currentVersionId === null) {
        continue;
      }
      const version = await this.#versions.getFormatVersion(format.currentVersionId);
      const key = `${format.creatorSlug}/${format.kind}`;
      if (formatKeys.has(key)) {
        throw new CutroomError(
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
      fileMap.set(goldenRelativePath(format.creatorSlug, format.kind), stringifyYamlValue([]));
    }

    const editEntries: EditExportEntry[] = [];
    for (const meta of await this.#versions.listEditMeta()) {
      const edit = await this.#versions.requireEdit(meta.editId);
      const version = await this.#versions.latestVersion(meta.editId);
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
    for (const entry of editEntries) {
      const folder = editFolderRelativePath(
        entry.creatorSlug,
        entry.edit.kind,
        entry.number,
        entry.slug,
      );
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
      options.workspaceName ?? formatEntries[0]?.format.workspaceName ?? 'cutroom';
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
    await mkdir(options.dir, { recursive: true });
    for (const relativePath of files) {
      const content = fileMap.get(relativePath) ?? '';
      await writeTextFileAtomic(join(options.dir, ...relativePath.split('/')), content);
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
