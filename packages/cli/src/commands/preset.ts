import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

import { CutwrightError, explainPreset, finding, resolvePreset } from '@cutwright/core';
import type { Finding, PresetExplanation, Resolved } from '@cutwright/core';
import { discoverBlocks } from '@cutwright/graphics';
import {
  PresetSchema,
  WorkspaceSchema,
  loadYaml,
  loadYamlWithSchema,
  suggest,
} from '@cutwright/schema';
import type { LoadFinding, Preset, Workspace } from '@cutwright/schema';

import type { CommandContext, CommandOutcome } from '../render.js';

/** Workspace file name every lookup walks up looking for. */
export const WORKSPACE_FILE_NAME = 'cutwright.workspace.yaml';

/** Finding code for a preset name that is not `<creator>/<kind>`. */
const USAGE_FINDING_CODE = 'CR-E8001';
/** Finding code for a preset file or folder that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a file that cannot be read. */
const FILE_IO_CODE = 'CR-E8004';
/** Finding code for an `extends` value that is not a preset name. */
const INVALID_EXTENDS_CODE = 'CR-E1203';
/** Finding code for a preset name with no preset behind it. */
const PRESET_NOT_FOUND_CODE = 'CR-E1202';

/**
 * A loaded workspace: its folder, its file, and the validated contents.
 */
export interface LoadedWorkspace {
  /** Absolute folder holding `cutwright.workspace.yaml`. */
  dir: string;
  /** Absolute path of the workspace file. */
  file: string;
  /** Validated workspace contents (paths env-expanded for I/O). */
  data: Workspace;
  /**
   * The workspace file's `paths.presets` exactly as written, before
   * `${VAR}` expansion. Diagnostics quote this raw path and its
   * variable names; the expanded value is used only to read files
   * (R5b P1 major 9).
   */
  rawPathsPresets?: string;
}

/**
 * Result of locating and loading a workspace: the workspace, or every
 * finding that stopped the load (a missing file or a schema failure).
 */
export type WorkspaceLoad =
  { ok: true; workspace: LoadedWorkspace } | { ok: false; findings: Finding[] };

/**
 * Options for {@link resolveNamedPreset}: where to look for a workspace and
 * which preset layers to layer on top of the named preset.
 */
export interface ResolvePresetOptions {
  /** Folder to start the upward workspace search from. */
  startDir: string;
  /** `--workspace` value as given, resolved against `cwd` when present. */
  workspaceDir?: string;
  /** Working directory `--workspace` resolves against. */
  cwd: string;
  /** Cutwright checkout root holding the built-in base presets. */
  repoRoot: string;
  /** Environment for `${VAR}` expansion in the workspace file. */
  env: Readonly<Record<string, string | undefined>>;
  /** Edit overrides merged as the last (`edit`) layer, when given. */
  overrides?: Readonly<Record<string, unknown>>;
}

/**
 * Result of resolving a named preset: the resolved preset with origins, or
 * every finding that stopped resolution (missing files, schema failures,
 * preset merge refusals from `resolvePreset`).
 */
export type PresetResolution =
  { ok: true; resolved: Resolved<Preset> } | { ok: false; findings: Finding[] };

/**
 * Converts loader findings from `@cutwright/schema` into core findings by
 * adding the generated docs page for each code. The loader already shapes
 * its findings like core findings (same codes, messages, hints and
 * locations), so this only stamps the docs link the registry expects.
 *
 * @param loadFindings - Findings from `loadYaml` or `loadYamlWithSchema`.
 * @returns The same findings as core `Finding` values.
 */
export function toCoreFindings(loadFindings: readonly LoadFinding[]): Finding[] {
  return loadFindings.map((item) => ({
    code: item.code,
    severity: item.severity,
    message: item.message,
    hint: item.hint,
    location: item.location,
    docs: `docs/findings/${item.code}.md`,
    ...(item.data !== undefined ? { data: item.data } : {}),
  }));
}

/**
 * Extracts the raw (unexpanded) `paths.presets` string from one
 * workspace file text, for diagnostics. Expansion is disabled for
 * this read, so `${VAR}` references stay as written; any finding the
 * raw read raises is irrelevant here and discarded.
 *
 * @param text - Workspace file text.
 * @returns The raw presets path, or undefined when the shape is absent.
 */
function rawPresetsPathFromWorkspaceText(text: string): string | undefined {
  const parsed = loadYaml(text, { env: {}, envAllowedKeyPaths: [] });
  const data: unknown = parsed.data;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return undefined;
  }
  const paths: unknown = (data as { paths?: unknown }).paths;
  if (typeof paths !== 'object' || paths === null || Array.isArray(paths)) {
    return undefined;
  }
  const presets: unknown = (paths as { presets?: unknown }).presets;
  return typeof presets === 'string' ? presets : undefined;
}

/**
 * Rewrites findings so an env-expanded filesystem path never reaches
 * diagnostics (R5b P1 major 9): every occurrence of the expanded path
 * in messages, hints, locations and data becomes the raw display path
 * (which keeps its `${VAR}` names). The expanded path itself stays
 * available to the caller for filesystem I/O only.
 *
 * @param findings - Findings that may quote the expanded path.
 * @param expandedPath - Expanded absolute path to replace.
 * @param displayPath - Raw path shown instead.
 * @returns The rewritten findings (the input list when nothing differs).
 */
function withDisplayPath(
  findings: readonly Finding[],
  expandedPath: string,
  displayPath: string,
): Finding[] {
  if (expandedPath === displayPath) {
    return [...findings];
  }
  const scrubText = (text: string): string => text.replaceAll(expandedPath, displayPath);
  const scrubValue = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return scrubText(value);
    }
    if (Array.isArray(value)) {
      return value.map((item) => scrubValue(item));
    }
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([entryKey, entryValue]) => [entryKey, scrubValue(entryValue)]),
      );
    }
    return value;
  };
  return findings.map((item) => ({
    ...item,
    message: scrubText(item.message),
    hint: scrubText(item.hint),
    ...(item.location === undefined
      ? {}
      : {
          location: {
            ...item.location,
            ...(item.location.file === undefined ? {} : { file: scrubText(item.location.file) }),
          },
        }),
    ...(item.data === undefined ? {} : { data: scrubValue(item.data) as Record<string, unknown> }),
  }));
}

/**
 * Reads one text file, or reports the failure as a `CR-E8004` finding
 * instead of throwing a raw filesystem error at the user.
 *
 * @param path - Absolute file path to read.
 * @returns The file text, or the finding that stopped the read.
 */
export function readTextFileOrFinding(
  path: string,
): { ok: true; text: string } | { ok: false; findings: Finding[] } {
  try {
    return { ok: true, text: readFileSync(path, 'utf8') };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot read ${path}: ${detail}`,
          hint: `Check that ${path} exists and is readable, then run the command again.`,
          location: { file: path },
          data: { path },
        }),
      ],
    };
  }
}

/**
 * Canonicalizes a path whose tail may not exist yet. `realpathSync` needs
 * an existing path, so the nearest existing ancestor is realpathed and the
 * missing tail is appended unchanged. Without this, a workspace reached
 * through a symlinked folder (for example a symlinked temp root) compares
 * a realpathed workspace folder against a non-realpathed `blocks` path and
 * falsely reports that the folder escapes the workspace.
 *
 * @param candidatePath - Path to canonicalize.
 * @returns The canonical path, with any missing tail preserved.
 */
function canonicalPathFor(candidatePath: string): string {
  const missingTail: string[] = [];
  let existingPath = resolve(candidatePath);
  while (!existsSync(existingPath)) {
    const parentPath = dirname(existingPath);
    if (parentPath === existingPath) {
      break;
    }
    missingTail.unshift(basename(existingPath));
    existingPath = parentPath;
  }
  let canonicalExistingPath = existingPath;
  try {
    canonicalExistingPath = realpathSync(existingPath);
  } catch {
    // Keep the resolved path: the boundary check below still applies.
  }
  return join(canonicalExistingPath, ...missingTail);
}

/**
 * Loads and validates the workspace file in one folder.
 *
 * @param dir - Absolute folder that should hold the workspace file.
 * @param env - Environment for `${VAR}` expansion (allowed in `fixtures`
 *   and `paths`, per architecture section 3.1).
 * @returns The loaded workspace, or a not-found / schema finding set.
 */
export function loadWorkspaceAt(
  dir: string,
  env: Readonly<Record<string, string | undefined>>,
): WorkspaceLoad {
  const file = join(dir, WORKSPACE_FILE_NAME);
  if (!existsSync(file)) {
    return {
      ok: false,
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `No ${WORKSPACE_FILE_NAME} found in ${dir}.`,
          hint: `Run cutwright init ${dir} to create a workspace there, or pass --workspace <dir>.`,
          location: { file },
          data: { path: file },
        }),
      ],
    };
  }
  const readResult = readTextFileOrFinding(file);
  if (!readResult.ok) {
    return readResult;
  }
  const loaded = loadYamlWithSchema(readResult.text, WorkspaceSchema, { file, env });
  if (!loaded.ok) {
    return { ok: false, findings: toCoreFindings(loaded.findings) };
  }
  // Workspace preset and block folders stay inside the workspace
  // folder: a scoped MCP lint (or any lint under an edit boundary) must
  // never follow a workspace config path outside that boundary, and a
  // symlinked folder cannot redirect the walk either.
  const canonicalDir = canonicalPathFor(dir);
  for (const keyPath of ['paths.presets', 'paths.blocks'] as const) {
    const relativeValue =
      keyPath === 'paths.presets' ? loaded.data.paths.presets : loaded.data.paths.blocks;
    const resolvedPath = resolve(dir, relativeValue);
    const canonicalPath = canonicalPathFor(resolvedPath);
    if (canonicalPath !== canonicalDir && !canonicalPath.startsWith(`${canonicalDir}${sep}`)) {
      return {
        ok: false,
        findings: [
          finding('CR-E1104', {
            message: `The workspace ${keyPath} folder '${relativeValue}' resolves outside the workspace folder.`,
            hint: `Set ${keyPath} to a folder inside ${dir}.`,
            location: { file, keyPath },
            data: { path: resolvedPath },
          }),
        ],
      };
    }
  }
  const rawPathsPresets = rawPresetsPathFromWorkspaceText(readResult.text);
  return {
    ok: true,
    workspace: {
      dir,
      file,
      data: loaded.data,
      ...(rawPathsPresets === undefined ? {} : { rawPathsPresets }),
    },
  };
}

/**
 * Finds the workspace for a run: the `--workspace` folder when given,
 * otherwise the first folder at or above `startDir` holding a workspace
 * file. Walking up is what lets `lint` and `plan` run from inside an edit
 * folder without naming the workspace every time.
 *
 * @param startDir - Absolute folder to start searching from.
 * @param explicitDir - Absolute `--workspace` folder, when given.
 * @param env - Environment for `${VAR}` expansion in the workspace file.
 * @returns The loaded workspace, or the findings that stopped the search.
 */
export function findWorkspace(
  startDir: string,
  explicitDir: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): WorkspaceLoad {
  if (explicitDir !== undefined) {
    return loadWorkspaceAt(explicitDir, env);
  }
  let currentDir = startDir;
  for (;;) {
    if (existsSync(join(currentDir, WORKSPACE_FILE_NAME))) {
      return loadWorkspaceAt(currentDir, env);
    }
    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) {
      break;
    }
    currentDir = parentDir;
  }
  return {
    ok: false,
    findings: [
      finding(PATH_NOT_FOUND_CODE, {
        message: `No ${WORKSPACE_FILE_NAME} found at or above ${startDir}.`,
        hint: 'Run cutwright init <dir> to create a workspace, or pass --workspace <dir>.',
        location: { file: startDir },
        data: { path: startDir },
      }),
    ],
  };
}

/**
 * Parses a preset name `<creator>/<kind>`: exactly two non-empty segments,
 * neither a dot segment (so a name can never escape the presets folder).
 * The kind segment is not restricted to `reel`/`story` here: a name like
 * `demo/nope` is well-shaped but matches no preset file, which is a
 * not-found finding (`CR-E1202`), not a usage error.
 *
 * @param presetName - Name as given, for example `demo/reel`.
 * @returns The creator and kind, or undefined when the shape is wrong.
 */
export function parsePresetName(presetName: string): { creator: string; kind: string } | undefined {
  const segments = presetName.split('/');
  if (segments.length !== 2) {
    return undefined;
  }
  const creator = segments[0] ?? '';
  const kind = segments[1] ?? '';
  const unsafe = (segment: string): boolean =>
    segment === '' || segment === '.' || segment === '..' || segment.trim() !== segment;
  if (unsafe(creator) || unsafe(kind)) {
    return undefined;
  }
  return { creator, kind };
}

/**
 * Lists every preset name a workspace (plus the built-ins) offers, for
 * "did you mean" suggestions when a name matches nothing.
 *
 * @param workspace - Loaded workspace, when one was found.
 * @returns Sorted preset names such as `base/reel` and `demo/reel`.
 */
function availablePresetNames(workspace: LoadedWorkspace | undefined): string[] {
  const names = new Set<string>(['base/reel', 'base/story']);
  const presetsDir =
    workspace === undefined ? undefined : join(workspace.dir, workspace.data.paths.presets);
  if (presetsDir !== undefined && existsSync(presetsDir)) {
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const entryPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(entryPath);
        } else if (entry.name.endsWith('.yaml') || entry.name.endsWith('.yml')) {
          const relative = entryPath.slice(presetsDir.length + 1);
          const withoutExt = relative.replace(/\.ya?ml$/, '');
          names.add(withoutExt.split(sep).join('/'));
        }
      }
    };
    walk(presetsDir);
  }
  return [...names].sort();
}

/**
 * Collects the preset layers behind one name by walking its `extends`
 * chain: the named preset first, then each parent, built-ins from the
 * checkout's `presets/base`, workspace presets from the workspace folder.
 * A cycle stops the walk with both layers collected so `resolvePreset`
 * reports it with its own wording. This function runs long because the
 * walk, the file loads and the not-found suggestions must all see the
 * same chain together.
 *
 * @param presetName - Creator or base preset name to start from.
 * @param workspace - Loaded workspace, when the name is not a built-in.
 * @param repoRoot - Cutwright checkout root holding `presets/base`.
 * @param env - Environment handed to the YAML loader (expansion is
 *   allowed nowhere in preset files, only in workspace paths).
 * @returns The layers in collection order, or the findings that stopped it.
 */
function collectPresetLayers(
  presetName: string,
  workspace: LoadedWorkspace | undefined,
  repoRoot: string,
  env: Readonly<Record<string, string | undefined>>,
): { ok: true; layers: { name: string; data: unknown }[] } | { ok: false; findings: Finding[] } {
  const layersByName = new Map<string, unknown>();
  const pendingNames: string[] = [presetName];
  while (pendingNames.length > 0) {
    const currentName = pendingNames.pop() ?? '';
    if (layersByName.has(currentName)) {
      continue;
    }
    const parsedName = parsePresetName(currentName);
    if (parsedName === undefined) {
      return {
        ok: false,
        findings: [
          finding(INVALID_EXTENDS_CODE, {
            message: `Preset name '${currentName}' is not a <creator>/<kind> name.`,
            hint: 'Name presets as <creator>/<kind>, for example demo/reel or base/reel.',
            data: { preset: currentName },
          }),
        ],
      };
    }
    const filePath =
      parsedName.creator === 'base'
        ? join(repoRoot, 'presets/base', `${parsedName.kind}.yaml`)
        : workspace === undefined
          ? undefined
          : join(
              workspace.dir,
              workspace.data.paths.presets,
              parsedName.creator,
              `${parsedName.kind}.yaml`,
            );
    if (filePath === undefined) {
      return {
        ok: false,
        findings: [
          finding(PATH_NOT_FOUND_CODE, {
            message: `Preset '${currentName}' needs a workspace, and none was found.`,
            hint: 'Pass --workspace <dir> or run from inside a workspace folder.',
            data: { preset: currentName },
          }),
        ],
      };
    }
    // Diagnostics quote the raw path (with its `${VAR}` names) made
    // absolute against the workspace folder, so it still identifies
    // the same file a direct lint check names; the expanded filePath
    // above is for I/O only and its values never reach a finding.
    const displayFilePath =
      parsedName.creator === 'base' || workspace === undefined
        ? filePath
        : resolve(
            workspace.dir,
            workspace.rawPathsPresets ?? workspace.data.paths.presets,
            parsedName.creator,
            `${parsedName.kind}.yaml`,
          );
    if (!existsSync(filePath)) {
      const suggestions = suggest(currentName, availablePresetNames(workspace));
      const [firstSuggestion] = suggestions;
      return {
        ok: false,
        findings: [
          finding(PRESET_NOT_FOUND_CODE, {
            message: `Preset '${currentName}' was not found (looked for ${displayFilePath}).`,
            hint:
              firstSuggestion !== undefined
                ? `Did you mean '${firstSuggestion}'?`
                : `Create ${displayFilePath} in the workspace, or fix the preset name.`,
            location: { file: displayFilePath },
            data: { preset: currentName, path: displayFilePath, suggestions },
          }),
        ],
      };
    }
    const readResult = readTextFileOrFinding(filePath);
    if (!readResult.ok) {
      return {
        ok: false,
        findings: withDisplayPath(readResult.findings, filePath, displayFilePath),
      };
    }
    const loaded = loadYamlWithSchema(readResult.text, PresetSchema, {
      file: displayFilePath,
      env,
      envAllowedKeyPaths: [],
    });
    if (!loaded.ok) {
      return {
        ok: false,
        findings: withDisplayPath(toCoreFindings(loaded.findings), filePath, displayFilePath),
      };
    }
    layersByName.set(currentName, loaded.data);
    const parentName = loaded.data.extends;
    if (typeof parentName === 'string' && parentName.trim() !== '') {
      pendingNames.push(parentName.trim());
    }
  }
  return {
    ok: true,
    layers: [...layersByName.entries()].map(([name, data]) => ({ name, data })),
  };
}

/**
 * Resolves a named preset (built-in or workspace) into its effective value
 * with per-key origins, optionally with an edit's `overrides` merged as
 * the last layer. This one path backs `preset explain`, `lint` and `plan`,
 * so all three agree on which layer set every key. This file runs long
 * because workspace discovery, preset-file loading and the extends walk
 * are shared by those three commands; splitting them would let the paths
 * drift apart.
 *
 * @param presetName - Preset name such as `demo/reel` or `base/reel`.
 * @param options - Workspace search folders, checkout root and overrides.
 * @returns The resolved preset, or every finding that stopped resolution.
 */
export function resolveNamedPreset(
  presetName: string,
  options: ResolvePresetOptions,
): PresetResolution {
  const parsedName = parsePresetName(presetName);
  if (parsedName === undefined) {
    return {
      ok: false,
      findings: [
        finding(USAGE_FINDING_CODE, {
          message: `Preset name '${presetName}' must look like <creator>/<kind>.`,
          hint: 'Use a name such as demo/reel, demo/story or base/reel.',
          data: { preset: presetName },
        }),
      ],
    };
  }

  let workspace: LoadedWorkspace | undefined;
  if (parsedName.creator !== 'base') {
    const explicitDir =
      options.workspaceDir === undefined ? undefined : resolve(options.cwd, options.workspaceDir);
    const workspaceLoad = findWorkspace(options.startDir, explicitDir, options.env);
    if (!workspaceLoad.ok) {
      return workspaceLoad;
    }
    workspace = workspaceLoad.workspace;
  }

  const collected = collectPresetLayers(presetName, workspace, options.repoRoot, options.env);
  if (!collected.ok) {
    return collected;
  }
  const layers = [...collected.layers];
  if (options.overrides !== undefined && Object.keys(options.overrides).length > 0) {
    layers.push({ name: 'edit', data: options.overrides });
  }
  try {
    return { ok: true, resolved: resolvePreset(layers) };
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { ok: false, findings: [error.finding] };
    }
    throw error;
  }
}

/**
 * Formats one explained preset value for a human line: JSON spelling, so
 * strings stay quoted and arrays stay on one line.
 *
 * @param value - The explained leaf value.
 * @returns Its JSON text, or `undefined` for a missing value.
 */
function formatPresetValue(value: unknown): string {
  return value === undefined ? 'undefined' : JSON.stringify(value);
}

/**
 * Runs `cutwright preset explain <creator>/<kind> [--key <keyPath>]`: resolves
 * the preset and lists each effective key with the layer that set it,
 * narrowed to one key subtree when `--key` is given.
 *
 * @param args - Preset name and optional key path.
 * @param context - Run context (cwd, workspace, checkout root).
 * @returns The command outcome for the renderer.
 */
export function presetExplainCommand(
  args: { presetName: string; key?: string },
  context: CommandContext,
): CommandOutcome {
  const command = 'preset explain';
  const resolution = resolveNamedPreset(args.presetName, {
    startDir: context.cwd,
    cwd: context.cwd,
    repoRoot: context.repoRoot,
    env: context.env,
    ...(context.workspaceDir !== undefined ? { workspaceDir: context.workspaceDir } : {}),
  });
  if (!resolution.ok) {
    return { command, findings: resolution.findings };
  }
  let explanation: PresetExplanation;
  try {
    explanation =
      args.key === undefined
        ? explainPreset(resolution.resolved)
        : explainPreset(resolution.resolved, args.key);
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }
  return {
    command,
    result: {
      preset: args.presetName,
      ...(explanation.keyPath !== undefined ? { keyPath: explanation.keyPath } : {}),
      entries: explanation.entries,
    },
    findings: [],
    humanLines: explanation.entries.map(
      (entry) => `${entry.keyPath}: ${formatPresetValue(entry.value)} (${entry.origin})`,
    ),
  };
}

/**
 * Loads the block manifests a compiled plan's `cues` node needs, for
 * the compiler's `blockManifests` option (task P6.09 fix round,
 * finding 1): discovery lives in `@cutwright/graphics`, which core
 * cannot import, so the CLI boundary loads clean manifests (parsed,
 * no findings) from the built-in and workspace blocks folders and
 * hands the plain objects to the compiler, the `fontsManifest`
 * precedent. Broken blocks stay out: `blocks lint` owns their
 * findings, and a cue naming one fails as an unknown block.
 *
 * @param roots - Built-in and workspace blocks folders.
 * @param env - Environment for `${VAR}` expansion in manifests.
 * @returns Clean block manifests as plain JSON objects, in
 *   discovery order (workspace blocks shadow built-in ones).
 */
export function loadBlockManifestsForCompile(
  roots: { builtinBlocksDir?: string; workspaceBlocksDir?: string },
  env: Readonly<Record<string, string | undefined>>,
): Record<string, unknown>[] {
  const { blocks } = discoverBlocks(
    {
      ...(roots.builtinBlocksDir === undefined ? {} : { builtinBlocksDir: roots.builtinBlocksDir }),
      ...(roots.workspaceBlocksDir === undefined
        ? {}
        : { workspaceBlocksDir: roots.workspaceBlocksDir }),
    },
    env,
  );
  const manifests: Record<string, unknown>[] = [];
  for (const block of blocks) {
    if (block.manifest !== undefined && block.findings.length === 0) {
      manifests.push(block.manifest);
    }
  }
  return manifests;
}
