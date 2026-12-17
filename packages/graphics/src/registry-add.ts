import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { stringifyYamlValue } from '@cutwright/schema';

import { parseBlockName } from './manifest.js';
import {
  canonicalPathOf,
  isPathInsideCanonicalRoot,
  pathExistsLexically,
} from './registry-discovery.js';
import {
  buildRegistryManifest,
  countHtmlFilesIn,
  findInstalledComposition,
  publishStagingDirectory,
  removeCreatedBlockDir,
  writeFileAtomic,
} from './registry-scaffold.js';
import type { RegistryAdder, RegistryAddOutcome } from './registry-types.js';
import {
  FILE_IO_CODE,
  INVALID_BLOCK_NAME_CODE,
  INVALID_VALUE_CODE,
  PROCESS_FAILED_CODE,
  PROCESS_MEMORY_LIMIT_CODE,
  PROCESS_TIMED_OUT_CODE,
} from './registry-types.js';

/**
 * Result of {@link addRegistryBlock}.
 */
export type AddRegistryBlockResult =
  | {
      ok: true;
      name: string;
      /** Whether the installed item is a block or a component (task P5.14). */
      kind: 'block' | 'component';
      directory: string;
      manifestFile: string;
      compositionFile: string;
      compositionRelativePath: string;
    }
  | { ok: false; findings: Finding[] };

/**
 * Adds one HyperFrames registry block or component (task P5.14
 * admits both kinds) into `blocks/registry/<name>/`: the injected
 * adder installs the item there, then this module finds the installed
 * composition and generates a `block.yaml` (variables from the
 * composition's declarations) for the agent to complete.
 * Refusals are precise and leave nothing behind: an existing folder,
 * a failed install, no installed composition, or a tag install that
 * installed several items at once (add those by individual name).
 *
 * Size reason (quality section 1): this stays one function because the
 * add is one atomic sequence with a single cleanup obligation: every
 * refusal after the adder runs must remove the folder this call
 * created and leave nothing behind, so the checks, the install, and
 * the manifest write read in install order instead of being split
 * across helpers that each need the created-folder state.
 *
 * @param workspaceBlocksDir - Absolute workspace blocks folder.
 * @param registryName - Single registry item slug, such as
 *   `lt-clean-bar`.
 * @param adder - Installer that writes the item into the target folder.
 * @returns The created block paths, or the findings that stopped the add.
 */
export async function addRegistryBlock(
  workspaceBlocksDir: string,
  registryName: string,
  adder: RegistryAdder,
): Promise<AddRegistryBlockResult> {
  const parsed = parseBlockName(registryName);
  if (parsed?.segments.length !== 1) {
    return {
      ok: false,
      findings: [
        finding(INVALID_BLOCK_NAME_CODE, {
          message: `Registry name '${registryName}' is not a single registry slug.`,
          hint: 'Pass one registry item name such as lt-clean-bar; a group prefix belongs to workspace blocks, not the registry.',
          data: { registryName },
        }),
      ],
    };
  }
  const registryDirectory = join(workspaceBlocksDir, 'registry');
  const directory = join(registryDirectory, registryName);
  const alreadyExistsFinding = (): Finding =>
    finding(INVALID_VALUE_CODE, {
      message: `Registry block folder ${directory} already exists.`,
      hint: 'Choose another registry name, or remove the existing folder first.',
      location: { file: directory },
      data: { block: `registry/${registryName}`, path: directory },
    });
  if (pathExistsLexically(directory)) {
    return { ok: false, findings: [alreadyExistsFinding()] };
  }
  // Canonical containment (finding 6): a symlinked registry folder
  // must not let the adder (HyperFrames) write outside the blocks
  // folder, so refuse before staging or invoking anything.
  if (
    !isPathInsideCanonicalRoot(
      canonicalPathOf(workspaceBlocksDir),
      canonicalPathOf(registryDirectory),
    )
  ) {
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Registry block folder ${directory} resolves outside the blocks folder ${workspaceBlocksDir}.`,
          hint: 'Remove the symlink escape in the blocks folder path, then run the command again.',
          location: { file: directory },
          data: { block: `registry/${registryName}`, path: directory },
        }),
      ],
    };
  }
  // Stage the install in a unique sibling directory (finding 1):
  // concurrent adds never share a destination, every refusal cleans
  // up only this call's staging directory, and the finished block is
  // published through a no-replace claim that preserves a folder a
  // concurrent call created after the existence check, even an
  // empty one (a plain rename onto an empty folder would replace it).
  let stagingDirectory: string;
  try {
    mkdirSync(registryDirectory, { recursive: true });
    stagingDirectory = mkdtempSync(join(registryDirectory, '.cutwright-stage-'));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot create the registry staging folder in ${registryDirectory}: ${detail}`,
          hint: 'Check the blocks folder path and its permissions, then run the command again.',
          location: { file: directory },
          data: { block: `registry/${registryName}`, path: directory },
        }),
      ],
    };
  }
  const publishStaging = (): boolean => {
    const published = publishStagingDirectory(stagingDirectory, directory);
    if (!published) {
      removeCreatedBlockDir(stagingDirectory);
    }
    return published;
  };

  let outcome: RegistryAddOutcome;
  try {
    outcome = await adder(registryName, stagingDirectory);
  } catch (error) {
    removeCreatedBlockDir(stagingDirectory);
    if (error instanceof CutwrightError) {
      return { ok: false, findings: [error.finding] };
    }
    const detail = error instanceof Error ? error.message : String(error);
    outcome = { status: 'failed', detail };
  }
  if (outcome.status === 'failed') {
    removeCreatedBlockDir(stagingDirectory);
    const timedOut = outcome.timedOut === true;
    const memoryExceeded = outcome.memoryExceeded === true;
    return {
      ok: false,
      findings: [
        finding(
          memoryExceeded
            ? PROCESS_MEMORY_LIMIT_CODE
            : timedOut
              ? PROCESS_TIMED_OUT_CODE
              : PROCESS_FAILED_CODE,
          {
            message: memoryExceeded
              ? `Adding registry block '${registryName}' exceeded its memory cap: ${outcome.detail}`
              : timedOut
                ? `Adding registry block '${registryName}' timed out: ${outcome.detail}`
                : `Adding registry block '${registryName}' failed: ${outcome.detail}`,
            hint: memoryExceeded
              ? 'Split the install into smaller steps or raise the HyperFrames memory cap, then run cutwright blocks add again.'
              : timedOut
                ? 'Check your network connection, then run cutwright blocks add again.'
                : 'Check the registry name and your network connection, then run cutwright blocks add again.',
            location: { file: directory },
            data: { block: `registry/${registryName}`, path: directory },
          },
        ),
      ],
    };
  }

  // A tag install drops several items at once, which one
  // `blocks/registry/<name>` folder cannot represent. The installed
  // names from `hyperframes add --json` are the primary evidence; the
  // per-folder HTML counts are the fallback for adders that report
  // none (several direct files in either `compositions/` or
  // `compositions/components/` means several items, while one of each
  // is a single block with a component dependency).
  const installedSeveralItems =
    outcome.installedNames !== undefined
      ? outcome.installedNames.length > 1
      : countHtmlFilesIn(join(stagingDirectory, 'compositions')) > 1 ||
        countHtmlFilesIn(join(stagingDirectory, 'compositions', 'components')) > 1;
  if (installedSeveralItems) {
    removeCreatedBlockDir(stagingDirectory);
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Registry name '${registryName}' installed several blocks at once.`,
          hint: 'Add the blocks one by one with their individual names so each gets its own registry/<name> folder and manifest.',
          location: { file: directory },
          data: { block: `registry/${registryName}`, path: directory },
        }),
      ],
    };
  }

  const installed = findInstalledComposition(stagingDirectory, registryName);
  if (installed === undefined) {
    removeCreatedBlockDir(stagingDirectory);
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Registry block '${registryName}' did not install a composition file into ${directory}.`,
          hint: 'Run hyperframes add yourself in that folder to see what it installs, then create block.yaml by hand.',
          location: { file: directory },
          data: { block: `registry/${registryName}`, path: directory },
        }),
      ],
    };
  }

  // Canonical containment (finding 6): an installed composition
  // that is a symlink escaping the staging folder is neither read
  // nor published into the registry tree.
  if (
    !isPathInsideCanonicalRoot(
      canonicalPathOf(stagingDirectory),
      canonicalPathOf(installed.absolutePath),
    )
  ) {
    removeCreatedBlockDir(stagingDirectory);
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Registry block '${registryName}' installed a composition that resolves outside its folder.`,
          hint: 'Run hyperframes add yourself in that folder to see what it installs, then create block.yaml by hand.',
          location: { file: directory },
          data: { block: `registry/${registryName}`, path: directory },
        }),
      ],
    };
  }

  let compositionText: string;
  try {
    compositionText = readFileSync(installed.absolutePath, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // Nothing is published before the manifest is ready (Codex R2
    // finding 1): remove this call's staging folder so a retry is
    // not refused by a half-installed destination.
    removeCreatedBlockDir(stagingDirectory);
    return {
      ok: false,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot read installed composition ${join(directory, installed.relativePath)}: ${detail}`,
          hint: 'Check the installed composition file and its permissions, then run cutwright blocks add again.',
          location: { file: join(directory, installed.relativePath) },
          data: {
            block: `registry/${registryName}`,
            path: join(directory, installed.relativePath),
          },
        }),
      ],
    };
  }

  const manifest = buildRegistryManifest(registryName, installed.relativePath, compositionText);
  const manifestFile = join(directory, 'block.yaml');
  const stagedManifestFile = join(stagingDirectory, 'block.yaml');
  if (existsSync(stagedManifestFile)) {
    // Nothing is published on failure (Codex R2 finding 1): remove
    // this call's staging folder so a retry is not refused by the
    // half-installed destination this call just staged.
    removeCreatedBlockDir(stagingDirectory);
    return {
      ok: false,
      findings: [
        finding(INVALID_VALUE_CODE, {
          message: `Registry block '${registryName}' already installed a block.yaml in ${directory}.`,
          hint: 'Install into an empty folder, or complete the installed block.yaml by hand there, then run cutwright blocks add again for a generated manifest.',
          location: { file: manifestFile },
          data: { block: `registry/${registryName}`, path: manifestFile },
        }),
      ],
    };
  }
  try {
    writeFileAtomic(stagedManifestFile, stringifyYamlValue(manifest));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // Nothing is published on failure (Codex R2 finding 1): remove
    // this call's staging folder so a retry can reinstall cleanly.
    removeCreatedBlockDir(stagingDirectory);
    return {
      ok: false,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot write the generated manifest ${manifestFile}: ${detail}`,
          hint: 'Check the block folder permissions, then run cutwright blocks add again.',
          location: { file: manifestFile },
          data: { block: `registry/${registryName}`, path: manifestFile },
        }),
      ],
    };
  }
  if (!publishStaging()) {
    return { ok: false, findings: [alreadyExistsFinding()] };
  }

  // Components install under `compositions/components/` and blocks
  // under `compositions/` (task P5.14): the path the adder chose is
  // the kind, reported so callers never guess from the folder shape.
  const kind: 'block' | 'component' = installed.relativePath.split('/').includes('components')
    ? 'component'
    : 'block';
  return {
    ok: true,
    name: `registry/${registryName}`,
    kind,
    directory,
    manifestFile,
    compositionFile: join(directory, installed.relativePath),
    compositionRelativePath: installed.relativePath,
  };
}
