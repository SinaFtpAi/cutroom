import { readdir, readFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';

import { z } from 'zod';

import { CutwrightError, finding } from '@cutwright/core';
import { EditSchema, loadYamlWithSchema, stringifyYamlValue } from '@cutwright/schema';
import type { Actor } from '@cutwright/schema';

import { EXPORT_IO_CODE, PULL_FOLDER_CODE } from '../versions/codes.js';
import type { VersionService } from '../versions/service.js';
import type { StationVersionRecord } from '../stations/index.js';
import {
  PULL_MARKER_FILE_NAME,
  WORKSPACE_FILE_NAME,
  editFolderRelativePath,
  editSpecRelativePath,
  exportIoError,
  goldenRelativePath,
  playbookRelativePath,
  presetRelativePath,
  readExistingNonEmptyText,
  resolveExportPath,
  writeTextFileAtomic,
} from './layout.js';

/** Format kinds accepted in a pull marker. */
const PullKindSchema = z.enum(['reel', 'story', 'youtube']);

/** Marker written inside a pulled edit folder to record its base version. */
const PullMarkerSchema = z.strictObject({
  version: z.literal(1),
  editId: z.string().min(1),
  versionId: z.string().min(1),
  specSha256: z.string().regex(/^[0-9a-f]{64}$/),
  creatorSlug: z.string().min(1),
  kind: PullKindSchema,
  folder: z.string().min(1),
});

/** Parsed pull marker. */
type PullMarker = z.output<typeof PullMarkerSchema>;

/** Result of pulling one edit into a folder. */
export interface PullResult {
  /** Pulled edit id. */
  editId: string;
  /** Version the folder mirrors. */
  versionId: string;
  /** SHA-256 of the pulled spec. */
  specSha256: string;
  /** Workspace-relative POSIX path of the edit folder. */
  editFolder: string;
  /** Destination root folder as given. */
  directory: string;
  /** Relative POSIX paths written, sorted. */
  files: string[];
}

/** Result of pushing one edited folder back as a new version. */
export interface PushResult {
  /** Edit id the version was appended to. */
  editId: string;
  /** Base version the folder was pulled from. */
  baseVersionId: string;
  /** Newly written version with its parent, author and reason. */
  version: StationVersionRecord;
}

/**
 * Builds the pull-folder finding.
 *
 * @param message - What is wrong.
 * @param hint - How to fix it.
 * @param data - Optional context.
 * @returns The CutwrightError.
 */
function pullFolderError(
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(
    finding(PULL_FOLDER_CODE, { message, hint, ...(data !== undefined ? { data } : {}) }),
  );
}

/**
 * Recursively looks for pulled edit folders (`.cutwright/pull.json`) under
 * one workspace's `creators` tree.
 *
 * @param directory - Folder to walk.
 * @param depth - Remaining depth to descend.
 * @returns Absolute edit folder paths holding a marker.
 */
async function findPullFolders(directory: string, depth: number): Promise<string[]> {
  if (depth < 0) {
    return [];
  }
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const markerFiles = entries.filter(
    (entry) => entry.isFile() && entry.name === PULL_MARKER_FILE_NAME,
  );
  if (markerFiles.length > 0 && basename(directory) === '.cutwright') {
    return [join(directory, '..')];
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name !== 'footage' && entry.name !== 'renders') {
      found.push(...(await findPullFolders(join(directory, entry.name), depth - 1)));
    }
  }
  return found;
}

/**
 * Locates the single pulled edit folder under one push target: the
 * target itself when it holds `.cutwright/pull.json`, else the one
 * `creators/...` edit folder below a pulled workspace folder.
 *
 * @param directory - Push folder (edit folder or workspace folder).
 * @returns Absolute edit folder path.
 */
async function locatePulledEdit(directory: string): Promise<string> {
  const directMarker = join(directory, '.cutwright', PULL_MARKER_FILE_NAME);
  try {
    await readFile(directMarker, 'utf8');
    return directory;
  } catch {
    // Not the edit folder itself; search a workspace layout below it.
  }
  const found = await findPullFolders(directory, 6);
  if (found.length !== 1 || found[0] === undefined) {
    throw pullFolderError(
      found.length === 0
        ? `No pulled edit was found under ${directory}.`
        : `Found ${String(found.length)} pulled edits under ${directory}.`,
      'Pull an edit with cutwright pull <edit-id> <dir>, then push that one edit folder or workspace folder.',
      { directory, count: found.length },
    );
  }
  return found[0];
}

/**
 * Pulls one edit (and its format when linked) from the version store
 * into a standalone folder in the `spec.md` section 1.1 layout. The
 * edit's `.cutwright/pull.json` records the base version so a later push
 * can refuse a stale base. Media is never copied.
 *
 * @param versions - Source version service.
 * @param editId - Edit id to pull.
 * @param directory - Destination workspace folder.
 * @returns The pulled paths and base version.
 */
export async function pullEdit(
  versions: VersionService,
  editId: string,
  directory: string,
): Promise<PullResult> {
  const edit = await versions.requireEdit(editId);
  const version = await versions.latestVersion(editId);
  const meta = await versions.getEditExportMeta(edit);
  const editFolder = editFolderRelativePath(meta.creatorSlug, edit.kind, meta.number, meta.slug);
  const files: string[] = [];
  const write = async (relativePath: string, content: string): Promise<void> => {
    await writeTextFileAtomic(resolveExportPath(directory, relativePath), content);
    files.push(relativePath);
  };

  let workspaceName = 'cutwright';
  let creatorSlugForFormat = meta.creatorSlug;
  if (meta.formatId !== null) {
    const format = await versions.requireFormat(meta.formatId);
    creatorSlugForFormat = format.creatorSlug;
    workspaceName = format.workspaceName;
    if (format.currentVersionId !== null) {
      const formatVersion = await versions.getFormatVersion(format.currentVersionId);
      await write(
        presetRelativePath(format.creatorSlug, format.kind),
        stringifyYamlValue(formatVersion.preset),
      );
      await write(playbookRelativePath(format.creatorSlug, format.kind), formatVersion.playbook);
      const goldenPath = goldenRelativePath(format.creatorSlug, format.kind);
      const existingGolden = await readExistingNonEmptyText(
        resolveExportPath(directory, goldenPath),
      );
      if (existingGolden === undefined) {
        await write(goldenPath, stringifyYamlValue([]));
      }
    }
  }
  const workspacePath = resolveExportPath(directory, WORKSPACE_FILE_NAME);
  try {
    await readFile(workspacePath, 'utf8');
  } catch {
    await write(
      WORKSPACE_FILE_NAME,
      stringifyYamlValue({
        version: 1,
        name: workspaceName,
        creators: [creatorSlugForFormat],
        paths: { presets: 'presets', blocks: 'blocks' },
      }),
    );
  }

  await write(editSpecRelativePath(editFolder), stringifyYamlValue(version.spec));
  const marker: PullMarker = {
    version: 1,
    editId,
    versionId: version.id,
    specSha256: version.specSha256,
    creatorSlug: meta.creatorSlug,
    kind: edit.kind,
    folder: basename(editFolder),
  };
  await write(
    `${editFolder}/.cutwright/${PULL_MARKER_FILE_NAME}`,
    `${JSON.stringify(marker, null, 2)}\n`,
  );
  return {
    editId,
    versionId: version.id,
    specSha256: version.specSha256,
    editFolder,
    directory,
    files: files.sort(),
  };
}

/**
 * Pushes one pulled edit folder back into the version store as a new
 * version. The base version recorded at pull time is checked first; a
 * base that is no longer the latest head is refused with `CR-E9631`.
 * On success the marker is updated to the new head so the folder stays
 * synced for a later push.
 *
 * @param versions - Target version service.
 * @param directory - Edit folder or workspace folder holding the edit.
 * @param options - Author and optional reason for the new version.
 * @returns The newly written version.
 */
export async function pushEdit(
  versions: VersionService,
  directory: string,
  options: { actor: Actor; reason?: string | undefined },
): Promise<PushResult> {
  const editDir = await locatePulledEdit(directory);
  const markerPath = join(editDir, '.cutwright', PULL_MARKER_FILE_NAME);
  let markerText: string;
  try {
    markerText = await readFile(markerPath, 'utf8');
  } catch (error) {
    throw exportIoError(markerPath, 'could not be read', error);
  }
  let markerJson: unknown;
  try {
    markerJson = JSON.parse(markerText) as unknown;
  } catch {
    throw pullFolderError(
      `Pull marker ${markerPath} is not valid JSON.`,
      'Pull the edit again to rewrite its marker, then push.',
      { path: markerPath },
    );
  }
  const parsedMarker = PullMarkerSchema.safeParse(markerJson);
  if (!parsedMarker.success) {
    throw pullFolderError(
      `Pull marker ${markerPath} is invalid.`,
      'Pull the edit again to rewrite its marker, then push.',
      { path: markerPath },
    );
  }
  const marker = parsedMarker.data;
  const specPath = join(editDir, 'edit.yaml');
  let specText: string;
  try {
    specText = await readFile(specPath, 'utf8');
  } catch (error) {
    throw exportIoError(specPath, 'could not be read', error);
  }
  const loaded = loadYamlWithSchema(specText, EditSchema, {
    file: specPath,
    env: {},
    envAllowedKeyPaths: [],
  });
  if (!loaded.ok) {
    const first = loaded.findings[0];
    throw new CutwrightError(
      finding(EXPORT_IO_CODE, {
        message: `Edit file ${specPath} is invalid: ${first?.message ?? 'schema check failed'}.`,
        hint: `${first?.hint ?? 'Fix the edit file to match the edit schema.'} Fix the file, then push again.`,
        ...(first?.location !== undefined ? { location: first.location } : {}),
        data: { path: specPath },
      }),
    );
  }
  const relativeDir = relative(directory, editDir).split('\\').join('/');
  const reason =
    options.reason?.trim() !== undefined && options.reason.trim() !== ''
      ? options.reason.trim()
      : `Push from folder ${relativeDir === '' ? basename(editDir) : relativeDir}.`;
  const version = await versions.appendEditVersion({
    editId: marker.editId,
    spec: loaded.data,
    author: options.actor,
    reason,
    baseVersionId: marker.versionId,
  });
  const updated: PullMarker = {
    ...marker,
    versionId: version.id,
    specSha256: version.specSha256,
  };
  await writeTextFileAtomic(markerPath, `${JSON.stringify(updated, null, 2)}\n`);
  return { editId: marker.editId, baseVersionId: marker.versionId, version };
}
