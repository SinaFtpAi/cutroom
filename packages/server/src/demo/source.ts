import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EditSchema,
  PresetSchema,
  WorkspaceSchema,
  loadYamlWithSchema,
  resolveStationNames,
} from '@cutwright/schema';
import type { StationName } from '@cutwright/schema';
import type { z } from 'zod';

import { DEMO_INVALID_CODE, DEMO_IO_CODE, demoError } from './codes.js';
import { DEMO_FORMAT_KINDS, DemoProjectsFileSchema } from './schema.js';
import type {
  DemoEditSource,
  DemoFormatKind,
  DemoFormatSource,
  DemoProject,
  DemoSource,
} from './schema.js';

export {
  DEMO_FORMAT_KINDS,
  DemoProjectEditRefSchema,
  DemoProjectSchema,
  DemoProjectsFileSchema,
} from './schema.js';
export type {
  DemoEditSource,
  DemoFormatKind,
  DemoFormatSource,
  DemoProject,
  DemoProjectEditRef,
  DemoProjectsFile,
  DemoSource,
} from './schema.js';

/**
 * Reads one UTF-8 demo text file, turning a missing or unreadable file
 * into the registered demo IO finding.
 *
 * @param path - Absolute file path.
 * @returns The file text.
 * @throws {CutwrightError} `CR-E8004` when the file cannot be read.
 */
export function readDemoText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw demoError(
      DEMO_IO_CODE,
      `The demo file ${path} could not be read.`,
      'Restore the demo folder from the Cutwright checkout, then run the command again.',
      path,
      error,
    );
  }
}

/**
 * Parses one YAML demo file against its schema, reporting any load
 * finding as the registered invalid demo value with the file location.
 *
 * @param path - Absolute file path (for finding locations).
 * @param text - YAML text to parse.
 * @param schema - Zod schema of the document.
 * @returns The parsed document.
 * @throws {CutwrightError} `CR-E1104` when the YAML or shape is invalid.
 */
function parseDemoYaml<T>(path: string, text: string, schema: z.ZodType<T>): T {
  const loaded = loadYamlWithSchema(text, schema, {
    file: path,
    env: {},
    envAllowedKeyPaths: [],
  });
  if (!loaded.ok) {
    const first = loaded.findings[0];
    throw demoError(
      DEMO_INVALID_CODE,
      `The demo file ${path} is invalid: ${first?.message ?? 'it does not match its schema'}.`,
      `${first?.hint ?? 'Fix the demo file to match its schema.'} Fix the demo source, then run the command again.`,
      path,
    );
  }
  return loaded.data;
}

/**
 * Maps an edit kind to its folder name under a creator (`spec.md` 1.1).
 *
 * @param kind - Demo format kind.
 * @returns `reels`, `stories` or `youtube`.
 */
export function demoKindFolder(kind: DemoFormatKind): string {
  switch (kind) {
    case 'reel':
      return 'reels';
    case 'story':
      return 'stories';
    case 'youtube':
      return 'youtube';
  }
}

/**
 * Lists sorted directory names below one folder, returning an empty
 * list when the folder is absent.
 *
 * @param path - Folder to list.
 * @returns Sorted entry names.
 * @throws {CutwrightError} `CR-E8004` when the folder cannot be read.
 */
function listDirectoryNames(path: string): string[] {
  if (!existsSync(path)) {
    return [];
  }
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  } catch (error) {
    throw demoError(
      DEMO_IO_CODE,
      `The demo folder ${path} could not be read.`,
      'Restore the demo folder from the Cutwright checkout, then run the command again.',
      path,
      error,
    );
  }
}

/**
 * Loads every format below `demo/formats`, parsing each
 * `preset.yaml` and reading its optional `playbook.md`.
 *
 * @param demoDir - Absolute demo source folder.
 * @returns Formats sorted by creator and kind.
 * @throws {CutwrightError} `CR-E8004` or `CR-E1104` for unreadable or
 *   invalid demo format files.
 */
function loadDemoFormats(demoDir: string): DemoFormatSource[] {
  const formatsRoot = join(demoDir, 'formats');
  const formats: DemoFormatSource[] = [];
  for (const creator of listDirectoryNames(formatsRoot)) {
    for (const kind of DEMO_FORMAT_KINDS) {
      const folder = join(formatsRoot, creator, kind);
      const presetPath = join(folder, 'preset.yaml');
      if (!existsSync(presetPath)) {
        continue;
      }
      const presetText = readDemoText(presetPath);
      const preset = parseDemoYaml(presetPath, presetText, PresetSchema);
      const playbookPath = join(folder, 'playbook.md');
      const playbookText = existsSync(playbookPath) ? readDemoText(playbookPath) : '';
      const rubricPath = join(folder, 'rubric.md');
      const rubricText = existsSync(rubricPath) ? readDemoText(rubricPath) : '';
      formats.push({ creator, kind, preset, presetText, playbookText, rubricText });
    }
  }
  formats.sort((left, right) => {
    const leftKey = `${left.creator}/${left.kind}`;
    const rightKey = `${right.creator}/${right.kind}`;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  return formats;
}

/**
 * Checks the demo source cross-file references after parsing: project
 * keys and stations are unique, every edit reference names an edit
 * and a format that exist, and each station an edit waits at is on
 * its format's resolved station line. Edits on disk that no project
 * references are not loaded. A broken demo is refused at load time,
 * not halfway through seeding an instance.
 *
 * @param source - Loaded demo data (formats, projects, edits).
 * @param projectsPath - Path of `demo/projects.yaml` for findings.
 * @throws {CutwrightError} `CR-E1104` for a broken reference or duplicate.
 */
function validateDemoReferences(
  source: Pick<DemoSource, 'formats' | 'projects' | 'edits'>,
  projectsPath: string,
): void {
  const formatsByKey = new Map(
    source.formats.map((format) => [`${format.creator}/${format.kind}`, format]),
  );
  const editKeys = new Set(source.edits.map((edit) => `${edit.creator}/${edit.kind}/${edit.slug}`));
  const projectKeys = new Set<string>();
  const usedEdits = new Set<string>();
  const usedStations = new Set<StationName>();
  for (const project of source.projects) {
    if (projectKeys.has(project.key)) {
      throw demoError(
        DEMO_INVALID_CODE,
        `The demo project key '${project.key}' is used twice.`,
        'Give every demo project a unique key in demo/projects.yaml.',
        projectsPath,
      );
    }
    projectKeys.add(project.key);
    for (const ref of project.edits) {
      const editKey = `${ref.creator}/${ref.kind}/${ref.slug}`;
      if (!editKeys.has(editKey)) {
        throw demoError(
          DEMO_INVALID_CODE,
          `The demo edit ${editKey} is named in demo/projects.yaml but has no edit.yaml.`,
          'Add the edit files under demo/creators or fix the reference in demo/projects.yaml.',
          projectsPath,
        );
      }
      const format = formatsByKey.get(`${ref.creator}/${ref.kind}`);
      if (format === undefined) {
        throw demoError(
          DEMO_INVALID_CODE,
          `The demo format ${ref.creator}/${ref.kind} has no preset.yaml under demo/formats.`,
          'Add the format files under demo/formats or fix the project edit reference.',
          projectsPath,
        );
      }
      const stationLine = resolveStationNames(format.preset.stations, format.kind);
      if (!stationLine.includes(ref.station)) {
        throw demoError(
          DEMO_INVALID_CODE,
          `The demo edit ${editKey} waits at station '${ref.station}', which is not on the ${format.creator}/${format.kind} station line.`,
          `Use one of these stations in demo/projects.yaml: ${stationLine.join(', ')}.`,
          projectsPath,
        );
      }
      if (usedStations.has(ref.station)) {
        throw demoError(
          DEMO_INVALID_CODE,
          `The demo station '${ref.station}' is assigned to more than one edit.`,
          'Assign every demo station to one edit in demo/projects.yaml.',
          projectsPath,
        );
      }
      if (usedEdits.has(editKey)) {
        throw demoError(
          DEMO_INVALID_CODE,
          `The demo edit ${editKey} is assigned to more than one project.`,
          'Assign each demo edit to one project in demo/projects.yaml.',
          projectsPath,
        );
      }
      usedStations.add(ref.station);
      usedEdits.add(editKey);
    }
  }
}

/**
 * Loads one edit source for a project reference.
 *
 * @param demoDir - Absolute demo source folder.
 * @param ref - Project edit reference being loaded.
 * @returns The parsed edit source.
 */
function loadDemoEdit(demoDir: string, ref: DemoProject['edits'][number]): DemoEditSource {
  const folder = join(demoDir, 'creators', ref.creator, demoKindFolder(ref.kind), ref.slug);
  const editPath = join(folder, 'edit.yaml');
  const editText = readDemoText(editPath);
  const spec = parseDemoYaml(editPath, editText, EditSchema);
  if (spec.kind !== ref.kind) {
    throw demoError(
      DEMO_INVALID_CODE,
      `The demo edit ${ref.creator}/${ref.kind}/${ref.slug} has kind '${spec.kind}' inside a ${ref.kind} folder.`,
      `Set kind in edit.yaml to '${ref.kind}' to match its folder.`,
      editPath,
    );
  }
  if (spec.preset !== `${ref.creator}/${ref.kind}`) {
    throw demoError(
      DEMO_INVALID_CODE,
      `The demo edit ${ref.creator}/${ref.kind}/${ref.slug} uses preset '${spec.preset}', not '${ref.creator}/${ref.kind}'.`,
      'Set preset in edit.yaml to <creator>/<kind> matching its demo format.',
      editPath,
    );
  }
  const scriptFile = spec.script ?? 'script.yaml';
  const scriptText = readDemoText(join(folder, scriptFile));
  return {
    creator: ref.creator,
    kind: ref.kind,
    slug: ref.slug,
    spec,
    editText,
    scriptFile,
    scriptText,
  };
}

/**
 * Loads the demo workspace source from `<repoRoot>/demo`: workspace
 * file, format presets and playbooks, project assignments and every
 * edit spec and script. This is the one reader `cutwright init --demo`
 * and the server demo seed share, so both always see the same data.
 *
 * @param demoDir - Absolute demo source folder.
 * @returns The validated demo source.
 * @throws {CutwrightError} `CR-E8004` for unreadable files and
 *   `CR-E1104` for invalid YAML, schema failures or broken references.
 */
export function loadDemoSource(demoDir: string): DemoSource {
  const workspacePath = join(demoDir, 'cutwright.workspace.yaml');
  const workspace = parseDemoYaml(workspacePath, readDemoText(workspacePath), WorkspaceSchema);

  const projectsPath = join(demoDir, 'projects.yaml');
  const projectsText = readDemoText(projectsPath);
  const projectsFile = parseDemoYaml(projectsPath, projectsText, DemoProjectsFileSchema);
  const formats = loadDemoFormats(demoDir);
  const edits: DemoEditSource[] = [];
  for (const project of projectsFile.projects) {
    for (const ref of project.edits) {
      edits.push(loadDemoEdit(demoDir, ref));
    }
  }

  const source: DemoSource = {
    directory: demoDir,
    workspace,
    creators: workspace.creators,
    formats,
    projects: projectsFile.projects,
    edits,
    projectsText,
  };
  validateDemoReferences(source, projectsPath);
  return source;
}

/**
 * Resolves the station of one demo edit from the loaded projects, or
 * undefined when the edit is not part of a demo project.
 *
 * @param source - Loaded demo source.
 * @param creator - Creator id.
 * @param kind - Format kind.
 * @param slug - Edit folder name.
 * @returns The waiting station, when found.
 */
export function demoStationForEdit(
  source: DemoSource,
  creator: string,
  kind: DemoFormatKind,
  slug: string,
): StationName | undefined {
  for (const project of source.projects) {
    const found = project.edits.find(
      (ref) => ref.creator === creator && ref.kind === kind && ref.slug === slug,
    );
    if (found !== undefined) {
      return found.station;
    }
  }
  return undefined;
}

/**
 * Reads the default demo directory beside the repository root from a
 * server module URL (`packages/server/src/demo/source.ts` up four
 * levels), so tests and the CLI use one source without passing paths.
 *
 * @param moduleUrl - `import.meta.url` of the calling module.
 * @returns Absolute path of the repository `demo/` folder.
 */
export function defaultDemoDirectory(moduleUrl: string): string {
  return join(fileURLToPath(new URL('../../../../', moduleUrl)), 'demo');
}

/**
 * Type guard for a format kind read from a folder name or reference.
 *
 * @param value - Candidate kind text.
 * @returns Whether it is one of reel, story or youtube.
 */
export function isDemoFormatKind(value: string): value is DemoFormatKind {
  return (DEMO_FORMAT_KINDS as readonly string[]).includes(value);
}
