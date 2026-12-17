import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

import {
  CutroomError,
  benchHostKey,
  compile,
  finding,
  lintPresetEngines,
  loadBenchReportFromDir,
  resolveFontsDir,
  textBanDashes,
} from '@cutroom/core';
import type { Finding, Location } from '@cutroom/core';
import {
  EditSchema,
  PresetSchema,
  ScriptFileSchema,
  SegmentsFileSchema,
  loadYamlWithSchema,
} from '@cutroom/schema';
import type { Edit, YamlSourceLocation } from '@cutroom/schema';
import { lintPersianText } from '@cutroom/text';
import type { HighlightSpan } from '@cutroom/text';

import type { CommandContext, CommandOutcome } from '../render.js';
import { sortFindings } from '../render.js';
import {
  WORKSPACE_FILE_NAME,
  findWorkspace,
  loadBlockManifestsForCompile,
  loadWorkspaceAt,
  readTextFileOrFinding,
  resolveNamedPreset,
  toCoreFindings,
} from './preset.js';
import type { LoadedWorkspace } from './preset.js';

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
    hint: 'Run bash setup.sh in the Cutroom checkout to fetch the pinned caption fonts into assets/fonts, then lint or plan again.',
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
function containedEditReference(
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
function readContainedEditText(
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

/**
 * Accumulator for one lint run: every finding found so far and every file
 * actually checked, threaded through the per-file helpers.
 */
interface LintState {
  /** Findings collected so far, in discovery order (sorted at the end). */
  findings: Finding[];
  /** Absolute paths of files checked, deduplicated by the set. */
  filesChecked: Set<string>;
}

/**
 * Whether a file name is a YAML file (`.yaml` or `.yml`).
 *
 * @param fileName - Base name to test.
 * @returns True for YAML files.
 */
function isYamlFile(fileName: string): boolean {
  return fileName.endsWith('.yaml') || fileName.endsWith('.yml');
}

/**
 * Lists every file below a folder, sorted by path, skipping hidden Cutroom
 * and dependency folders and any explicitly excluded folder.
 *
 * @param dir - Absolute folder to walk.
 * @param excludedDirs - Absolute folders to skip entirely.
 * @returns Sorted absolute file paths.
 */
function walkFiles(dir: string, excludedDirs: ReadonlySet<string>): string[] {
  const found: string[] = [];
  const walk = (currentDir: string): void => {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.cutroom' || entry.name === 'node_modules') {
        continue;
      }
      const entryPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (!excludedDirs.has(entryPath)) {
          walk(entryPath);
        }
      } else if (entry.isFile()) {
        found.push(entryPath);
      }
    }
  };
  walk(dir);
  return found.sort();
}

/**
 * Builds the location `lintPersianText` reports authored caption text
 * at: its file, its YAML line when the loader recorded one, and the key
 * path of the exact value inside that file.
 *
 * @param file - File the text lives in.
 * @param keyPath - Key path of the text value in that file.
 * @param source - Loader-recorded value position, when known.
 * @returns The base location for Persian lint findings.
 */
function persianTextLocation(
  file: string,
  keyPath: string,
  source: YamlSourceLocation | undefined,
): Location {
  return {
    file,
    keyPath,
    ...(source === undefined ? {} : { line: source.line, column: source.column }),
  };
}

/**
 * Validates one `script.yaml` against the canonical script schema (the
 * same `ScriptFileSchema` the match-takes node parses with, so a script
 * lint accepts, object lines with ids and split parts included, is the
 * script matching accepts, and a blank line fails here, not midway
 * through a run), then lints every authored line and split part as
 * caption text, so an em dash or a thousands separator in a spoken line
 * fails lint at its own line instead of reaching a renderer.
 *
 * @param scriptFile - Absolute script path.
 * @param context - Run context (environment for the loader).
 * @param state - Accumulator to fill.
 * @param banDashes - Whether the resolved preset bans dashes (P14.08).
 * @param containedIn - Containing edit folder and file when the script
 *   path must stay inside the edit (path containment check).
 */
function lintScriptFile(
  scriptFile: string,
  context: CommandContext,
  state: LintState,
  banDashes: boolean,
  containedIn?: { editDir: string; editFile: string },
): void {
  state.filesChecked.add(scriptFile);
  const readResult =
    containedIn === undefined
      ? readTextFileOrFinding(scriptFile)
      : readContainedEditText(containedIn.editDir, scriptFile, 'script', containedIn.editFile);
  if (!readResult.ok) {
    state.findings.push(...readResult.findings);
    return;
  }
  const loaded = loadYamlWithSchema(readResult.text, ScriptFileSchema, {
    file: scriptFile,
    env: context.env,
    envAllowedKeyPaths: [],
  });
  if (!loaded.ok) {
    state.findings.push(...toCoreFindings(loaded.findings));
    return;
  }
  const lintAuthoredText = (text: string, keyPath: string): void => {
    state.findings.push(
      ...lintPersianText(text, {
        banDashes,
        location: persianTextLocation(scriptFile, keyPath, loaded.locations[keyPath]),
      }),
    );
  };
  for (const [lineIndex, entry] of loaded.data.entries()) {
    const entryKeyPath = `[${String(lineIndex)}]`;
    if (typeof entry === 'string') {
      lintAuthoredText(entry, entryKeyPath);
      continue;
    }
    lintAuthoredText(entry.text, `${entryKeyPath}.text`);
    for (const [partIndex, part] of (entry.parts ?? []).entries()) {
      lintAuthoredText(part.text, `${entryKeyPath}.parts[${String(partIndex)}].text`);
    }
  }
}

/**
 * Lints the authored caption text of one edit's `captions.overrides`:
 * every replacement group text is Persian-linted at its own key path
 * and file line, with its highlight phrases resolved to spans so the
 * Latin-run split warning fires too. A phrase missing from its group
 * text contributes no span here; chunking validation owns that error.
 *
 * @param edit - Loaded edit whose overrides are linted.
 * @param editFile - Absolute `edit.yaml` path for finding locations.
 * @param locations - Edit-file value positions by key path.
 * @param state - Accumulator to fill.
 * @param banDashes - Whether the resolved preset bans dashes (P14.08).
 */
function lintCaptionOverrides(
  edit: Edit,
  editFile: string,
  locations: Readonly<Record<string, YamlSourceLocation>>,
  state: LintState,
  banDashes: boolean,
): void {
  const overrides = edit.captions?.overrides;
  if (overrides === undefined) {
    return;
  }
  for (const [segmentId, groups] of Object.entries(overrides)) {
    for (const [groupIndex, group] of groups.entries()) {
      const text = group[1];
      const highlights: HighlightSpan[] = [];
      const searchFromByPhrase = new Map<string, number>();
      for (const [phrase, tone] of Object.entries(group[2]?.highlight ?? {})) {
        const searchFrom = searchFromByPhrase.get(phrase) ?? 0;
        const start = text.indexOf(phrase, searchFrom);
        if (start >= 0) {
          highlights.push({ start, end: start + phrase.length, tone });
          searchFromByPhrase.set(phrase, start + phrase.length);
        }
      }
      const keyPath = `captions.overrides.${segmentId}[${String(groupIndex)}][1]`;
      state.findings.push(
        ...lintPersianText(text, {
          highlights,
          banDashes,
          location: persianTextLocation(editFile, keyPath, locations[keyPath]),
        }),
      );
    }
  }
}

/**
 * Validates one external segments file into the lint state.
 *
 * @param segmentsFile - Absolute segments path.
 * @param context - Run context (environment for the loader).
 * @param state - Accumulator to fill.
 */
function lintSegmentsFile(segmentsFile: string, context: CommandContext, state: LintState): void {
  state.filesChecked.add(segmentsFile);
  const readResult = readTextFileOrFinding(segmentsFile);
  if (!readResult.ok) {
    state.findings.push(...readResult.findings);
    return;
  }
  const loaded = loadYamlWithSchema(readResult.text, SegmentsFileSchema, {
    file: segmentsFile,
    env: context.env,
    envAllowedKeyPaths: [],
  });
  if (!loaded.ok) {
    state.findings.push(...toCoreFindings(loaded.findings));
  }
}

/**
 * Lints one workspace file and returns the workspace when it is valid, so
 * the caller can walk its preset folder with the configured paths.
 *
 * @param dir - Absolute folder holding the workspace file.
 * @param context - Run context (environment for the loader).
 * @param state - Accumulator to fill.
 * @returns The loaded workspace, or undefined when it did not validate.
 */
function lintWorkspaceFile(
  dir: string,
  context: CommandContext,
  state: LintState,
): LoadedWorkspace | undefined {
  const file = join(dir, WORKSPACE_FILE_NAME);
  state.filesChecked.add(file);
  const loaded = loadWorkspaceAt(dir, context.env);
  if (!loaded.ok) {
    state.findings.push(...loaded.findings);
    return undefined;
  }
  return loaded.workspace;
}

/**
 * Reads the licence allow list the engine lint judges preset engine
 * choices against (`scripts/licences.allow.json` in the install
 * checkout). A missing or malformed file reads as undefined, which
 * skips only the licence check instead of failing every lint on an
 * install that does not carry the file.
 *
 * @param repoRoot - Cutroom install checkout root.
 * @returns The allowed licence strings, or undefined when unreadable.
 */
function allowedEngineLicences(repoRoot: string): readonly string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(repoRoot, 'scripts', 'licences.allow.json'), 'utf8'),
    );
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    const allowed: unknown = (parsed as Record<string, unknown>).allowedLicences;
    if (!Array.isArray(allowed)) {
      return undefined;
    }
    return allowed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return undefined;
  }
}

/**
 * Lints one preset file against the preset schema and, when its name is
 * known, resolves it over its extends chain so a missing parent or a cycle
 * is reported here rather than at plan time.
 *
 * @param presetFile - Absolute preset path.
 * @param presetName - `<creator>/<kind>` name, when derivable.
 * @param startDir - Folder the workspace search starts from for resolving.
 * @param context - Run context.
 * @param state - Accumulator to fill.
 */
function lintPresetFile(
  presetFile: string,
  presetName: string | undefined,
  startDir: string,
  context: CommandContext,
  state: LintState,
): void {
  state.filesChecked.add(presetFile);
  const readResult = readTextFileOrFinding(presetFile);
  if (!readResult.ok) {
    state.findings.push(...readResult.findings);
    return;
  }
  const loaded = loadYamlWithSchema(readResult.text, PresetSchema, {
    file: presetFile,
    env: context.env,
    envAllowedKeyPaths: [],
  });
  if (!loaded.ok) {
    state.findings.push(...toCoreFindings(loaded.findings));
    return;
  }
  // Preset engine choices (task P8.01): the `nodes` selections are
  // judged here, in the file that sets them, so an unknown engine or
  // a banned licence fails lint at its own line instead of at run.
  // The bench is filtered by this machine's host key, so a bench
  // measured on another host never fails (or passes) a choice here.
  const benchHost = benchHostKey();
  state.findings.push(
    ...lintPresetEngines(loaded.data.nodes, {
      file: presetFile,
      locations: loaded.locations,
      allowedLicences: allowedEngineLicences(context.repoRoot),
      bench: loadBenchReportFromDir(join(context.repoRoot, 'bench'), benchHost),
      host: benchHost,
    }),
  );
  if (presetName !== undefined) {
    const resolution = resolveNamedPreset(presetName, {
      startDir,
      cwd: context.cwd,
      repoRoot: context.repoRoot,
      env: context.env,
      ...(context.workspaceDir !== undefined ? { workspaceDir: context.workspaceDir } : {}),
    });
    if (!resolution.ok) {
      state.findings.push(...resolution.findings);
    }
  }
}

/**
 * Derives the `<creator>/<kind>` name of a preset file below a presets
 * folder, or undefined when the file is not below it.
 *
 * @param presetFile - Absolute preset path.
 * @param presetsDir - Absolute presets folder.
 * @returns The preset name, or undefined.
 */
function presetNameBelow(presetFile: string, presetsDir: string): string | undefined {
  const prefix = presetsDir.endsWith(sep) ? presetsDir : `${presetsDir}${sep}`;
  if (!presetFile.startsWith(prefix)) {
    return undefined;
  }
  const relativePath = presetFile.slice(prefix.length).replace(/\.ya?ml$/, '');
  return relativePath.split(sep).join('/');
}

/**
 * Lints one edit file end to end: schema (with external segments merged),
 * its script reference and authored caption overrides (Persian text
 * rules), its preset resolution, and a compile pass so semantic
 * problems (unknown sources, broken anchors) surface at lint time
 * instead of at run time.
 *
 * @param editFile - Absolute `edit.yaml` path.
 * @param context - Run context.
 * @param state - Accumulator to fill.
 */
function lintEditFile(editFile: string, context: CommandContext, state: LintState): void {
  state.filesChecked.add(editFile);
  const loaded = loadEditWithSegments(editFile, context.env);
  if (loaded.segmentsFile !== undefined) {
    state.filesChecked.add(loaded.segmentsFile);
  }
  if (!loaded.ok) {
    state.findings.push(...loaded.findings);
    return;
  }
  const { edit, editDir } = loaded;
  const explicitDir =
    context.workspaceDir === undefined ? undefined : resolve(context.cwd, context.workspaceDir);
  const resolution = resolveNamedPreset(edit.preset, {
    startDir: editDir,
    cwd: context.cwd,
    repoRoot: context.repoRoot,
    env: context.env,
    ...(context.workspaceDir !== undefined ? { workspaceDir: context.workspaceDir } : {}),
    ...(edit.overrides !== undefined ? { overrides: edit.overrides } : {}),
  });
  // The dash ban is a preset key since P14.08: resolved presets default
  // it on for Persian and off otherwise. A missing preset keeps the old
  // strict default here, so a broken preset never hides a dash problem.
  // Resolution runs before the script and caption text lint so both
  // authored-text paths see the same resolved value; its own findings
  // still join the report after the text findings, as before.
  const banDashes = resolution.ok ? textBanDashes(resolution.resolved.value) : true;
  if (edit.script !== undefined) {
    const containedScript = containedEditReference(editDir, edit.script, 'script', editFile);
    const scriptFile = containedScript.path;
    if (containedScript.finding !== undefined) {
      state.findings.push(containedScript.finding);
    } else if (!existsSync(scriptFile)) {
      state.findings.push(
        finding(PATH_NOT_FOUND_CODE, {
          message: `Script file '${edit.script}' was not found.`,
          hint: `Create ${scriptFile}, or fix the script path in edit.yaml.`,
          location: { file: editFile, keyPath: 'script' },
          data: { path: scriptFile },
        }),
      );
    } else {
      lintScriptFile(scriptFile, context, state, banDashes, { editDir, editFile });
    }
  }
  lintCaptionOverrides(edit, loaded.editFile, loaded.locations, state, banDashes);
  if (!resolution.ok) {
    state.findings.push(...resolution.findings);
    return;
  }
  const workspaceLoad = findWorkspace(editDir, explicitDir, context.env);
  // A libass preset burns with the install fonts; an unfetched
  // assets/fonts must refuse here instead of passing blindly into a
  // silent system-font fallback (finding 7, round 2). The folder is
  // configuration (task P14.08): CUTROOM_FONTS_DIR wins over the
  // install checkout's assets/fonts.
  const fontsDir = resolveFontsDir(context.repoRoot, context.env);
  if (resolution.resolved.value.captions?.engine === 'libass') {
    const fontsFinding = installFontsFinding(fontsDir);
    if (fontsFinding !== undefined) {
      state.findings.push(fontsFinding);
      return;
    }
  }
  try {
    compile(edit, resolution.resolved, {
      editDir,
      // The configured install fonts folder (task P3.08 review,
      // finding 4): a libass preset needs it to compile at all.
      fontsDir,
      ...(workspaceLoad.ok ? { workspace: { paths: workspaceLoad.workspace.data.paths } } : {}),
      // Loaded block manifests for the cues node (finding 1), so
      // lint compiles the same cues params a run executes.
      blockManifests: loadBlockManifestsForCompile(
        {
          builtinBlocksDir: join(context.repoRoot, 'blocks'),
          ...(workspaceLoad.ok
            ? {
                workspaceBlocksDir: join(
                  workspaceLoad.workspace.dir,
                  workspaceLoad.workspace.data.paths.blocks,
                ),
              }
            : {}),
        },
        context.env,
      ),
    });
  } catch (error) {
    if (error instanceof CutroomError) {
      state.findings.push(error.finding);
      return;
    }
    throw error;
  }
}

/**
 * Builds the finding for a lint target file Cutroom cannot classify.
 *
 * @param file - Absolute path of the unclassifiable file.
 * @returns The error finding.
 */
function unsupportedLintFile(file: string): Finding {
  return finding(INVALID_VALUE_CODE, {
    message: `Cannot lint ${basename(file)}: it is not a workspace, preset, edit, script or segments file.`,
    hint: 'Pass a workspace folder, an edit folder, edit.yaml, a preset file, cutroom.workspace.yaml, script.yaml or segments.yaml.',
    location: { file },
    data: { path: file },
  });
}

/**
 * Lints one file target by its role: workspace, edit, script, segments or
 * preset (recognised from the workspace it sits in).
 *
 * @param file - Absolute target path.
 * @param context - Run context.
 * @param state - Accumulator to fill.
 */
function lintSingleFile(file: string, context: CommandContext, state: LintState): void {
  const fileName = basename(file);
  if (fileName === WORKSPACE_FILE_NAME) {
    lintWorkspaceFile(dirname(file), context, state);
    return;
  }
  if (fileName === 'edit.yaml') {
    lintEditFile(file, context, state);
    return;
  }
  if (fileName === 'script.yaml') {
    // A standalone script has no preset to resolve, so the dash ban
    // keeps its strict default (P14.08).
    lintScriptFile(file, context, state, true);
    return;
  }
  if (fileName === 'segments.yaml') {
    lintSegmentsFile(file, context, state);
    return;
  }
  const explicitDir =
    context.workspaceDir === undefined ? undefined : resolve(context.cwd, context.workspaceDir);
  const workspaceLoad = findWorkspace(dirname(file), explicitDir, context.env);
  if (workspaceLoad.ok) {
    const presetsDir = join(
      workspaceLoad.workspace.dir,
      workspaceLoad.workspace.data.paths.presets,
    );
    const presetName = presetNameBelow(file, presetsDir);
    if (presetName !== undefined) {
      lintPresetFile(file, presetName, workspaceLoad.workspace.dir, context, state);
      return;
    }
  }
  state.filesChecked.add(file);
  state.findings.push(unsupportedLintFile(file));
}

/**
 * Lints a folder target: the workspace at its root when there is one (its
 * workspace file, every preset below its presets folder, and every edit
 * below it outside those folders), otherwise every edit below it.
 *
 * @param dir - Absolute target folder.
 * @param context - Run context.
 * @param state - Accumulator to fill.
 */
function lintDirectory(dir: string, context: CommandContext, state: LintState): void {
  const excludedDirs = new Set<string>();
  if (existsSync(join(dir, WORKSPACE_FILE_NAME))) {
    const workspace = lintWorkspaceFile(dir, context, state);
    const presetsDir =
      workspace === undefined ? join(dir, 'presets') : join(dir, workspace.data.paths.presets);
    const blocksDir =
      workspace === undefined ? join(dir, 'blocks') : join(dir, workspace.data.paths.blocks);
    if (existsSync(presetsDir)) {
      for (const presetFile of walkFiles(presetsDir, new Set<string>())) {
        if (isYamlFile(basename(presetFile))) {
          lintPresetFile(presetFile, presetNameBelow(presetFile, presetsDir), dir, context, state);
        }
      }
    }
    excludedDirs.add(presetsDir);
    excludedDirs.add(blocksDir);
  }
  const editFiles = walkFiles(dir, excludedDirs).filter(
    (candidate) => basename(candidate) === 'edit.yaml',
  );
  if (editFiles.length === 0 && !existsSync(join(dir, WORKSPACE_FILE_NAME))) {
    state.findings.push(
      finding(PATH_NOT_FOUND_CODE, {
        message: `No workspace or edit found in ${dir}.`,
        hint: 'Pass a workspace folder with cutroom.workspace.yaml, an edit folder with edit.yaml, or a single file.',
        location: { file: dir },
        data: { path: dir },
      }),
    );
    return;
  }
  for (const editFile of editFiles) {
    lintEditFile(editFile, context, state);
  }
}

/**
 * Runs `cutroom lint [path]`: statically checks a workspace, preset, edit
 * or single file, collecting every finding at once, sorted by file and
 * line. Nothing is executed and no media file is touched, so a lint pass
 * stays fast enough for the under-a-second budget. This file runs long
 * because lint also owns the edit/segments loading that `plan` reuses, so
 * both commands see identical files; the dedupe pass at the end is what
 * keeps a problem reached by two paths (preset linted directly and while
 * resolving an edit) reported once.
 *
 * @param args - Optional lint target path.
 * @param context - Run context.
 * @returns The outcome: sorted findings and the files checked.
 */
export function lintCommand(args: { path?: string }, context: CommandContext): CommandOutcome {
  const command = 'lint';
  const targetPath = resolve(context.cwd, args.path ?? '.');
  const state: LintState = { findings: [], filesChecked: new Set<string>() };
  if (!existsSync(targetPath)) {
    return {
      command,
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `Lint path ${targetPath} does not exist.`,
          hint: 'Check the path, or pass --workspace <dir> for the workspace folder.',
          location: { file: targetPath },
          data: { path: targetPath },
        }),
      ],
    };
  }
  if (statSync(targetPath).isFile()) {
    lintSingleFile(targetPath, context, state);
  } else {
    lintDirectory(targetPath, context, state);
  }

  // The same file can be reached twice (a preset linted directly and again
  // while resolving an edit); report each distinct problem once.
  const seenFindings = new Set<string>();
  const uniqueFindings: Finding[] = [];
  for (const item of state.findings) {
    const dedupeKey = JSON.stringify([
      item.code,
      item.location?.file ?? '',
      item.location?.line ?? 0,
      item.location?.column ?? 0,
      item.location?.keyPath ?? '',
      item.message,
    ]);
    if (!seenFindings.has(dedupeKey)) {
      seenFindings.add(dedupeKey);
      uniqueFindings.push(item);
    }
  }
  const filesChecked = [...state.filesChecked].sort();
  const checkedCount = filesChecked.length;
  return {
    command,
    result: { filesChecked },
    findings: sortFindings(uniqueFindings),
    humanLines: [`Checked ${String(checkedCount)} ${checkedCount === 1 ? 'file' : 'files'}.`],
  };
}
