import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { EditSchema, SegmentsFileSchema, loadYamlWithSchema } from '@cutwright/schema';
import type { Edit, YamlSourceLocation } from '@cutwright/schema';

import { readTextFileOrFinding, toCoreFindings } from './preset.js';

/** Finding code for a path, script or workspace that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a file lint cannot classify. */
const INVALID_VALUE_CODE = 'CR-E1104';
/** Compile finding code for an install fonts folder without fonts. */
const INSTALL_FONTS_MISSING_CODE = 'CR-E4601';

/** Font file extensions libass can resolve from the install fonts folder. */
const FONT_FILE_PATTERN = /\.(ttf|otf|ttc|woff2?)$/i;

/**
 * Checks the install fonts folder for a libass burn: a missing setup
 * (fonts arrive via `setup.sh`, git only carries `.gitkeep`) must
 * refuse here instead of letting libass silently substitute a system
 * font for the pinned Vazirmatn (task P3.08 review round 2, finding
 * 7; constitution C3/C8). Shared by `lint` and `plan`, which both
 * pass `assets/fonts` into the compiler.
 *
 * @param fontsDir - Absolute install fonts folder to inspect.
 * @returns The refusal finding, or undefined when a font file exists.
 */
export function installFontsFinding(fontsDir: string): Finding | undefined {
  let entries: string[] = [];
  try {
    entries = readdirSync(fontsDir);
  } catch {
    entries = [];
  }
  if (entries.some((entry) => FONT_FILE_PATTERN.test(entry))) {
    return undefined;
  }
  return finding(INSTALL_FONTS_MISSING_CODE, {
    message: `The install fonts folder holds no font files: ${fontsDir}.`,
    hint: 'Run bash setup.sh in the Cutwright checkout to fetch the pinned caption fonts into assets/fonts, then lint or plan again.',
    location: { file: fontsDir },
    data: { fontsDir, reason: 'fonts-dir-empty' },
  });
}

/**
 * Locates the `edit.yaml` a command target names: the file itself, or
 * the `edit.yaml` at the root of an edit folder. Shared by run, plan,
 * render and stills (fix round, finding 14) so the target rule and its
 * wording live in one place, parameterized only by the verb phrase.
 *
 * @param targetPath - Absolute target path.
 * @param verbPhrase - Verb phrase for the refusal message, such as
 *   `run`, `plan`, `render` or `capture stills from`.
 * @returns The absolute edit file and folder, or the findings.
 */
export function locateEditTarget(
  targetPath: string,
  verbPhrase: string,
): { ok: true; editFile: string; editDir: string } | { ok: false; findings: Finding[] } {
  let targetStat: ReturnType<typeof statSync>;
  try {
    targetStat = statSync(targetPath);
  } catch {
    return {
      ok: false,
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `No edit.yaml found in ${targetPath}.`,
          hint: 'Pass an edit folder containing edit.yaml, or the edit.yaml file itself.',
          location: { file: targetPath },
          data: { path: targetPath },
        }),
      ],
    };
  }
  if (targetStat.isFile()) {
    if (basename(targetPath) === 'edit.yaml') {
      return { ok: true, editFile: targetPath, editDir: dirname(targetPath) };
    }
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Cannot ${verbPhrase} ${basename(targetPath)}: it is not an edit.yaml.`,
          hint: 'Pass an edit folder containing edit.yaml, or the edit.yaml file itself.',
          location: { file: targetPath },
          data: { path: targetPath },
        }),
      ],
    };
  }
  const editFile = join(targetPath, 'edit.yaml');
  if (!existsSync(editFile)) {
    return {
      ok: false,
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `No edit.yaml found in ${targetPath}.`,
          hint: 'Pass an edit folder containing edit.yaml, or the edit.yaml file itself.',
          location: { file: targetPath },
          data: { path: targetPath },
        }),
      ],
    };
  }
  return { ok: true, editFile, editDir: targetPath };
}

/**
 * Resolves one `edit.yaml` file reference (`script`, a string
 * `segments`) against the edit folder and refuses it when it resolves
 * outside that folder, lexically or through a symlink. Lint follows
 * these references, so without this check an edit could make lint
 * read any file on the machine by naming it. A missing file inside
 * the edit is not this check's business: the caller reports it with
 * the not-found finding as before.
 *
 * @param editDir - Absolute edit folder.
 * @param reference - Reference exactly as written in `edit.yaml`.
 * @param keyPath - Edit key naming the reference, for the finding.
 * @param editFile - Absolute `edit.yaml` path, for the finding.
 * @returns The resolved path, plus the refusal finding when escaping.
 */
export function containedEditReference(
  editDir: string,
  reference: string,
  keyPath: string,
  editFile: string,
): { path: string; finding?: Finding } {
  const resolvedPath = resolve(editDir, reference);
  const canonicalEditDir = existsSync(editDir) ? realpathSync(editDir) : resolve(editDir);
  const lexicalInside =
    resolvedPath === resolve(editDir) || resolvedPath.startsWith(`${resolve(editDir)}${sep}`);
  if (!lexicalInside) {
    return {
      path: resolvedPath,
      finding: finding(INVALID_VALUE_CODE, {
        message: `The ${keyPath} file '${reference}' resolves outside the edit folder.`,
        hint: 'Point the reference at a file inside the edit folder.',
        location: { file: editFile, keyPath },
        data: { path: resolvedPath },
      }),
    };
  }
  if (existsSync(resolvedPath)) {
    const canonicalPath = realpathSync(resolvedPath);
    if (
      canonicalPath !== canonicalEditDir &&
      !canonicalPath.startsWith(`${canonicalEditDir}${sep}`)
    ) {
      return {
        path: resolvedPath,
        finding: finding(INVALID_VALUE_CODE, {
          message: `The ${keyPath} file '${reference}' resolves outside the edit folder.`,
          hint: 'Point the reference at a file inside the edit folder.',
          location: { file: editFile, keyPath },
          data: { path: resolvedPath },
        }),
      };
    }
  }
  return { path: resolvedPath };
}

/**
 * Reads one edit-owned text file with containment enforced at open
 * time: `O_NOFOLLOW` refuses a final symlink, `O_NONBLOCK` prevents a
 * substituted FIFO from blocking the open, `fstat` proves a regular
 * file matching the `lstat`, and the opened handle's own
 * `/proc/self/fd` path must sit inside the canonical edit folder, so
 * an ancestor swap between the path check and the read cannot escape
 * the edit. Reads stay bounded at 5 MiB.
 *
 * @param editDir - Absolute edit folder the file must stay inside.
 * @param file - Absolute file to read.
 * @param keyPath - Edit key naming the reference, when it is one.
 * @param editFile - Absolute `edit.yaml` path for finding locations.
 * @returns The file text, or the finding that stopped the read.
 */
export function readContainedEditText(
  editDir: string,
  file: string,
  keyPath: string | undefined,
  editFile: string,
): { ok: true; text: string } | { ok: false; findings: Finding[] } {
  const location = {
    file: editFile,
    ...(keyPath === undefined ? {} : { keyPath }),
  };
  const refuseEscape = (message: string): { ok: false; findings: Finding[] } => ({
    ok: false,
    findings: [
      finding(INVALID_VALUE_CODE, {
        message,
        hint: 'Point the reference at a regular file inside the edit folder.',
        location,
        data: { path: file },
      }),
    ],
  });
  let stated: ReturnType<typeof lstatSync>;
  try {
    stated = lstatSync(file);
  } catch {
    return readTextFileOrFinding(file);
  }
  if (stated.isSymbolicLink() || !stated.isFile()) {
    return refuseEscape(
      `The ${keyPath ?? 'edit'} file '${basename(file)}' is not a regular file inside the edit folder.`,
    );
  }
  const canonicalDir = existsSync(editDir) ? realpathSync(editDir) : resolve(editDir);
  let fd: number | undefined;
  try {
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return readTextFileOrFinding(file);
      }
      return refuseEscape(
        `The ${keyPath ?? 'edit'} file '${basename(file)}' is not a regular file inside the edit folder.`,
      );
    }
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stated.dev || opened.ino !== stated.ino) {
      return refuseEscape(
        `The ${keyPath ?? 'edit'} file '${basename(file)}' is not a regular file inside the edit folder or changed while it was opened.`,
      );
    }
    let openedPath = '';
    try {
      const linked = readlinkSync(`/proc/self/fd/${String(fd)}`);
      openedPath = linked.endsWith(' (deleted)') ? '' : linked;
    } catch {
      try {
        openedPath = realpathSync(file);
      } catch {
        openedPath = '';
      }
    }
    if (
      openedPath === '' ||
      (openedPath !== canonicalDir && !openedPath.startsWith(`${canonicalDir}${sep}`))
    ) {
      return refuseEscape(
        `The ${keyPath ?? 'edit'} file '${basename(file)}' resolves outside the edit folder.`,
      );
    }
    const chunks: Buffer[] = [];
    const scratch = Buffer.alloc(64 * 1024);
    let totalBytes = 0;
    for (;;) {
      const bytesRead = readSync(fd, scratch, 0, scratch.length, null);
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > 5 * 1024 * 1024) {
        return {
          ok: false,
          findings: [
            finding(INVALID_VALUE_CODE, {
              message: `The ${keyPath ?? 'edit'} file '${basename(file)}' is larger than the 5 MiB edit text limit.`,
              hint: 'Shrink the file or split the edit data.',
              location,
              data: { path: file },
            }),
          ],
        };
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown filesystem error';
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `The ${keyPath ?? 'edit'} file '${basename(file)}' cannot be read: ${reason}.`,
          hint: 'Point the reference at a readable regular file inside the edit folder.',
          location,
          data: { path: file },
        }),
      ],
    };
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

/**
 * Result of loading one edit with any external segments file merged in:
 * the compile-ready edit, or every finding that stopped the load.
 */
export type EditLoad =
  | {
      ok: true;
      edit: Edit;
      editFile: string;
      editDir: string;
      segmentsFile?: string;
      /** Edit-file value positions by key path, for caption lint lines. */
      locations: Readonly<Record<string, YamlSourceLocation>>;
    }
  | { ok: false; findings: Finding[]; editFile: string; editDir: string; segmentsFile?: string };

/**
 * Loads one `edit.yaml` through its schema and, when `segments` names a
 * file instead of listing segments inline, loads and merges that file
 * (ruling LA-8: the compiler is pure, so the CLI loads external segments
 * before compiling). Environment expansion is allowed nowhere in an edit.
 *
 * @param editFile - Absolute path of `edit.yaml`.
 * @param env - Environment handed to the YAML loader.
 * @returns The merged edit, or every finding from both files.
 */
export function loadEditWithSegments(
  editFile: string,
  env: Readonly<Record<string, string | undefined>>,
): EditLoad {
  const editDir = dirname(editFile);
  const readResult = readContainedEditText(editDir, editFile, undefined, editFile);
  if (!readResult.ok) {
    return { ok: false, findings: readResult.findings, editFile, editDir };
  }
  const loaded = loadYamlWithSchema(readResult.text, EditSchema, {
    file: editFile,
    env,
    envAllowedKeyPaths: [],
  });
  if (!loaded.ok) {
    return { ok: false, findings: toCoreFindings(loaded.findings), editFile, editDir };
  }
  const edit = loaded.data;
  // Validate every file reference the same way lint and plan will load
  // it, so an escaping script, choices or segments path fails before
  // any command follows it.
  const referenceFindings: Finding[] = [];
  let segmentsFile: string | undefined;
  for (const key of ['script', 'choices', 'segments'] as const) {
    const reference = edit[key];
    if (typeof reference !== 'string' || reference.trim() === '') {
      continue;
    }
    const contained = containedEditReference(editDir, reference, key, editFile);
    if (contained.finding !== undefined) {
      referenceFindings.push(contained.finding);
    } else if (key === 'segments') {
      segmentsFile = contained.path;
    }
  }
  if (referenceFindings.length > 0) {
    return {
      ok: false,
      findings: referenceFindings,
      editFile,
      editDir,
      ...(segmentsFile === undefined ? {} : { segmentsFile }),
    };
  }
  if (typeof edit.segments !== 'string') {
    return { ok: true, edit, editFile, editDir, locations: loaded.locations };
  }
  segmentsFile ??= resolve(editDir, edit.segments);
  if (!existsSync(segmentsFile)) {
    return {
      ok: false,
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `Segments file '${edit.segments}' was not found.`,
          hint: `Create ${segmentsFile}, or inline the segments in edit.yaml.`,
          location: { file: editFile, keyPath: 'segments' },
          data: { path: segmentsFile },
        }),
      ],
      editFile,
      editDir,
      segmentsFile,
    };
  }
  const segmentsRead = readContainedEditText(editDir, segmentsFile, 'segments', editFile);
  if (!segmentsRead.ok) {
    return { ok: false, findings: segmentsRead.findings, editFile, editDir, segmentsFile };
  }
  const loadedSegments = loadYamlWithSchema(segmentsRead.text, SegmentsFileSchema, {
    file: segmentsFile,
    env,
    envAllowedKeyPaths: [],
  });
  if (!loadedSegments.ok) {
    return {
      ok: false,
      findings: toCoreFindings(loadedSegments.findings),
      editFile,
      editDir,
      segmentsFile,
    };
  }
  return {
    ok: true,
    edit: { ...edit, segments: loadedSegments.data },
    editFile,
    editDir,
    segmentsFile,
    locations: loaded.locations,
  };
}
