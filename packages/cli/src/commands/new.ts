import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { finding } from '@cutwright/core';
import { suggest } from '@cutwright/schema';

import type { CommandContext, CommandOutcome } from '../render.js';
import { findWorkspace } from './preset.js';

/** Finding code for a malformed command line (the frozen usage code). */
const USAGE_FINDING_CODE = 'CR-E8001';
/** Finding code for a value the command refuses (for example an unknown creator). */
const INVALID_VALUE_CODE = 'CR-E1104';
/** Finding code for an edit folder that already exists. */
const EDIT_EXISTS_CODE = 'CR-E8003';
/** Finding code for a file that cannot be read or written. */
const FILE_IO_CODE = 'CR-E8004';

/** Slug shape: lowercase folder-safe words joined by single dashes. */
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Creator shape: a short id starting with a letter. */
const CREATOR_PATTERN = /^[a-z][a-z0-9_-]*$/;

/**
 * Reads one scaffold template from the installed templates folder:
 * `packages/cli/templates/` below the checkout root, the same folder
 * the binary ships with.
 *
 * @param repoRoot - Absolute Cutwright checkout root.
 * @param templateName - Template file base name, such as `edit-story.yaml`.
 * @returns The template text, or undefined when it cannot be read.
 */
function readTemplate(repoRoot: string, templateName: string): string | undefined {
  try {
    return readFileSync(join(repoRoot, 'packages/cli/templates', templateName), 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Fills the `{{placeholder}}` slots of one template.
 *
 * @param template - Template text with `{{name}}` placeholders.
 * @param values - Placeholder values by name.
 * @returns The filled text.
 */
function fillTemplate(template: string, values: Readonly<Record<string, string>>): string {
  let filled = template;
  for (const [name, value] of Object.entries(values)) {
    filled = filled.replaceAll(`{{${name}}}`, value);
  }
  return filled;
}

/**
 * Humanizes a slug into a working title: dashes become spaces and the
 * first letter is capitalized, so `first-story` reads `First story`.
 *
 * @param slug - Folder-safe slug.
 * @returns The display title.
 */
function titleFromSlug(slug: string): string {
  const spaced = slug.replaceAll('-', ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/**
 * Writes one scaffold file atomically: a temp sibling first, then a
 * rename, so an interrupted `new` never leaves a half-written file
 * under its final name (constitution C4).
 *
 * @param path - Absolute destination path.
 * @param content - File content.
 */
function writeFileAtomic(path: string, content: string): void {
  const tempPath = `${path}.tmp`;
  try {
    writeFileSync(tempPath, content, 'utf8');
    renameSync(tempPath, path);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

/**
 * Runs `cutwright new <reel|story> <creator> <slug>`: creates the edit
 * folder layout under the workspace (`creators/<creator>/<kind>s/
 * <slug>/` with `footage/`, `edit/` and `renders/` folders), an
 * `edit.yaml` from the kind template that passes `lint`, a starter
 * `script.yaml`, and the creator preset from the template when the
 * workspace has none yet. An existing edit folder is never
 * overwritten. The workspace `creators` list is the declared roster: a
 * non-empty list refuses an unlisted creator with a did-you-mean hint
 * before anything is written, while an empty list means no roster is
 * declared yet and accepts any valid creator; this command never
 * rewrites `cutwright.workspace.yaml`. This function runs long on purpose:
 * validation, the atomic temp-folder build and the preset rollback share
 * one flow, so splitting them would thread the same cleanup state through
 * every helper.
 *
 * @param args - Kind, creator and slug as given.
 * @param context - Run context (cwd, workspace, checkout root).
 * @returns The outcome: the created layout, or the finding that stopped it.
 */
export function newCommand(
  args: { kind: string; creator: string; slug: string },
  context: CommandContext,
): CommandOutcome {
  const command = 'new';
  if (args.kind !== 'reel' && args.kind !== 'story') {
    return {
      command,
      findings: [
        finding(USAGE_FINDING_CODE, {
          message: `Unknown edit kind '${args.kind}': expected reel or story.`,
          hint: 'Run cutwright new reel <creator> <slug> or cutwright new story <creator> <slug>.',
          data: { kind: args.kind },
        }),
      ],
    };
  }
  if (!CREATOR_PATTERN.test(args.creator)) {
    return {
      command,
      findings: [
        finding(USAGE_FINDING_CODE, {
          message: `Creator '${args.creator}' is not a valid creator id.`,
          hint: 'Use a short lowercase id starting with a letter, such as demo.',
          data: { creator: args.creator },
        }),
      ],
    };
  }
  if (!SLUG_PATTERN.test(args.slug)) {
    return {
      command,
      findings: [
        finding(USAGE_FINDING_CODE, {
          message: `Slug '${args.slug}' is not a folder-safe name.`,
          hint: 'Use lowercase words joined by single dashes, such as first-story.',
          data: { slug: args.slug },
        }),
      ],
    };
  }

  const explicitDir =
    context.workspaceDir === undefined ? undefined : resolve(context.cwd, context.workspaceDir);
  const workspaceLoad = findWorkspace(context.cwd, explicitDir, context.env);
  if (!workspaceLoad.ok) {
    return { command, findings: workspaceLoad.findings };
  }
  const workspace = workspaceLoad.workspace;

  // A non-empty workspace creator list is the declared roster. Refuse an
  // unlisted creator before scaffolding so a typo gets a did-you-mean hint
  // instead of creating an orphan preset folder (quality section 2 rule 3).
  if (workspace.data.creators.length > 0 && !workspace.data.creators.includes(args.creator)) {
    const suggestions = suggest(args.creator, workspace.data.creators);
    const [firstSuggestion] = suggestions;
    const roster = workspace.data.creators.join(', ');
    return {
      command,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Creator '${args.creator}' is not listed in this workspace.`,
          hint:
            firstSuggestion !== undefined
              ? `Did you mean '${firstSuggestion}'? Use one of: ${roster}; or add '${args.creator}' to creators in ${workspace.file}.`
              : `Use one of: ${roster}; or add '${args.creator}' to creators in ${workspace.file}.`,
          location: { file: workspace.file, keyPath: 'creators' },
          data: { creator: args.creator, suggestions },
        }),
      ],
    };
  }

  const kindFolder = args.kind === 'reel' ? 'reels' : 'stories';
  const editDir = join(workspace.dir, 'creators', args.creator, kindFolder, args.slug);
  if (existsSync(editDir)) {
    return {
      command,
      findings: [
        finding(EDIT_EXISTS_CODE, {
          message: `An edit already exists at ${editDir}.`,
          hint: 'Choose another slug, or run cutwright lint in the folder that already has the edit.',
          location: { file: editDir },
          data: { path: editDir },
        }),
      ],
    };
  }

  const presetName = `${args.creator}/${args.kind}`;
  const presetFile = join(
    workspace.dir,
    workspace.data.paths.presets,
    args.creator,
    `${args.kind}.yaml`,
  );
  const presetCreated = !existsSync(presetFile);
  const editTemplate = readTemplate(context.repoRoot, `edit-${args.kind}.yaml`);
  const scriptTemplate = readTemplate(context.repoRoot, 'script.yaml');
  const presetTemplate = readTemplate(context.repoRoot, 'preset.yaml');
  if (editTemplate === undefined || scriptTemplate === undefined || presetTemplate === undefined) {
    return {
      command,
      findings: [
        finding(FILE_IO_CODE, {
          message: `A scaffold template is missing from ${join(context.repoRoot, 'packages/cli/templates')}.`,
          hint: 'Reinstall Cutwright so its templates folder is complete, then run cutwright new again.',
          location: { file: join(context.repoRoot, 'packages/cli/templates') },
          data: { path: join(context.repoRoot, 'packages/cli/templates') },
        }),
      ],
    };
  }

  const editFile = join(editDir, 'edit.yaml');
  const scriptFile = join(editDir, 'script.yaml');
  const filesCreated: string[] = [];
  // Atomic build (fix round, finding 11): the whole edit is scaffolded
  // in a temp sibling folder and renamed into place only when every
  // file succeeded, so a mid-failure never leaves an edit folder that
  // makes every retry refuse CR-E8003. A preset written before the
  // rename rolls back with the temp folder.
  const tempEditDir = join(dirname(editDir), `.${args.slug}.tmp-${randomUUID()}`);
  let presetWritten = false;
  try {
    mkdirSync(join(tempEditDir, 'footage'), { recursive: true });
    mkdirSync(join(tempEditDir, 'edit'), { recursive: true });
    mkdirSync(join(tempEditDir, 'renders'), { recursive: true });
    mkdirSync(join(tempEditDir, 'audio'), { recursive: true });
    if (presetCreated) {
      mkdirSync(join(workspace.dir, workspace.data.paths.presets, args.creator), {
        recursive: true,
      });
      writeFileAtomic(
        presetFile,
        fillTemplate(presetTemplate, { creator: args.creator, kind: args.kind }),
      );
      presetWritten = true;
      filesCreated.push(presetFile);
    }
    const tempEditFile = join(tempEditDir, 'edit.yaml');
    const tempScriptFile = join(tempEditDir, 'script.yaml');
    writeFileAtomic(
      tempEditFile,
      fillTemplate(editTemplate, {
        kind: args.kind,
        preset: presetName,
        title: titleFromSlug(args.slug),
        sourcePath: `footage/${args.slug}.mov`,
      }),
    );
    filesCreated.push(editFile);
    writeFileAtomic(tempScriptFile, scriptTemplate);
    filesCreated.push(scriptFile);
    renameSync(tempEditDir, editDir);
  } catch (error) {
    rmSync(tempEditDir, { recursive: true, force: true });
    if (presetWritten) {
      rmSync(presetFile, { force: true });
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      command,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot create the edit in ${editDir}: ${detail}`,
          hint: 'Check the workspace path and its permissions, then run cutwright new again.',
          location: { file: editFile },
          data: { path: editFile },
        }),
      ],
    };
  }
  return {
    command,
    result: {
      editDir,
      edit: editFile,
      preset: presetName,
      presetCreated,
      kind: args.kind,
      creator: args.creator,
      slug: args.slug,
      filesCreated,
    },
    findings: [],
    humanLines: [
      `Created ${args.kind} edit at ${editDir}`,
      `Preset: ${presetName}${presetCreated ? ' (created)' : ''}`,
      `Next: cutwright lint ${editDir}`,
      `Then: cutwright run ${editDir}`,
    ],
  };
}
