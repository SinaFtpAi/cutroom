import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { stringifyYamlValue } from '@cutwright/schema';
import type { BlockManifest, BlockVariable } from '@cutwright/schema';

import {
  compositionDeclaredVariables,
  extractCompositionVariables,
  invalidBlockNameFinding,
  parseBlockName,
  scaffoldBlockManifest,
  scaffoldCompositionHtml,
} from './manifest.js';
import {
  canonicalPathOf,
  isPathInsideCanonicalRoot,
  pathExistsLexically,
} from './registry-discovery.js';
import { FILE_IO_CODE, INVALID_VALUE_CODE } from './registry-types.js';

/**
 * Writes one text file through a temp path renamed into place, so an
 * interrupted scaffold or add never leaves a half-written file under
 * its final name (constitution C4).
 *
 * @param filePath - Absolute destination path.
 * @param text - File content.
 */
let atomicWriteCounter = 0;

export function writeFileAtomic(filePath: string, text: string): void {
  atomicWriteCounter += 1;
  const tempPath = `${filePath}.tmp-${String(process.pid)}-${String(atomicWriteCounter)}`;
  try {
    writeFileSync(tempPath, text, 'utf8');
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Best-effort cleanup only: the caller reports the write failure.
    }
    throw error;
  }
}

/**
 * Publishes one staging directory at its destination with a
 * no-replace claim (Codex R2 finding 1): `mkdir` on the destination
 * is the atomic claim, so a destination created after the caller's
 * existence check, even an empty folder, is preserved untouched
 * (a plain rename onto an empty folder would silently replace it).
 * Only when this call wins the claim is the staging folder renamed
 * onto the empty placeholder this call just created; a failed
 * rename drops that placeholder again. On failure the staging
 * folder is left in place for the caller to remove.
 *
 * @param stagingDirectory - Completed staging folder to publish.
 * @param directory - Destination folder that must not exist yet.
 * @returns True when the staging folder now sits at the destination.
 */
export function publishStagingDirectory(stagingDirectory: string, directory: string): boolean {
  try {
    mkdirSync(directory);
  } catch {
    return false;
  }
  try {
    renameSync(stagingDirectory, directory);
    return true;
  } catch {
    try {
      rmdirSync(directory);
    } catch {
      // The placeholder may already be gone; the caller reports the failure.
    }
    return false;
  }
}

/**
 * Result of {@link scaffoldBlock}.
 */
export type ScaffoldBlockResult =
  | { ok: true; name: string; directory: string; manifestFile: string; compositionFile: string }
  | { ok: false; findings: Finding[] };

/**
 * Scaffolds one new block folder under the workspace blocks root: a
 * `block.yaml` and a standalone `index.html` composition that together
 * pass `blocks lint` unchanged. The reserved `registry` group is
 * refused here because registry blocks arrive through
 * {@link addRegistryBlock} with their installed composition.
 *
 * @param workspaceBlocksDir - Absolute workspace blocks folder.
 * @param blockName - Requested block name, such as `series/counter`.
 * @returns The created paths, or the findings that stopped the scaffold.
 */
export function scaffoldBlock(workspaceBlocksDir: string, blockName: string): ScaffoldBlockResult {
  const parsed = parseBlockName(blockName);
  if (parsed === undefined) {
    return { ok: false, findings: [invalidBlockNameFinding(blockName)] };
  }
  if (parsed.segments[0] === 'registry') {
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Block name '${parsed.name}' uses the reserved registry group.`,
          hint: 'Use cutwright blocks add <registry-name> for registry blocks, or pick a group such as series for a new block.',
          data: { block: parsed.name },
        }),
      ],
    };
  }
  const directory = join(workspaceBlocksDir, ...parsed.segments);
  const alreadyExistsFinding = (): Finding =>
    finding(INVALID_VALUE_CODE, {
      message: `Block folder ${directory} already exists.`,
      hint: 'Choose another block name, or remove the existing folder first.',
      location: { file: directory },
      data: { block: parsed.name, path: directory },
    });
  if (pathExistsLexically(directory)) {
    return { ok: false, findings: [alreadyExistsFinding()] };
  }
  // Canonical containment (finding 6): a symlinked group folder must
  // not let the scaffold write outside the blocks folder.
  const parentDirectory = dirname(directory);
  if (
    !isPathInsideCanonicalRoot(
      canonicalPathOf(workspaceBlocksDir),
      canonicalPathOf(parentDirectory),
    )
  ) {
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Block folder ${directory} resolves outside the blocks folder ${workspaceBlocksDir}.`,
          hint: 'Remove the symlink escape in the blocks folder path, then run the command again.',
          location: { file: directory },
          data: { block: parsed.name, path: directory },
        }),
      ],
    };
  }
  const manifest = scaffoldBlockManifest(parsed.name);
  const manifestFile = join(directory, 'block.yaml');
  const compositionFile = join(directory, 'index.html');
  // Stage in a unique sibling directory, then publish the complete
  // block through the no-replace claim (finding 1): concurrent
  // scaffolds never share a destination or temp files, a folder
  // another call just created is preserved even when empty, and
  // cleanup only ever removes this call's staging directory.
  let stagingDirectory: string | undefined;
  try {
    mkdirSync(parentDirectory, { recursive: true });
    stagingDirectory = mkdtempSync(join(parentDirectory, '.cutwright-stage-'));
    writeFileAtomic(join(stagingDirectory, 'block.yaml'), stringifyYamlValue(manifest));
    writeFileAtomic(
      join(stagingDirectory, 'index.html'),
      scaffoldCompositionHtml(parsed.name, manifest),
    );
    if (!publishStagingDirectory(stagingDirectory, directory)) {
      if (pathExistsLexically(directory)) {
        removeCreatedBlockDir(stagingDirectory);
        stagingDirectory = undefined;
        return { ok: false, findings: [alreadyExistsFinding()] };
      }
      throw new Error(`Cannot publish the staged block to ${directory}.`);
    }
    stagingDirectory = undefined;
  } catch (error) {
    if (stagingDirectory !== undefined) {
      removeCreatedBlockDir(stagingDirectory);
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot create block '${parsed.name}' in ${directory}: ${detail}`,
          hint: 'Check the blocks folder path and its permissions, then run the command again.',
          location: { file: directory },
          data: { block: parsed.name, path: directory },
        }),
      ],
    };
  }
  return { ok: true, name: parsed.name, directory, manifestFile, compositionFile };
}

/**
 * Builds the generated manifest for a freshly installed registry
 * block. Variables come from the composition's own HyperFrames
 * declarations when it carries them, else from the variables it
 * directly reads (typed as strings for the agent to retime). The
 * description, layers, and duration are starting values the agent
 * completes, exactly as the task describes the generated file.
 *
 * @param registryName - Registry item name that was installed.
 * @param compositionRelativePath - Composition path relative to the
 *   block folder, with `/` separators.
 * @param compositionText - Installed composition source text.
 * @returns The manifest data to write as `block.yaml`.
 */
export function buildRegistryManifest(
  registryName: string,
  compositionRelativePath: string,
  compositionText: string,
): BlockManifest {
  const declared = compositionDeclaredVariables(compositionText);
  let variables: BlockVariable[];
  if (declared.length > 0) {
    variables = declared;
  } else {
    variables = extractCompositionVariables(compositionText).uses.map((use) => ({
      id: use.id,
      type: 'string',
      description: `Value for '${use.id}' set by the cue.`,
    }));
  }
  return {
    version: 1,
    name: `registry/${registryName}`,
    description: `Registry block '${registryName}'. Replace this description with what the block does.`,
    layer: ['front'],
    duration: { min_s: 0.6, default: 'until_segment_end' },
    variables,
    composition: compositionRelativePath,
  };
}

/**
 * Finds the composition a registry install dropped into its folder:
 * the conventional `compositions/<name>.html` (or the components
 * subfolder) first, then the shallowest HTML file in the folder.
 *
 * @param targetDir - Block folder the adder installed into.
 * @param registryName - Registry item name.
 * @returns Absolute and relative paths, or undefined when no HTML exists.
 */
export function findInstalledComposition(
  targetDir: string,
  registryName: string,
): { absolutePath: string; relativePath: string } | undefined {
  const preferredPaths = [
    join(targetDir, 'compositions', `${registryName}.html`),
    join(targetDir, 'compositions', 'components', `${registryName}.html`),
  ];
  for (const candidate of preferredPaths) {
    if (existsSync(candidate)) {
      return {
        absolutePath: candidate,
        relativePath: relative(targetDir, candidate).split(sep).join('/'),
      };
    }
  }
  const htmlFiles: string[] = [];
  /**
   * Collects HTML files below one folder, shallow matches first.
   *
   * @param currentDir - Folder being walked.
   */
  const collect = (currentDir: string): void => {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) {
        continue;
      }
      const entryPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        collect(entryPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.html')) {
        htmlFiles.push(entryPath);
      }
    }
  };
  collect(targetDir);
  htmlFiles.sort((left, right) => {
    const depthDelta =
      relative(targetDir, left).split(sep).length - relative(targetDir, right).split(sep).length;
    if (depthDelta !== 0) {
      return depthDelta;
    }
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const [first] = htmlFiles;
  if (first === undefined) {
    return undefined;
  }
  return {
    absolutePath: first,
    relativePath: relative(targetDir, first).split(sep).join('/'),
  };
}

/**
 * Counts the HTML files directly inside one folder (no recursion).
 * Used as the filesystem fallback for tag-install refusal when an
 * adder reports no installed names: block items land directly in
 * `compositions/` and component items directly in
 * `compositions/components/`, so several files in either folder mean
 * several items were installed at once.
 *
 * @param folder - Folder to count HTML files in.
 * @returns How many direct `.html` files exist.
 */
export function countHtmlFilesIn(folder: string): number {
  if (!existsSync(folder)) {
    return 0;
  }
  try {
    return readdirSync(folder, { withFileTypes: true }).filter(
      (entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.html'),
    ).length;
  } catch {
    return 0;
  }
}

/**
 * Removes a folder this module created for a failed add, best effort:
 * the path was verified absent before the adder ran, so removing it
 * restores the blocks folder exactly as it was.
 *
 * @param directory - Folder to remove.
 */
export function removeCreatedBlockDir(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup only: the finding returned to the user is the report.
  }
}
