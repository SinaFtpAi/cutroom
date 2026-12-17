import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import {
  addRegistryBlock,
  checkBlock,
  discoverBlocks,
  lintBlocks,
  runBlockDev,
  scaffoldBlock,
  searchCatalog,
  summarizeBlocks,
} from '@cutroom/graphics';
import type {
  BlockDevMode,
  BlockDevOutcome,
  BlockDevRunner,
  CatalogItem,
  CatalogOutcome,
  CatalogRunner,
  HyperframesCheckFinding,
  HyperframesCheckOutcome,
  HyperframesCheckRunner,
  HyperframesLintFinding,
  HyperframesLintOutcome,
  HyperframesLintRunner,
  RegistryAdder,
  RegistryAddOutcome,
} from '@cutroom/graphics';
import {
  buildCappedCommand,
  detectMemoryCapKind,
  hyperframesTelemetryEnv,
  isOutOfMemoryOutcome,
} from '@cutroom/media';
import type { MemoryCapProbes } from '@cutroom/media';
import { suggest } from '@cutroom/schema';

import type { CommandContext, CommandOutcome } from '../render.js';
import { sortFindings } from '../render.js';
import { findWorkspace } from './preset.js';
import type { LoadedWorkspace } from './preset.js';

/**
 * The `cutroom blocks` commands (tasks P5.01 and P5.14): list, lint,
 * scaffold (`new`), registry install (`add`, blocks and components),
 * catalog search (`search`), `hyperframes check` (`check`), and dev
 * preview (`dev`) for graphics blocks. Discovery and block semantics
 * live in `@cutroom/graphics`; this file owns the workspace roots and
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

/** Milliseconds one `hyperframes lint` file may take before it counts failed. */
const HYPERFRAMES_LINT_TIMEOUT_MS = 120_000;
/** Milliseconds one `hyperframes add` may take (it uses the network). */
const HYPERFRAMES_ADD_TIMEOUT_MS = 180_000;
/**
 * Milliseconds one `hyperframes catalog` search may take. The words
 * tier answers offline from the cached manifest in well under a
 * second; the allowance covers the on-device tier's one-time model
 * download when the user opts in.
 */
const HYPERFRAMES_CATALOG_TIMEOUT_MS = 600_000;
/** Milliseconds one `hyperframes check` project run may take (it opens a browser session). */
const HYPERFRAMES_CHECK_TIMEOUT_MS = 300_000;
/** Milliseconds one `hyperframes snapshot` dev capture may take. */
const HYPERFRAMES_SNAPSHOT_TIMEOUT_MS = 300_000;
/** Milliseconds one `hyperframes keyframes` dev listing may take. */
const HYPERFRAMES_KEYFRAMES_TIMEOUT_MS = 180_000;
/** Milliseconds one background `hyperframes preview` start may take. */
const HYPERFRAMES_PREVIEW_TIMEOUT_MS = 120_000;
/**
 * Memory cap in megabytes for every HyperFrames child (lint and
 * add): without it the child and its descendants can exhaust machine
 * memory long before the wall-clock timeout fires (finding 9). The
 * cap is applied through the media package's capped command builder
 * (systemd-run scope when available, else prlimit).
 */
const HYPERFRAMES_MEMORY_MB = 2048;
/** Milliseconds between SIGTERM and SIGKILL once a HyperFrames child is stopped. */
const CHILD_KILL_GRACE_MS = 5_000;
/** Stdout bytes kept from a HyperFrames child; the rest is drained, not buffered. */
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
/** Stderr lines kept for failure details, matching the media spawn helper. */
const STDERR_TAIL_LINES = 200;
/**
 * Characters of one unfinished stderr line kept in memory. A child that
 * writes a huge line with no newline must not grow this process while
 * the tail above is drained line by line.
 */
const MAX_STDERR_BUFFER_CHARS = 64 * 1024;

/**
 * Per-process timeout overrides for the HyperFrames wrappers. Tests
 * inject a short timeout for a hanging fake `pnpm`; production callers
 * omit it and get the module defaults above.
 */
export interface HyperframesRunnerOptions {
  /** Milliseconds one HyperFrames child may run before it is stopped. */
  timeoutMs?: number;
  /**
   * Memory cap in megabytes for the HyperFrames child and its
   * descendants; defaults to {@link HYPERFRAMES_MEMORY_MB}. Tests
   * pass a tiny cap to prove the capped runner is used.
   */
  memoryMb?: number;
  /**
   * Memory-cap mechanism probes forwarded to the media detector;
   * tests force `prlimit` so the wrapping is observable offline.
   */
  memoryCapProbes?: MemoryCapProbes;
}

/**
 * The resolved block roots for one command: the checkout built-in
 * folder plus, when a workspace was found, its blocks folder.
 */
interface BlockRoots {
  /** Absolute built-in blocks folder in the Cutroom checkout. */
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
 * Merges the host environment with the command environment for a
 * HyperFrames child, dropping unset names so no `undefined` reaches
 * the spawn environment. The child inherits PATH and the user's
 * locale; Cutroom secrets are never added here.
 *
 * @param context - Run context carrying the command environment.
 * @returns The child environment.
 */
function childEnv(context: CommandContext): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...process.env, ...context.env })) {
    if (typeof value === 'string') {
      merged[name] = value;
    }
  }
  return merged;
}

/**
 * Child environment for every HyperFrames wrapper (lint, add, catalog,
 * check, dev): telemetry always off through the shared media helper
 * (constitution C15), whatever the inherited environment says.
 *
 * @param context - Run context carrying the command environment.
 * @returns The child environment with both telemetry switches forced on.
 */
function hyperframesChildEnv(context: CommandContext): Record<string, string> {
  return hyperframesTelemetryEnv(childEnv(context));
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
 * Runs `cutroom blocks list`: every valid block from the built-in and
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
 * Runs `cutroom blocks lint`: manifest schemas, composition presence,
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
 * Runs `cutroom blocks new <name>`: scaffolds a block in the workspace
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
      `Next: describe the block in ${scaffolded.manifestFile}, then run cutroom blocks lint.`,
    ],
  };
}

/**
 * Runs `cutroom blocks add <registry-name>`: installs one HyperFrames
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
      `Next: complete ${added.manifestFile} (description, layers, duration, and variables), then run cutroom blocks lint.`,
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
        ? `Did you mean '${firstSuggestion}'? Run cutroom blocks list to see known block names.`
        : 'Run cutroom blocks list to see known block names, then pass one exactly.',
    data: { block: name, suggestions },
  });
}

/**
 * Runs `cutroom blocks search "<query>"` (task P5.14): wraps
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
 * Runs `cutroom blocks check [name]` (task P5.14): `hyperframes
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
 * Runs `cutroom blocks dev <name> [--snapshot|--keyframes]` (task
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
          message: 'Pass only one of --snapshot or --keyframes to cutroom blocks dev.',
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
    // The printed Studio URL is the whole point of a preview: surface
    // it verbatim so the user (or agent) can open it without hunting
    // through the child output this command captured and discarded.
    if (dev.previewUrl !== undefined) {
      humanLines.push(`Preview: ${dev.previewUrl}`);
    }
    humanLines.push(
      `Stop the preview with: pnpm --filter @cutroom/render exec hyperframes preview ${dev.stagingDir} --stop`,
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

/**
 * What one captured HyperFrames child produced. Stdout is kept even
 * on failure because `hyperframes lint --json` reports its findings
 * there while exiting non-zero, which is exactly why this helper
 * spawns directly instead of using the media runner (whose failures
 * keep only the stderr tail).
 */
interface CapturedChild {
  /** Exit code, or null when the child died by signal or never ran. */
  exitCode: number | null;
  /** Captured stdout, capped at {@link MAX_STDOUT_BYTES}. */
  stdout: string;
  /** Last stderr lines, oldest first. */
  stderrTail: readonly string[];
  /** Why the child could not run (spawn error, timeout, abort, or cap). */
  failureDetail?: string;
  /** True when the child was stopped by the wall-clock timeout. */
  timedOut: boolean;
  /** True when the child died of its memory cap (typed CR-E9101). */
  memoryExceeded: boolean;
}

/**
 * Runs one command to completion capturing stdout, with a wall-clock
 * timeout and the run signal: on either, the child gets SIGTERM, then
 * SIGKILL after the grace period, so a hung HyperFrames child can
 * never hang `blocks lint` or `blocks add`. Every spawn through
 * `pnpm exec hyperframes` is capped the same way: the child leads its
 * own process group so timeouts signal the whole tree (pnpm and the
 * HyperFrames grandchild included), stdout is capped at
 * {@link MAX_STDOUT_BYTES} with the rest drained, and stderr keeps
 * only its last {@link STDERR_TAIL_LINES} lines through a bounded
 * partial-line buffer. The child runs under the media package's
 * memory cap (see {@link runCappedChildCapture}); direct `spawn`
 * stays justified for the capture lifecycle itself because
 * `hyperframes lint --json` reports findings on stdout while exiting
 * non-zero, which the media runner's throw-on-failure drops (see
 * {@link CapturedChild}).
 *
 * Size reason (quality section 1): this stays one function because
 * spawn, timeout, abort, capture caps, and settlement are one
 * lifecycle that must settle exactly once; splitting stream handling
 * from the timers would thread the same settled/failure state through
 * several closures for no clearer reading.
 *
 * @param executable - Executable name or path.
 * @param args - Arguments without the executable.
 * @param options - Working directory, environment, signal, and timeout.
 * @returns The captured outcome; failures are data, never throws.
 */
function runChildCapture(
  executable: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs: number;
    memoryMb: number;
    memoryCapProbes?: MemoryCapProbes;
  },
): Promise<CapturedChild> {
  return runCappedChildCapture(executable, args, options);
}

/**
 * Runs one command under the media package's memory cap, capturing
 * stdout on every exit path (see {@link runChildCapture} for the
 * capture lifecycle). The cap kind is detected once per process by
 * the media detector; when no mechanism works the run refuses
 * before spawning instead of running the child uncapped, mirroring
 * the media runner. A child that dies of its cap settles with
 * {@link CapturedChild.memoryExceeded} set, which callers map onto
 * the typed CR-E9101 finding while timeouts keep CR-E2002.
 *
 * @param executable - Original executable name or path.
 * @param args - Arguments without the executable.
 * @param options - Working directory, environment, signal, timeout, and cap.
 * @returns The captured outcome; failures are data, never throws.
 */
async function runCappedChildCapture(
  executable: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs: number;
    memoryMb: number;
    memoryCapProbes?: MemoryCapProbes;
  },
): Promise<CapturedChild> {
  const capKind = await detectMemoryCapKind(options.memoryCapProbes ?? {});
  if (capKind === 'none') {
    return {
      exitCode: null,
      stdout: '',
      stderrTail: [],
      timedOut: false,
      memoryExceeded: false,
      failureDetail: `no memory cap mechanism is available for the requested ${String(options.memoryMb)} MB cap: ${executable}`,
    };
  }
  const capped = buildCappedCommand(executable, [...args], options.memoryMb, capKind);
  return new Promise<CapturedChild>((resolveCapture) => {
    let settled = false;
    let failureDetail: string | undefined;
    let timedOut = false;
    let stdoutBytes = 0;
    let stderrBuffer = '';
    const stdoutChunks: Buffer[] = [];
    const stderrTail: string[] = [];
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    // The child leads its own process group so a timeout signals the
    // whole tree: `pnpm exec` is only a wrapper around the real
    // HyperFrames grandchild, and killing pnpm alone would orphan it.
    // The spawned command is the capped wrapper (systemd-run scope
    // or prlimit), so the cap covers the whole tree as well.
    const child = spawn(capped.executable, capped.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });

    /**
     * Signals the child's whole process group, falling back to the
     * child alone when the group is already gone.
     *
     * @param signal - Signal to send, such as `SIGTERM`.
     */
    const signalChildGroup = (signal: NodeJS.Signals): void => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // The group already exited; the direct kill below is a no-op then.
        }
      }
      child.kill(signal);
    };

    /**
     * Stops the child: SIGTERM now, SIGKILL after the grace period.
     */
    const terminateChild = (): void => {
      signalChildGroup('SIGTERM');
      killTimer = setTimeout(() => {
        signalChildGroup('SIGKILL');
      }, CHILD_KILL_GRACE_MS);
    };

    /**
     * Records why the run is stopping, keeping the first reason.
     *
     * @param detail - Failure description.
     */
    const noteFailure = (detail: string): void => {
      failureDetail ??= detail;
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      noteFailure(`${executable} timed out after ${String(options.timeoutMs)} ms`);
      terminateChild();
    }, options.timeoutMs);

    /**
     * Abort handler for the run signal.
     */
    const onAbort = (): void => {
      noteFailure(`${executable} was cancelled`);
      terminateChild();
    };
    if (options.signal !== undefined && !options.signal.aborted) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    } else if (options.signal?.aborted === true) {
      noteFailure(`${executable} was cancelled before it started`);
      terminateChild();
    }

    /**
     * Settles the capture once: timers off, listener off, partial
     * stderr line flushed into the tail.
     *
     * @param exitCode - Child exit code, or null for signal death.
     */
    const settle = (exitCode: number | null, closeSignal: string | null = null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      options.signal?.removeEventListener('abort', onAbort);
      if (stderrBuffer.length > 0) {
        stderrTail.push(stderrBuffer);
        stderrBuffer = '';
      }
      // A cap kill (SIGKILL/OOM under the wrapper, exit 137 through a
      // shell, or an allocation failure on stderr) is its own typed
      // outcome, distinct from both timeout and abort; the timeout
      // path already recorded its reason, so it wins when both fired.
      const memoryExceeded =
        !timedOut &&
        failureDetail === undefined &&
        isOutOfMemoryOutcome({ exitCode, signal: closeSignal, stderrTail: [...stderrTail] });
      if (memoryExceeded) {
        failureDetail = `${executable} exceeded its ${String(options.memoryMb)} MB memory cap`;
      }
      resolveCapture({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderrTail: [...stderrTail],
        timedOut,
        memoryExceeded,
        ...(failureDetail !== undefined ? { failureDetail } : {}),
      });
    };

    child.stdout.on('data', (chunk: Buffer) => {
      // Drain past the cap without buffering: HyperFrames JSON reports
      // are small, and a chatty child must not grow this process.
      if (stdoutBytes >= MAX_STDOUT_BYTES) {
        return;
      }
      const room = MAX_STDOUT_BYTES - stdoutBytes;
      const kept = chunk.length <= room ? chunk : chunk.subarray(0, room);
      stdoutChunks.push(kept);
      stdoutBytes += kept.length;
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuffer += chunk.toString('utf8');
      let newlineIndex = stderrBuffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = stderrBuffer.slice(0, newlineIndex);
        stderrTail.push(line.endsWith('\r') ? line.slice(0, -1) : line);
        if (stderrTail.length > STDERR_TAIL_LINES) {
          stderrTail.shift();
        }
        stderrBuffer = stderrBuffer.slice(newlineIndex + 1);
        newlineIndex = stderrBuffer.indexOf('\n');
      }
      // One huge line with no newline is drained the same way stdout
      // is: keep only the newest bounded tail, never buffer it whole.
      if (stderrBuffer.length > MAX_STDERR_BUFFER_CHARS) {
        stderrBuffer = stderrBuffer.slice(-MAX_STDERR_BUFFER_CHARS);
      }
    });

    child.on('error', (error: Error) => {
      noteFailure(`could not start ${executable}: ${error.message}`);
      settle(null);
    });
    child.on('close', (exitCode: number | null, closeSignal: string | null) => {
      settle(exitCode, closeSignal);
    });
  });
}

/**
 * Narrows one parsed HyperFrames finding entry to the fields the
 * block lint maps, dropping malformed entries instead of trusting
 * the JSON shape.
 *
 * @param value - One entry of the findings array.
 * @returns The narrowed finding, or undefined when malformed.
 */
function toHyperframesLintFinding(value: unknown): HyperframesLintFinding | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const message = entry.message;
  if (typeof message !== 'string' || message === '') {
    return undefined;
  }
  const severity = typeof entry.severity === 'string' ? entry.severity : 'error';
  return {
    severity,
    message,
    ...(typeof entry.code === 'string' ? { code: entry.code } : {}),
    ...(typeof entry.fixHint === 'string' ? { fixHint: entry.fixHint } : {}),
    ...(typeof entry.file === 'string' ? { file: entry.file } : {}),
    ...(typeof entry.line === 'number' ? { line: entry.line } : {}),
    ...(typeof entry.column === 'number' ? { column: entry.column } : {}),
  };
}

/**
 * Builds the real `hyperframes lint` runner: the pinned CLI from the
 * render package, run from the checkout root with `--json`, parsed
 * from stdout even when findings make it exit non-zero. A child that
 * cannot run or answers non-JSON reads as a failed outcome, which
 * the block lint reports as a process finding.
 *
 * Size reason (quality section 1): this stays one function because
 * spawning, JSON slicing, runtime-error detection, and finding
 * mapping are one ordered parse of a single child outcome; splitting
 * them would thread the captured child through several helpers.
 *
 * @param context - Run context (checkout root, environment, signal).
 * @param options - Optional timeout override, for tests with a hanging fake.
 * @returns The lint runner for one composition file.
 */
export function createHyperframesLintRunner(
  context: CommandContext,
  options: HyperframesRunnerOptions = {},
): HyperframesLintRunner {
  return async (compositionFile: string): Promise<HyperframesLintOutcome> => {
    const captured = await runChildCapture(
      'pnpm',
      ['--filter', '@cutroom/render', 'exec', 'hyperframes', 'lint', '--json', compositionFile],
      {
        cwd: context.repoRoot,
        env: hyperframesChildEnv(context),
        timeoutMs: options.timeoutMs ?? HYPERFRAMES_LINT_TIMEOUT_MS,
        memoryMb: options.memoryMb ?? HYPERFRAMES_MEMORY_MB,
        ...(options.memoryCapProbes !== undefined
          ? { memoryCapProbes: options.memoryCapProbes }
          : {}),
        ...(context.signal !== undefined ? { signal: context.signal } : {}),
      },
    );
    if (captured.failureDetail !== undefined) {
      return {
        status: 'failed',
        detail: captured.failureDetail,
        ...(captured.timedOut ? { timedOut: true } : {}),
        ...(captured.memoryExceeded ? { memoryExceeded: true } : {}),
      };
    }
    const jsonStart = captured.stdout.indexOf('{');
    const jsonEnd = captured.stdout.lastIndexOf('}');
    if (jsonStart === -1 || jsonEnd <= jsonStart) {
      const tail = captured.stderrTail.at(-1) ?? '';
      return {
        status: 'failed',
        detail:
          tail === ''
            ? `hyperframes lint produced no JSON output (exit ${String(captured.exitCode)})`
            : `hyperframes lint produced no JSON output: ${tail}`,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(captured.stdout.slice(jsonStart, jsonEnd + 1)) as unknown;
    } catch {
      return { status: 'failed', detail: 'hyperframes lint produced invalid JSON output' };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { status: 'failed', detail: 'hyperframes lint produced invalid JSON output' };
    }
    const report = parsed as Record<string, unknown>;
    // Runtime failures emit an error object on stdout, such as
    // `{"ok":false,"error":{"code":"runtime_error","message":...}}`,
    // with empty findings; surface its message as the failure detail
    // instead of synthesising a vague no-finding failure downstream.
    if (report.error !== undefined && report.error !== null) {
      return {
        status: 'failed',
        detail:
          hyperframesErrorMessage(captured.stdout) ?? 'hyperframes lint reported a runtime error',
      };
    }
    const rawFindings = Array.isArray(report.findings) ? report.findings : [];
    const findings = rawFindings
      .map((entry) => toHyperframesLintFinding(entry))
      .filter((entry): entry is HyperframesLintFinding => entry !== undefined);
    const ok =
      captured.exitCode === 0 &&
      findings.length === 0 &&
      (typeof report.ok !== 'boolean' || report.ok);
    return { status: 'ran', ok, findings };
  };
}

/**
 * Reads the `error.message` out of a HyperFrames `--json` report on
 * stdout, when the output carries one. Anything else (no JSON, no
 * error object) yields undefined so callers fall back to stderr.
 *
 * @param stdout - Captured HyperFrames stdout.
 * @returns The error message, or undefined.
 */
function hyperframesErrorMessage(stdout: string): string | undefined {
  const report = parseHyperframesJsonReport(stdout);
  if (report === undefined) {
    return undefined;
  }
  return hyperframesReportErrorMessage(report);
}

/**
 * Parses the JSON report HyperFrames prints on stdout, tolerating the
 * wrapper lines `pnpm exec` may add around it.
 *
 * @param stdout - Captured HyperFrames stdout.
 * @returns The report object, or undefined when stdout carries none.
 */
function parseHyperframesJsonReport(stdout: string): Record<string, unknown> | undefined {
  const jsonStart = stdout.indexOf('{');
  const jsonEnd = stdout.lastIndexOf('}');
  if (jsonStart === -1 || jsonEnd <= jsonStart) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.slice(jsonStart, jsonEnd + 1)) as unknown;
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

/**
 * Reads the `error.message` out of one parsed HyperFrames report. The
 * error is an object (`{code, message}`); an array form is tolerated by
 * reading its first entry, so older shapes never degrade to a vague
 * fallback when a message was reported.
 *
 * @param report - Parsed HyperFrames JSON report.
 * @returns The error message, or undefined when the report has none.
 */
function hyperframesReportErrorMessage(report: Record<string, unknown>): string | undefined {
  const errorValue: unknown = report.error;
  const errorRecord: unknown = Array.isArray(errorValue) ? errorValue[0] : errorValue;
  if (typeof errorRecord !== 'object' || errorRecord === null || Array.isArray(errorRecord)) {
    return undefined;
  }
  const message: unknown = (errorRecord as Record<string, unknown>).message;
  return typeof message === 'string' && message !== '' ? message : undefined;
}

/**
 * Reads the installed item names out of a successful
 * `hyperframes add --json` report on stdout. A tag install carries a
 * `tag` field beside its `installed` list; a single install carries
 * the requested item as `name` (its `installed` list also names any
 * dependencies, which are not separate requested blocks), so the
 * single-name form wins there.
 *
 * @param stdout - Captured HyperFrames stdout.
 * @returns The requested installed names, or undefined when unreadable.
 */
function hyperframesInstalledNames(stdout: string): string[] | undefined {
  const report = parseHyperframesJsonReport(stdout);
  if (report === undefined) {
    return undefined;
  }
  const installedValues = report.installed;
  const installedNames = Array.isArray(installedValues)
    ? installedValues.filter((entry): entry is string => typeof entry === 'string')
    : undefined;
  if (typeof report.tag === 'string') {
    return installedNames;
  }
  if (typeof report.name === 'string') {
    return [report.name];
  }
  return installedNames;
}

/**
 * Builds the real registry adder: `hyperframes add <name>` through
 * the pinned CLI in the render package, targeted at the block folder
 * with `--dir` and `--json`, clipboard skipped for headless runs.
 * Any non-zero exit or unrunnable child reads as a failed outcome
 * carrying the stderr tail for the finding.
 *
 * Size reason (quality section 1): this stays one function because
 * target-folder creation, the spawn, error-message selection, and
 * installed-name parsing are one ordered sequence over the single
 * registry name and its captured outcome.
 *
 * @param context - Run context (checkout root, environment, signal).
 * @param options - Optional timeout override, for tests with a hanging fake.
 * @returns The adder for one registry item.
 */
export function createRegistryAdder(
  context: CommandContext,
  options: HyperframesRunnerOptions = {},
): RegistryAdder {
  return async (registryName: string, targetDir: string): Promise<RegistryAddOutcome> => {
    // `hyperframes add --dir` is the project root and must already
    // exist (verified against hyperframes 0.10.27: a missing folder
    // fails with `Project folder not found`), so create it here; the
    // graphics add flow removes it again when the install fails.
    try {
      mkdirSync(targetDir, { recursive: true });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { status: 'failed', detail: `cannot create ${targetDir}: ${detail}` };
    }
    const captured = await runChildCapture(
      'pnpm',
      [
        '--filter',
        '@cutroom/render',
        'exec',
        'hyperframes',
        'add',
        registryName,
        '--dir',
        targetDir,
        '--no-clipboard',
        '--json',
      ],
      {
        cwd: context.repoRoot,
        env: hyperframesChildEnv(context),
        timeoutMs: options.timeoutMs ?? HYPERFRAMES_ADD_TIMEOUT_MS,
        memoryMb: options.memoryMb ?? HYPERFRAMES_MEMORY_MB,
        ...(options.memoryCapProbes !== undefined
          ? { memoryCapProbes: options.memoryCapProbes }
          : {}),
        ...(context.signal !== undefined ? { signal: context.signal } : {}),
      },
    );
    if (captured.failureDetail !== undefined) {
      return {
        status: 'failed',
        detail: captured.failureDetail,
        ...(captured.timedOut ? { timedOut: true } : {}),
        ...(captured.memoryExceeded ? { memoryExceeded: true } : {}),
      };
    }
    if (captured.exitCode !== 0) {
      // With `--json`, HyperFrames reports its real error as a JSON
      // object on stdout (`{"ok":false,"error":{"message":...}}`)
      // while pnpm adds its own wrapper lines on stderr, so the JSON
      // message wins when it is there.
      const jsonMessage = hyperframesErrorMessage(captured.stdout);
      const tail = [...captured.stderrTail].reverse().find((line) => line.trim() !== '') ?? '';
      return {
        status: 'failed',
        detail:
          jsonMessage ??
          (tail === ''
            ? `hyperframes add exited with code ${String(captured.exitCode)}`
            : tail.trim()),
      };
    }
    // Carry the requested installed names from the `--json` report so a
    // tag install (several items) is refused by the graphics add flow
    // instead of being mistaken for the one requested block.
    const installedNames = hyperframesInstalledNames(captured.stdout);
    return {
      status: 'added',
      ...(installedNames !== undefined ? { installedNames } : {}),
    };
  };
}

/**
 * Shared capture options for the P5.14 wrappers: one place where the
 * telemetry-off environment, the memory cap, and the run signal are
 * assembled, so catalog, check, and dev children all run capped and
 * quiet.
 *
 * @param context - Run context (checkout root, environment, signal).
 * @param options - Optional per-child timeout and cap overrides.
 * @param defaultTimeoutMs - Timeout for this wrapper when no override is given.
 * @returns Capture options for {@link runChildCapture}.
 */
function hyperframesCaptureOptions(
  context: CommandContext,
  options: HyperframesRunnerOptions,
  defaultTimeoutMs: number,
): {
  cwd: string;
  env: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs: number;
  memoryMb: number;
  memoryCapProbes?: MemoryCapProbes;
} {
  return {
    cwd: context.repoRoot,
    env: hyperframesChildEnv(context),
    timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
    memoryMb: options.memoryMb ?? HYPERFRAMES_MEMORY_MB,
    ...(options.memoryCapProbes !== undefined ? { memoryCapProbes: options.memoryCapProbes } : {}),
    ...(context.signal !== undefined ? { signal: context.signal } : {}),
  };
}

/**
 * Maps a failed capture onto the shared failure outcome shape the
 * graphics flows consume: timeouts and memory-cap kills keep their
 * flags so the finding codes stay precise.
 *
 * @param captured - Captured child outcome.
 * @returns The failed outcome fields, without the status word.
 */
function failedCaptureOutcome(captured: CapturedChild): {
  detail: string;
  timedOut?: boolean;
  memoryExceeded?: boolean;
} {
  return {
    detail: captured.failureDetail ?? 'hyperframes child failed',
    ...(captured.timedOut ? { timedOut: true } : {}),
    ...(captured.memoryExceeded ? { memoryExceeded: true } : {}),
  };
}

/**
 * Narrows one catalog result entry to a {@link CatalogItem}, dropping
 * entries without a usable name instead of trusting the JSON shape.
 *
 * @param value - One entry of the catalog results array.
 * @returns The narrowed item, or undefined when malformed.
 */
function toCatalogItem(value: unknown): CatalogItem | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  if (typeof entry.name !== 'string' || entry.name === '') {
    return undefined;
  }
  const tags = Array.isArray(entry.tags)
    ? entry.tags.filter((tag): tag is string => typeof tag === 'string')
    : undefined;
  return {
    name: entry.name,
    ...(typeof entry.type === 'string' ? { type: entry.type } : {}),
    ...(typeof entry.title === 'string' ? { title: entry.title } : {}),
    ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
    ...(tags !== undefined && tags.length > 0 ? { tags } : {}),
  };
}

/**
 * Builds the real catalog runner: `hyperframes catalog --query <q>
 * --json` through the pinned CLI, with `--on-device` only when the
 * caller opted in (the words tier is the default and works offline
 * from the cached manifest). The JSON envelope names the tier that
 * answered and carries `results` with each item's name, type, title,
 * description, and tags (verified against hyperframes 0.10.42).
 *
 * @param context - Run context (checkout root, environment, signal).
 * @param options - Optional timeout override, for tests with a hanging fake.
 * @returns The catalog runner for `blocks search`.
 */
export function createHyperframesCatalogRunner(
  context: CommandContext,
  options: HyperframesRunnerOptions = {},
): CatalogRunner {
  return async (query, searchOptions): Promise<CatalogOutcome> => {
    const captured = await runChildCapture(
      'pnpm',
      [
        '--filter',
        '@cutroom/render',
        'exec',
        'hyperframes',
        'catalog',
        '--query',
        query,
        '--json',
        ...(searchOptions.onDevice ? ['--on-device'] : []),
      ],
      hyperframesCaptureOptions(context, options, HYPERFRAMES_CATALOG_TIMEOUT_MS),
    );
    if (captured.failureDetail !== undefined) {
      return { status: 'failed', ...failedCaptureOutcome(captured) };
    }
    const report = parseHyperframesJsonReport(captured.stdout);
    if (report === undefined) {
      const tail = captured.stderrTail.at(-1) ?? '';
      return {
        status: 'failed',
        detail:
          hyperframesErrorMessage(captured.stdout) ??
          (tail === ''
            ? `hyperframes catalog produced no JSON output (exit ${String(captured.exitCode)})`
            : `hyperframes catalog produced no JSON output: ${tail}`),
      };
    }
    if (report.error !== undefined && report.error !== null) {
      return {
        status: 'failed',
        detail: hyperframesReportErrorMessage(report) ?? 'hyperframes catalog reported an error',
      };
    }
    const rawItems = Array.isArray(report.results)
      ? report.results
      : Array.isArray(report.items)
        ? report.items
        : [];
    const items = rawItems
      .map((entry) => toCatalogItem(entry))
      .filter((entry): entry is CatalogItem => entry !== undefined);
    return {
      status: 'ran',
      tier:
        typeof report.tier === 'string'
          ? report.tier
          : searchOptions.onDevice
            ? 'on-device'
            : 'words',
      ...(typeof report.total === 'number' ? { total: report.total } : {}),
      items,
    };
  };
}

/**
 * Narrows one `hyperframes check` finding entry (from any pass
 * section) to the fields the block check maps, dropping malformed
 * entries. Layout entries carry `sourceFile` where lint entries
 * carry `file`; both spellings are accepted, as are `fixHint` and
 * the `fix` alias.
 *
 * @param value - One finding entry.
 * @param section - Check pass that reported it, when known.
 * @returns The narrowed finding, or undefined when malformed.
 */
function toHyperframesCheckFinding(
  value: unknown,
  section?: string,
): HyperframesCheckFinding | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const message = entry.message;
  if (typeof message !== 'string' || message === '') {
    return undefined;
  }
  const fixHint = entry.fixHint ?? entry.fix;
  const file = entry.file ?? entry.sourceFile;
  return {
    severity: typeof entry.severity === 'string' ? entry.severity : 'error',
    message,
    ...(typeof entry.code === 'string' ? { code: entry.code } : {}),
    ...(typeof fixHint === 'string' ? { fixHint } : {}),
    ...(section !== undefined ? { section } : {}),
    ...(typeof file === 'string' ? { file } : {}),
    ...(typeof entry.line === 'number' ? { line: entry.line } : {}),
    ...(typeof entry.column === 'number' ? { column: entry.column } : {}),
  };
}

/**
 * Collects every finding from one `hyperframes check --json` report:
 * each pass section (`lint`, `runtime`, `layout`, `motion`,
 * `contrast`, `craft`, or any future section object carrying a
 * `findings` list) contributes its entries tagged with the section
 * name, and a top-level `findings` list contributes untagged ones.
 * Verified against hyperframes 0.10.42 output on a starter block.
 *
 * @param report - Parsed check report.
 * @returns Every narrowed finding, in report order.
 */
function collectHyperframesCheckFindings(
  report: Record<string, unknown>,
): HyperframesCheckFinding[] {
  const findings: HyperframesCheckFinding[] = [];
  const collectFrom = (entries: readonly unknown[], section?: string): void => {
    for (const entry of entries) {
      const narrowed = toHyperframesCheckFinding(entry, section);
      if (narrowed !== undefined) {
        findings.push(narrowed);
      }
    }
  };
  if (Array.isArray(report.findings)) {
    collectFrom(report.findings);
  }
  for (const [sectionName, sectionValue] of Object.entries(report)) {
    if (
      typeof sectionValue === 'object' &&
      sectionValue !== null &&
      !Array.isArray(sectionValue) &&
      Array.isArray((sectionValue as Record<string, unknown>).findings)
    ) {
      collectFrom(
        (sectionValue as Record<string, unknown>).findings as readonly unknown[],
        sectionName,
      );
    }
  }
  return findings;
}

/**
 * Builds the real check runner: `hyperframes check <stagedDir>
 * --json` through the pinned CLI, findings flattened from the
 * per-pass sections even when findings make it exit non-zero. A
 * child that cannot run or answers non-JSON reads as a failed
 * outcome, which the block check reports as a process finding.
 *
 * @param context - Run context (checkout root, environment, signal).
 * @param options - Optional timeout override, for tests with a hanging fake.
 * @returns The check runner for one staged block project.
 */
export function createHyperframesCheckRunner(
  context: CommandContext,
  options: HyperframesRunnerOptions = {},
): HyperframesCheckRunner {
  return async (stagedDir): Promise<HyperframesCheckOutcome> => {
    const captured = await runChildCapture(
      'pnpm',
      ['--filter', '@cutroom/render', 'exec', 'hyperframes', 'check', stagedDir, '--json'],
      hyperframesCaptureOptions(context, options, HYPERFRAMES_CHECK_TIMEOUT_MS),
    );
    if (captured.failureDetail !== undefined) {
      return { status: 'failed', ...failedCaptureOutcome(captured) };
    }
    const report = parseHyperframesJsonReport(captured.stdout);
    if (report === undefined) {
      const tail = captured.stderrTail.at(-1) ?? '';
      return {
        status: 'failed',
        detail:
          hyperframesErrorMessage(captured.stdout) ??
          (tail === ''
            ? `hyperframes check produced no JSON output (exit ${String(captured.exitCode)})`
            : `hyperframes check produced no JSON output: ${tail}`),
      };
    }
    if (report.error !== undefined && report.error !== null) {
      return {
        status: 'failed',
        detail:
          hyperframesReportErrorMessage(report) ?? 'hyperframes check reported a runtime error',
      };
    }
    const findings = collectHyperframesCheckFindings(report);
    const ok =
      captured.exitCode === 0 &&
      (typeof report.ok !== 'boolean' || report.ok) &&
      findings.every((item) => item.severity !== 'error');
    return { status: 'ran', ok, findings };
  };
}

/**
 * Reads the printed Studio URL out of one background preview start:
 * the `--json` lifecycle report carries `result.studioUrl` (verified
 * live against hyperframes 0.10.42), and the plain-text form prints
 * a `Studio    http://...` line, which is the fallback for output
 * without JSON.
 *
 * @param stdout - Captured HyperFrames stdout.
 * @returns The preview URL, or undefined when the output carries none.
 */
function previewUrlFromStdout(stdout: string): string | undefined {
  const report = parseHyperframesJsonReport(stdout);
  const resultValue: unknown = report?.result;
  if (typeof resultValue === 'object' && resultValue !== null && !Array.isArray(resultValue)) {
    const result = resultValue as Record<string, unknown>;
    if (typeof result.studioUrl === 'string' && result.studioUrl !== '') {
      return result.studioUrl;
    }
    if (typeof result.serverUrl === 'string' && result.serverUrl !== '') {
      return result.serverUrl;
    }
  }
  const studioLine = /Studio\s+(https?:\/\/\S+)/.exec(stdout);
  if (studioLine?.[1] !== undefined) {
    return studioLine[1];
  }
  const anyUrl = /(https?:\/\/\S+)/.exec(stdout);
  return anyUrl?.[1]?.replace(/[.,)]$/, '');
}

/**
 * Summarises one parsed keyframes payload into human lines: one line
 * per composition with its tween, trace, CSS-keyframe, and anime
 * counts, exactly the lists HyperFrames reports per composition
 * (verified live against hyperframes 0.10.42). An unrecognized
 * payload shape still gets one line naming the composition count it
 * carries, and the full payload rides in the command result.
 *
 * @param payload - Parsed keyframes payload from the dev runner.
 * @returns Human-readable lines listing the keyframes.
 */
function keyframesSummaryLines(payload: unknown): string[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return ['Keyframes: the runner returned no readable keyframes payload.'];
  }
  const compositions: unknown = (payload as Record<string, unknown>).compositions;
  if (!Array.isArray(compositions)) {
    return ['Keyframes listed.'];
  }
  const countOf = (entry: Record<string, unknown>, key: string): number =>
    Array.isArray(entry[key]) ? entry[key].length : 0;
  return compositions.map((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return '- (unnamed composition)';
    }
    const composition = entry as Record<string, unknown>;
    const name =
      typeof composition.composition === 'string'
        ? composition.composition
        : typeof composition.source === 'string'
          ? composition.source
          : '(unnamed composition)';
    return (
      `- ${name}: ${String(countOf(composition, 'tweens'))} tweens, ` +
      `${String(countOf(composition, 'traces'))} traces, ` +
      `${String(countOf(composition, 'cssKeyframes'))} CSS keyframes, ` +
      `${String(countOf(composition, 'anime'))} anime`
    );
  });
}

/**
 * Builds the real dev runner: `hyperframes preview --background
 * --no-open --json`, `snapshot`, or `keyframes` against the staged
 * project through the pinned CLI. The preview flags are the pinned
 * 0.10.42 CLI's own documented form (its `--help` lists
 * `--background`, `--no-open`, and the lifecycle `--json`, and a
 * live background start with them returns the JSON report carrying
 * the Studio URL, which this runner surfaces as `previewUrl`):
 * preview starts detached so the command returns while the server
 * keeps serving the staging folder; snapshot stills land in the
 * staging folder's usual `.hyperframes/artifacts/snapshots` output,
 * which the caller reports; keyframes runs answer with the parsed
 * JSON payload carried on the outcome. Non-zero exits surface the
 * JSON error message or the stderr tail as the failure detail.
 *
 * @param context - Run context (checkout root, environment, signal).
 * @param options - Optional timeout override, for tests with a hanging fake.
 * @returns The dev runner for one staged block project.
 */
export function createBlockDevRunner(
  context: CommandContext,
  options: HyperframesRunnerOptions = {},
): BlockDevRunner {
  return async (mode, stagedDir): Promise<BlockDevOutcome> => {
    const [hyperframesCommand, extraArgs, defaultTimeoutMs]: [string, readonly string[], number] =
      mode === 'snapshot'
        ? ['snapshot', ['--json'], HYPERFRAMES_SNAPSHOT_TIMEOUT_MS]
        : mode === 'keyframes'
          ? ['keyframes', ['--json'], HYPERFRAMES_KEYFRAMES_TIMEOUT_MS]
          : ['preview', ['--background', '--no-open', '--json'], HYPERFRAMES_PREVIEW_TIMEOUT_MS];
    const captured = await runChildCapture(
      'pnpm',
      [
        '--filter',
        '@cutroom/render',
        'exec',
        'hyperframes',
        hyperframesCommand,
        stagedDir,
        ...extraArgs,
      ],
      hyperframesCaptureOptions(context, options, defaultTimeoutMs),
    );
    if (captured.failureDetail !== undefined) {
      return { status: 'failed', ...failedCaptureOutcome(captured) };
    }
    if (captured.exitCode !== 0) {
      const jsonMessage = hyperframesErrorMessage(captured.stdout);
      const tail = [...captured.stderrTail].reverse().find((line) => line.trim() !== '') ?? '';
      return {
        status: 'failed',
        detail:
          jsonMessage ??
          (tail === ''
            ? `hyperframes ${hyperframesCommand} exited with code ${String(captured.exitCode)}`
            : tail.trim()),
      };
    }
    if (mode === 'preview') {
      // The background start answers with the lifecycle JSON report
      // carrying the Studio URL; surface that URL instead of
      // discarding the child output that printed it. A report with
      // `ok: false` is a failed start even on a zero exit.
      const report = parseHyperframesJsonReport(captured.stdout);
      const reportError: unknown = report?.error;
      if (report !== undefined && reportError !== undefined && reportError !== null) {
        return {
          status: 'failed',
          detail: hyperframesReportErrorMessage(report) ?? 'hyperframes preview reported an error',
        };
      }
      const previewUrl = previewUrlFromStdout(captured.stdout);
      return {
        status: 'ran',
        detail:
          previewUrl !== undefined
            ? `HyperFrames preview started at ${previewUrl} for the staging folder at ${stagedDir}.`
            : `HyperFrames preview started for the staging folder at ${stagedDir}.`,
        ...(previewUrl !== undefined ? { previewUrl } : {}),
      };
    }
    if (mode === 'keyframes') {
      // The keyframes JSON is the payload the user asked for; carry
      // it through instead of reducing the run to a bare count line.
      const payload = parseHyperframesJsonReport(captured.stdout);
      if (payload === undefined) {
        const tail = captured.stderrTail.at(-1) ?? '';
        return {
          status: 'failed',
          detail:
            hyperframesErrorMessage(captured.stdout) ??
            (tail === ''
              ? 'hyperframes keyframes produced no JSON output'
              : `hyperframes keyframes produced no JSON output: ${tail}`),
        };
      }
      return {
        status: 'ran',
        detail: `Keyframes listed for the staged folder at ${stagedDir}.`,
        keyframes: payload,
      };
    }
    return {
      status: 'ran',
      detail: `Snapshot stills written under ${join(stagedDir, '.hyperframes', 'artifacts', 'snapshots')}.`,
    };
  };
}
