import { join, resolve } from 'node:path';

import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import {
  addRegistryBlock,
  checkBlock,
  discoverBlocks,
  lintBlocks,
  runBlockDev,
  scaffoldBlock,
  searchCatalog,
  summarizeBlocks,
} from '@cutwright/graphics';
import type {
  BlockDevMode,
  BlockDevRunner,
  CatalogRunner,
  HyperframesCheckRunner,
  HyperframesLintRunner,
  RegistryAdder,
} from '@cutwright/graphics';
import { suggest } from '@cutwright/schema';

import type { CommandContext, CommandOutcome } from '../render.js';
import { sortFindings } from '../render.js';
import { findWorkspace } from './preset.js';
import type { LoadedWorkspace } from './preset.js';
import {
  createBlockDevRunner,
  createHyperframesCatalogRunner,
  createHyperframesCheckRunner,
  createHyperframesLintRunner,
  createRegistryAdder,
  keyframesSummaryLines,
} from './blocks-runners.js';

/**
 * The `cutwright blocks` commands (tasks P5.01 and P5.14): list, lint,
 * scaffold (`new`), registry install (`add`, blocks and components),
 * catalog search (`search`), `hyperframes check` (`check`), and dev
 * preview (`dev`) for graphics blocks. Discovery and block semantics
 * live in `@cutwright/graphics`; this file owns the workspace roots and
 * the HyperFrames process wrappers (lint, add, catalog, check, dev),
 * which spawn the pinned CLI through the render package exactly like
 * the doctor probes do, telemetry off (constitution C15).
 *
 * `blocks list` and `blocks lint` never require a workspace: built-in
 * blocks from the checkout always list, and a workspace found from the
 * current folder (or `--workspace`) adds its blocks. `new` and `add`
 * write into the workspace, so they refuse to run without one.
 * `search`, `check`, and `dev` also need no workspace: search reads
 * the catalog cache, and check/dev stage blocks under the system
 * temp folder.
 *
 * File-size reason (quality section 1): this file stays together
 * because the commands share root resolution and the HyperFrames
 * process wrappers share the capture helper and JSON parsing below;
 * splitting commands from wrappers would thread the same context and
 * timeout rules through several modules for one blocks command
 * surface.
 */
/**
 * The resolved block roots for one command: the checkout built-in
 * folder plus, when a workspace was found, its blocks folder.
 */
interface BlockRoots {
  /** Absolute built-in blocks folder in the Cutwright checkout. */
  builtinBlocksDir: string;
  /** Absolute workspace blocks folder, when a workspace was found. */
  workspaceBlocksDir?: string;
  /** Loaded workspace, when one was found. */
  workspace?: LoadedWorkspace;
}

/**
 * Block roots with a workspace guaranteed present, for the commands
 * that write (`new`, `add`): carrying the guarantee in the type means
 * those commands never need an unreachable runtime guard.
 */
interface BlockRootsWithWorkspace extends BlockRoots {
  /** Absolute workspace blocks folder. */
  workspaceBlocksDir: string;
  /** Loaded workspace. */
  workspace: LoadedWorkspace;
}

/**
 * Resolves the block roots for one command. An explicit `--workspace`
 * that does not load is always an error; an implicit workspace is
 * required only for commands that write (`new`, `add`).
 *
 * @param context - Run context.
 * @param requireWorkspace - Whether a workspace must exist.
 * @returns The roots, or the findings that stopped resolution.
 */
function resolveBlockRoots(
  context: CommandContext,
  requireWorkspace: true,
):
  | { ok: true; roots: BlockRootsWithWorkspace }
  | { ok: false; findings: CommandOutcome['findings'] };
function resolveBlockRoots(
  context: CommandContext,
  requireWorkspace: false,
): { ok: true; roots: BlockRoots } | { ok: false; findings: CommandOutcome['findings'] };
function resolveBlockRoots(
  context: CommandContext,
  requireWorkspace: boolean,
): { ok: true; roots: BlockRoots } | { ok: false; findings: CommandOutcome['findings'] } {
  const explicitDir =
    context.workspaceDir === undefined ? undefined : resolve(context.cwd, context.workspaceDir);
  const workspaceLoad = findWorkspace(context.cwd, explicitDir, context.env);
  const builtinBlocksDir = join(context.repoRoot, 'blocks');
  if (workspaceLoad.ok) {
    return {
      ok: true,
      roots: {
        builtinBlocksDir,
        workspaceBlocksDir: join(
          workspaceLoad.workspace.dir,
          workspaceLoad.workspace.data.paths.blocks,
        ),
        workspace: workspaceLoad.workspace,
      },
    };
  }
  if (explicitDir !== undefined || requireWorkspace) {
    return { ok: false, findings: workspaceLoad.findings };
  }
  return { ok: true, roots: { builtinBlocksDir } };
}

/**
 * Runs `cutwright blocks list`: every valid block from the built-in and
 * workspace roots with its name, description, layers, and variables,
 * plus the findings of any broken manifest so nothing hides.
 *
 * @param context - Run context.
 * @returns The list outcome for the renderer.
 */
export function blocksListCommand(context: CommandContext): CommandOutcome {
  const command = 'blocks list';
  const resolvedRoots = resolveBlockRoots(context, false);
  if (!resolvedRoots.ok) {
    return { command, findings: resolvedRoots.findings };
  }
  const { roots } = resolvedRoots;
  const discovered = discoverBlocks(
    {
      builtinBlocksDir: roots.builtinBlocksDir,
      ...(roots.workspaceBlocksDir !== undefined
        ? { workspaceBlocksDir: roots.workspaceBlocksDir }
        : {}),
    },
    context.env,
  );
  const summaries = summarizeBlocks(discovered.blocks);
  const findings = [
    ...discovered.findings,
    ...discovered.blocks.flatMap((block) => block.findings),
  ];
  const humanLines =
    summaries.length === 0
      ? ['No blocks found.']
      : summaries.map((summary) => {
          const variableIds = summary.variables.map((variable) => variable.id);
          const variableText =
            variableIds.length === 0 ? 'no variables' : `variables: ${variableIds.join(', ')}`;
          return `${summary.name}: ${summary.description} [layers: ${summary.layers.join(', ')}; ${variableText}] (${summary.source})`;
        });
  return {
    command,
    result: {
      blocks: summaries,
      builtinBlocksDir: roots.builtinBlocksDir,
      workspaceBlocksDir: roots.workspaceBlocksDir ?? null,
    },
    findings: sortFindings(findings),
    humanLines,
  };
}

/**
 * Runs `cutwright blocks lint`: manifest schemas, composition presence,
 * manifest/composition variable agreement, and `hyperframes lint`
 * clean for every discovered block, all findings at once.
 *
 * @param context - Run context.
 * @param runner - HyperFrames lint runner; the real pinned CLI by default.
 * @returns The lint outcome for the renderer.
 */
export async function blocksLintCommand(
  context: CommandContext,
  runner: HyperframesLintRunner = createHyperframesLintRunner(context),
): Promise<CommandOutcome> {
  const command = 'blocks lint';
  const resolvedRoots = resolveBlockRoots(context, false);
  if (!resolvedRoots.ok) {
    return { command, findings: resolvedRoots.findings };
  }
  const { roots } = resolvedRoots;
  const discovered = discoverBlocks(
    {
      builtinBlocksDir: roots.builtinBlocksDir,
      ...(roots.workspaceBlocksDir !== undefined
        ? { workspaceBlocksDir: roots.workspaceBlocksDir }
        : {}),
    },
    context.env,
  );
  const lintFindings = await lintBlocks(discovered.blocks, runner);
  const findings = sortFindings([...discovered.findings, ...lintFindings]);
  const checkedCount = discovered.blocks.length;
  return {
    command,
    result: {
      blocksChecked: checkedCount,
      blocks: summarizeBlocks(discovered.blocks).map((summary) => summary.name),
    },
    findings,
    humanLines: [`Checked ${String(checkedCount)} ${checkedCount === 1 ? 'block' : 'blocks'}.`],
  };
}

/**
 * Runs `cutwright blocks new <name>`: scaffolds a block in the workspace
 * blocks folder that passes `blocks lint` unchanged.
 *
 * @param args - Requested block name.
 * @param context - Run context.
 * @returns The scaffold outcome for the renderer.
 */
export function blocksNewCommand(args: { name: string }, context: CommandContext): CommandOutcome {
  const command = 'blocks new';
  const resolvedRoots = resolveBlockRoots(context, true);
  if (!resolvedRoots.ok) {
    return { command, findings: resolvedRoots.findings };
  }
  const workspaceBlocksDir = resolvedRoots.roots.workspaceBlocksDir;
  const scaffolded = scaffoldBlock(workspaceBlocksDir, args.name);
  if (!scaffolded.ok) {
    return { command, findings: scaffolded.findings };
  }
  return {
    command,
    result: {
      name: scaffolded.name,
      directory: scaffolded.directory,
      manifest: scaffolded.manifestFile,
      composition: scaffolded.compositionFile,
    },
    findings: [],
    humanLines: [
      `Created block ${scaffolded.name} at ${scaffolded.directory}.`,
      `Next: describe the block in ${scaffolded.manifestFile}, then run cutwright blocks lint.`,
    ],
  };
}

/**
 * Runs `cutwright blocks add <registry-name>`: installs one HyperFrames
 * registry block into `blocks/registry/<name>/` and generates its
 * `block.yaml` for the agent to complete.
 *
 * @param args - Registry item name.
 * @param context - Run context.
 * @param adder - Registry installer; the real pinned CLI by default.
 * @returns The add outcome for the renderer.
 */
export async function blocksAddCommand(
  args: { name: string },
  context: CommandContext,
  adder: RegistryAdder = createRegistryAdder(context),
): Promise<CommandOutcome> {
  const command = 'blocks add';
  const resolvedRoots = resolveBlockRoots(context, true);
  if (!resolvedRoots.ok) {
    return { command, findings: resolvedRoots.findings };
  }
  const workspaceBlocksDir = resolvedRoots.roots.workspaceBlocksDir;
  const added = await addRegistryBlock(workspaceBlocksDir, args.name, adder);
  if (!added.ok) {
    return { command, findings: added.findings };
  }
  return {
    command,
    result: {
      name: added.name,
      // The installed kind (block or component) is part of the
      // result: add reports it so callers never guess from the
      // folder shape (ADR 0002, task P5.14).
      kind: added.kind,
      registryName: args.name,
      directory: added.directory,
      manifest: added.manifestFile,
      composition: added.compositionRelativePath,
    },
    findings: [],
    humanLines: [
      `Added registry ${added.kind} ${added.name} at ${added.directory}.`,
      `Next: complete ${added.manifestFile} (description, layers, duration, and variables), then run cutwright blocks lint.`,
    ],
  };
}

/**
 * Builds the finding for a block name no discovered block carries, so
 * `blocks check` and `blocks dev` name the same fix for the same
 * mistake, including the nearest known block name when one is close
 * (quality section 2 rule 3).
 *
 * @param name - Requested block name.
 * @param knownNames - Discovered block names to suggest from.
 * @returns The not-found finding.
 */
function blockNotFoundFinding(name: string, knownNames: readonly string[]): Finding {
  const suggestions = suggest(name, knownNames);
  const [firstSuggestion] = suggestions;
  return finding('CR-E1104', {
    message: `Block '${name}' was not found.`,
    hint:
      firstSuggestion !== undefined
        ? `Did you mean '${firstSuggestion}'? Run cutwright blocks list to see known block names.`
        : 'Run cutwright blocks list to see known block names, then pass one exactly.',
    data: { block: name, suggestions },
  });
}

/**
 * Runs `cutwright blocks search "<query>"` (task P5.14): wraps
 * `hyperframes catalog` through the injected runner. The local
 * `words` tier answers offline from the cached catalog manifest; the
 * on-device meaning tier runs only when the user passes `--on-device`
 * (it downloads a model once), never by default.
 *
 * @param args - Search words and the tier choice.
 * @param context - Run context.
 * @param runner - Catalog runner; the real pinned CLI by default.
 * @returns The search outcome for the renderer.
 */
export async function blocksSearchCommand(
  args: { query: string; onDevice?: boolean },
  context: CommandContext,
  runner: CatalogRunner = createHyperframesCatalogRunner(context),
): Promise<CommandOutcome> {
  const command = 'blocks search';
  const searched = await searchCatalog(args.query, runner, {
    onDevice: args.onDevice === true,
  });
  if (!searched.ok) {
    return { command, findings: searched.findings };
  }
  const humanLines = [
    `Catalog search "${args.query}" (${searched.tier} tier, ${String(searched.total)} matching item${searched.total === 1 ? '' : 's'}):`,
    ...searched.items.flatMap((item) => {
      const heading = `- ${item.name} (${item.type ?? 'block'}): ${item.title ?? item.name}`;
      return item.description !== undefined && item.description !== ''
        ? [heading, `  ${item.description}`]
        : [heading];
    }),
  ];
  return {
    command,
    result: {
      query: searched.query,
      tier: searched.tier,
      total: searched.total,
      items: searched.items,
    },
    findings: [],
    humanLines,
  };
}

/**
 * Runs `cutwright blocks check [name]` (task P5.14): `hyperframes
 * check --json` over each selected block staged with sample
 * variables, mapped to findings carrying the `Fix:` line. Without a
 * name every discovered block is checked; manifest load findings
 * ride along so a broken block is refused here too, while the
 * manifest/variable lint itself stays with `blocks lint`.
 *
 * @param args - Optional single block name to check.
 * @param context - Run context.
 * @param runner - HyperFrames check runner; the real pinned CLI by default.
 * @returns The check outcome for the renderer.
 */
export async function blocksCheckCommand(
  args: { name?: string },
  context: CommandContext,
  runner: HyperframesCheckRunner = createHyperframesCheckRunner(context),
): Promise<CommandOutcome> {
  const command = 'blocks check';
  const resolvedRoots = resolveBlockRoots(context, false);
  if (!resolvedRoots.ok) {
    return { command, findings: resolvedRoots.findings };
  }
  const { roots } = resolvedRoots;
  const discovered = discoverBlocks(
    {
      builtinBlocksDir: roots.builtinBlocksDir,
      ...(roots.workspaceBlocksDir !== undefined
        ? { workspaceBlocksDir: roots.workspaceBlocksDir }
        : {}),
    },
    context.env,
  );
  const requestedName = args.name?.trim() ?? '';
  const selected =
    requestedName === ''
      ? discovered.blocks
      : discovered.blocks.filter((block) => block.name === requestedName);
  if (requestedName !== '' && selected.length === 0) {
    return {
      command,
      findings: [
        blockNotFoundFinding(
          requestedName,
          discovered.blocks.map((block) => block.name),
        ),
      ],
    };
  }
  const findings: Finding[] = [...discovered.findings];
  for (const block of selected) {
    findings.push(...block.findings);
    findings.push(...(await checkBlock(block, runner)));
  }
  return {
    command,
    result: {
      blocksChecked: selected.length,
      blocks: selected.map((block) => block.name),
    },
    findings: sortFindings(findings),
    humanLines: [
      `Checked ${String(selected.length)} ${selected.length === 1 ? 'block' : 'blocks'} with hyperframes check.`,
    ],
  };
}

/**
 * Runs `cutwright blocks dev <name> [--snapshot|--keyframes]` (task
 * P5.14): HyperFrames preview of one block staged with sample
 * variables, or a snapshot/keyframes capture of it instead. The
 * staging folder is reported so the preview (or its stills) can be
 * found and stopped again.
 *
 * @param args - Block name and the capture-mode switches.
 * @param context - Run context.
 * @param runner - Dev runner; the real pinned CLI by default.
 * @returns The dev outcome for the renderer.
 */
export async function blocksDevCommand(
  args: { name: string; snapshot?: boolean; keyframes?: boolean },
  context: CommandContext,
  runner: BlockDevRunner = createBlockDevRunner(context),
): Promise<CommandOutcome> {
  const command = 'blocks dev';
  if (args.snapshot === true && args.keyframes === true) {
    return {
      command,
      findings: [
        finding('CR-E1104', {
          message: 'Pass only one of --snapshot or --keyframes to cutwright blocks dev.',
          hint: 'Drop one switch: --snapshot captures stills, --keyframes lists motion keyframes, and no switch starts the preview.',
          data: { block: args.name },
        }),
      ],
    };
  }
  const resolvedRoots = resolveBlockRoots(context, false);
  if (!resolvedRoots.ok) {
    return { command, findings: resolvedRoots.findings };
  }
  const { roots } = resolvedRoots;
  const discovered = discoverBlocks(
    {
      builtinBlocksDir: roots.builtinBlocksDir,
      ...(roots.workspaceBlocksDir !== undefined
        ? { workspaceBlocksDir: roots.workspaceBlocksDir }
        : {}),
    },
    context.env,
  );
  const block = discovered.blocks.find((candidate) => candidate.name === args.name);
  if (block === undefined) {
    return {
      command,
      findings: [
        blockNotFoundFinding(
          args.name,
          discovered.blocks.map((candidate) => candidate.name),
        ),
      ],
    };
  }
  const mode: BlockDevMode =
    args.snapshot === true ? 'snapshot' : args.keyframes === true ? 'keyframes' : 'preview';
  const dev = await runBlockDev(block, mode, runner);
  if (!dev.ok) {
    return { command, findings: sortFindings([...block.findings, ...dev.findings]) };
  }
  const humanLines = [dev.detail];
  // Only a kept staging folder is worth reporting: keyframes answers
  // with its payload instead and has already removed its folder.
  if (mode !== 'keyframes') {
    humanLines.push(`Staging folder: ${dev.stagingDir}`);
  }
  if (mode === 'preview') {
    // The printed preview URL is the whole point of a preview: surface
    // it verbatim so the user (or agent) can open it without hunting
    // through the child output this command captured and discarded.
    if (dev.previewUrl !== undefined) {
      humanLines.push(`Preview: ${dev.previewUrl}`);
    }
    humanLines.push(
      `Stop the preview with: pnpm --filter @cutwright/render exec hyperframes preview ${dev.stagingDir} --stop`,
    );
  }
  if (mode === 'keyframes') {
    // The keyframes payload is what the user asked for, so the human
    // output lists it (the full payload rides in the result).
    humanLines.push(...keyframesSummaryLines(dev.keyframes));
  }
  return {
    command,
    result: {
      name: block.name,
      mode: dev.mode,
      detail: dev.detail,
      stagingDir: dev.stagingDir,
      hostFile: dev.hostFile,
      previewUrl: dev.previewUrl ?? null,
      keyframes: dev.keyframes ?? null,
    },
    findings: [...block.findings],
    humanLines,
  };
}
