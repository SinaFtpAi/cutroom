import { readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

import { envelope } from '@cutroom/core';
import { isFourKInput } from '@cutroom/media';
import type { Envelope, ExecutePlanOptions, Finding, Locks, Plan, RunOutcome } from '@cutroom/core';
import type { DoctorFixRunner, DoctorProbes } from '@cutroom/media';

import type { ActionCliExecutor } from './commands/action.js';

/**
 * One `sound search`/`sound fetch` bridge call as the CLI sees it: the
 * Openverse tool and operation, the validated params, optional input
 * files (a saved search result for fetch), and the staging folders the
 * tool writes into. The minimal shape keeps the CLI free of a bridge
 * dependency; the nodes package supplies the real runner.
 */
export interface SoundBridgeOptions {
  /** Tool directory name under `py/tools`, such as `openverse`. */
  tool: string;
  /** Operation name, such as `search` or `fetch`. */
  operation: string;
  /** Operation params, validated by the tool's own request model. */
  params: Record<string, unknown>;
  /** Input name to file path, for every input the operation declared. */
  inputs: Record<string, string>;
  /** Folder the tool moves its finished outputs into. */
  outDir: string;
  /** Scratch folder the tool writes outputs to while running. */
  tmpDir: string;
  /** Cancellation signal forwarded to the runner. */
  signal?: AbortSignal;
}

/**
 * One bridge result as the CLI sees it: the ok flag, output paths by
 * name, and every finding the tool produced (errors included, so a
 * refused licence reaches the user unchanged).
 */
export interface SoundBridgeResult {
  /** True when the operation succeeded and outputs are ready. */
  ok: boolean;
  /** Output name to file path, for every output the operation declared. */
  outputs: Record<string, string>;
  /** Every finding the tool produced, errors included. */
  findings: Finding[];
}

/**
 * The sound bridge runner operations call: the real Openverse runner
 * by default, or a fake in tests so the CLI mapping runs offline.
 */
export type SoundBridgeRunner = (options: SoundBridgeOptions) => Promise<SoundBridgeResult>;

/**
 * Everything the CLI needs from its host process, injected so tests can
 * capture output and run in a fake folder without touching the terminal.
 * `main` builds the real one from `process`; nothing else in the package
 * reads `process` directly.
 */
export interface CliIO {
  /** Writes text to standard output. */
  writeOut: (text: string) => void;
  /** Writes text to standard error. */
  writeErr: (text: string) => void;
  /** Directory relative paths resolve against (the caller's cwd). */
  cwd: string;
  /** Environment for `${VAR}` expansion and `NO_COLOR` handling. */
  env: Readonly<Record<string, string | undefined>>;
  /** Whether stdout is a terminal; colour is offered only then. */
  isTTY?: boolean;
  /** Doctor probe overrides for tests; real probes by default. */
  doctorProbes?: Partial<DoctorProbes>;
  /** Doctor project-fix runner for tests; real spawns by default. */
  doctorFixRunner?: DoctorFixRunner;
  /** Cutroom checkout root; defaults to this package's own location. */
  repoRoot?: string;
  /** Aborted when the user interrupts the run. */
  signal?: AbortSignal;
  /** Plan executor override for tests; the real executor by default. */
  runExecutor?: (plan: Plan, options: ExecutePlanOptions) => Promise<RunOutcome>;
  /** Openverse bridge runner override for tests; the real runner by default. */
  soundRunner?: SoundBridgeRunner;
  /** Action server transport override for tests; built from the environment by default. */
  actionExecutor?: ActionCliExecutor;
}

/**
 * The per-run context command handlers work against: where they run, which
 * workspace the user named, and where the Cutroom checkout lives (for the
 * built-in base presets and `setup.sh`).
 */
export interface CommandContext {
  /** Directory relative paths resolve against. */
  cwd: string;
  /** Environment for `${VAR}` expansion in user files. */
  env: Readonly<Record<string, string | undefined>>;
  /** `--workspace` value as given, when the user passed one. */
  workspaceDir?: string;
  /** Absolute Cutroom checkout root holding `presets/base` and `setup.sh`. */
  repoRoot: string;
  /** Aborted when the user interrupts the run. */
  signal?: AbortSignal;
  /** Doctor probe overrides for tests; real probes by default. */
  doctorProbes?: Partial<DoctorProbes>;
  /** Doctor project-fix runner for tests; real spawns by default. */
  doctorFixRunner?: DoctorFixRunner;
  /** Plan executor override for tests; the real executor by default. */
  runExecutor?: (plan: Plan, options: ExecutePlanOptions) => Promise<RunOutcome>;
  /** Openverse bridge runner override for tests; the real runner by default. */
  soundRunner?: SoundBridgeRunner;
  /** Action server transport override for tests; built from the environment by default. */
  actionExecutor?: ActionCliExecutor;
  /** Machine locks for the executor run; the run command supplies its own. */
  locks?: Locks;
  /** Stderr writer for streamed progress lines; unset outside the binary. */
  writeErr?: (text: string) => void;
  /** Whether `--json` was passed, so progress can stream as JSON lines. */
  json?: boolean;
}

/**
 * What one command produced: the value `--json` prints inside the envelope,
 * every finding raised on the way, and the lines the human renderer shows
 * in place of the raw result. Handlers build plain data only; rendering
 * (envelope, grouping, colour) lives here so every command reads the same.
 */
export interface CommandOutcome {
  /** Command name as printed in the envelope, for example `preset explain`. */
  command: string;
  /** Command result value, absent when the command produced none. */
  result?: unknown;
  /** Every finding raised while the command ran. */
  findings: readonly Finding[];
  /** Human-readable result lines, shown instead of the raw result. */
  humanLines?: readonly string[];
  /**
   * Process exit code overriding the findings-derived one, for the
   * frozen human-gate code 3 (architecture section 7): a run stopped
   * at a gate carries no error finding, so findings alone would
   * wrongly report success.
   */
  exitCode?: number;
  /**
   * True when stdout belongs to a protocol session (the `mcp` stdio
   * transport): the outcome renders to stderr only, because anything
   * written to stdout after the session would corrupt the client's
   * protocol pipe with a non-JSON-RPC line.
   */
  suppressStdout?: boolean;
}

/**
 * One published final generation, resolved once from the pointer
 * `renders/current.json` the run command atomically flips: the video
 * and its measured timeline always describe each other because both
 * come from the same generation folder.
 */
export interface FinalGeneration {
  /** Absolute path of the generation's final video. */
  finalPath: string;
  /** Absolute path of the generation's timeline, when it has one. */
  timelinePath?: string;
  /** Generation id from the pointer, when a pointer was present. */
  generation?: string;
}

/**
 * Resolves the current final generation for one edit folder.
 *
 * The pointer is read exactly once by each caller, so a concurrent
 * run publishing a new generation cannot swap the video mid-command.
 * A missing or malformed pointer (older edits) falls back to the
 * legacy `renders/final.mp4` beside `edit/timeline.json`, and any
 * pointer path escaping the edit folder is ignored.
 *
 * @param editDir - Edit folder holding `renders/`.
 * @returns The resolved final (and timeline) paths.
 */
export async function resolveFinalGeneration(editDir: string): Promise<FinalGeneration> {
  const legacyFinalPath = join(editDir, 'renders', 'final.mp4');
  const legacyTimelinePath = join(editDir, 'edit', 'timeline.json');
  let pointerValue: unknown;
  try {
    pointerValue = JSON.parse(
      await readFile(join(editDir, 'renders', 'current.json'), 'utf8'),
    ) as unknown;
  } catch {
    return { finalPath: legacyFinalPath, timelinePath: legacyTimelinePath };
  }
  if (typeof pointerValue !== 'object' || pointerValue === null) {
    return { finalPath: legacyFinalPath, timelinePath: legacyTimelinePath };
  }
  const pointer = pointerValue as Record<string, unknown>;
  const containedPath = (candidate: unknown): string | undefined => {
    if (typeof candidate !== 'string' || candidate === '') {
      return undefined;
    }
    const resolvedCandidate = resolve(editDir, candidate);
    const resolvedEditDir = resolve(editDir);
    return resolvedCandidate === resolvedEditDir ||
      resolvedCandidate.startsWith(`${resolvedEditDir}${sep}`)
      ? resolvedCandidate
      : undefined;
  };
  const generationFinalPath = containedPath(pointer.finalPath);
  const generationTimelinePath = containedPath(pointer.timelinePath);
  return {
    finalPath: generationFinalPath ?? legacyFinalPath,
    timelinePath: generationTimelinePath ?? legacyTimelinePath,
    ...(typeof pointer.generation === 'string' ? { generation: pointer.generation } : {}),
  };
}

/**
 * Decode-thread arguments for one CLI ffmpeg invocation over a probed
 * final: a 4K final decodes with `-threads 2` before its `-i` input
 * (constitution C9, the same cap every media and node decode applies),
 * and smaller finals decode uncapped. Callers spread the result
 * before the input argument so the cap binds the decoder, not the
 * encoder.
 *
 * @param width - Probed final width, when known.
 * @param height - Probed final height, when known.
 * @returns `['-threads', '2']` for a 4K final, otherwise empty.
 */
export function decodeThreadsArgs(width: number | null, height: number | null): string[] {
  return isFourKInput(width, height) ? ['-threads', '2'] : [];
}

/**
 * Renderer switches from the global flags: JSON envelope instead of human
 * text, quiet (no status line), and colour when a terminal wants it.
 */
export interface RenderOptions {
  /** Print the JSON envelope instead of human text. */
  json: boolean;
  /** Suppress the trailing status line. */
  quiet: boolean;
  /** Colour severity words (only ever true for human output). */
  color: boolean;
}

/** ANSI colour codes per severity; the human renderer is the only writer. */
const SEVERITY_COLORS: Record<Finding['severity'], string> = {
  error: '\u001b[31m',
  warning: '\u001b[33m',
  info: '\u001b[36m',
};

/** ANSI reset that ends a coloured severity word. */
const ANSI_RESET = '\u001b[0m';

/**
 * Sorts findings by file, line, column, key path and code, so every render
 * of the same run reads in file order (quality section 2: sorted by file
 * and line, all at once). Findings without a file sort first under an
 * empty name, which the human renderer shows as the general group.
 *
 * @param findings - Findings to sort (the input list is not mutated).
 * @returns A new sorted list.
 */
export function sortFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort((left, right) => {
    const leftFile = left.location?.file ?? '';
    const rightFile = right.location?.file ?? '';
    if (leftFile !== rightFile) {
      return leftFile < rightFile ? -1 : 1;
    }
    const lineDelta = (left.location?.line ?? 0) - (right.location?.line ?? 0);
    if (lineDelta !== 0) {
      return lineDelta;
    }
    const columnDelta = (left.location?.column ?? 0) - (right.location?.column ?? 0);
    if (columnDelta !== 0) {
      return columnDelta;
    }
    const leftKeyPath = left.location?.keyPath ?? '';
    const rightKeyPath = right.location?.keyPath ?? '';
    if (leftKeyPath !== rightKeyPath) {
      return leftKeyPath < rightKeyPath ? -1 : 1;
    }
    if (left.code !== right.code) {
      return left.code < right.code ? -1 : 1;
    }
    return left.message < right.message ? -1 : left.message > right.message ? 1 : 0;
  });
}

/**
 * Formats the location suffix of one finding line: `(line L, column C)`
 * when a file position exists, plus `[key.path]` when a key path does.
 *
 * @param item - The finding to format a location for.
 * @returns The suffix, or an empty string when there is no location.
 */
function formatLocation(item: Finding): string {
  const parts: string[] = [];
  const line = item.location?.line;
  const column = item.location?.column;
  if (line !== undefined) {
    parts.push(
      column === undefined
        ? `(line ${String(line)})`
        : `(line ${String(line)}, column ${String(column)})`,
    );
  }
  const keyPath = item.location?.keyPath;
  if (keyPath !== undefined && keyPath !== '') {
    parts.push(`[${keyPath}]`);
  }
  return parts.length === 0 ? '' : ` ${parts.join(' ')}`;
}

/**
 * Renders one finding as its human lines: severity, code, location and
 * what is wrong on the first line, then the exact fix as a `Hint:` line.
 *
 * @param item - The finding to render.
 * @param color - Whether to colour the severity word.
 * @returns The finding's lines.
 */
function formatFinding(item: Finding, color: boolean): string[] {
  const severityWord = color
    ? `${SEVERITY_COLORS[item.severity]}${item.severity}${ANSI_RESET}`
    : item.severity;
  return [
    `  ${severityWord} ${item.code}${formatLocation(item)} ${item.message}`,
    `    Hint: ${item.hint}`,
  ];
}

/**
 * Renders one command outcome to the terminal and returns its envelope.
 *
 * JSON mode prints exactly one envelope object on stdout (architecture
 * section 4). Human mode prints findings grouped by file (sorted, coloured
 * by severity unless colour is off), then the command's own result lines,
 * then a one-word status line unless quiet. This is the one place allowed
 * to write output (quality section 1). An outcome with
 * `suppressStdout` set (the `mcp` stdio session) renders to stderr
 * instead, so stdout carries protocol messages only.
 *
 * @param outcome - What the command produced.
 * @param options - JSON, quiet and colour switches from the global flags.
 * @param io - The host IO to write through.
 * @param durationMs - Wall time of the command, stamped on the envelope.
 * @returns The envelope that was rendered.
 */
export function renderOutcome(
  outcome: CommandOutcome,
  options: RenderOptions,
  io: CliIO,
  durationMs: number,
): Envelope<unknown> {
  const sortedFindings = sortFindings(outcome.findings);
  const renderedEnvelope = envelope(outcome.command, outcome.result, sortedFindings, durationMs);
  // Stdio protocol sessions own stdout: render there would inject a
  // non-protocol line into the client's pipe after the last message.
  const write = outcome.suppressStdout === true ? io.writeErr : io.writeOut;
  if (options.json) {
    write(`${JSON.stringify(renderedEnvelope)}\n`);
    return renderedEnvelope;
  }

  const lines: string[] = [];
  const findingsByFile = new Map<string, Finding[]>();
  for (const item of sortedFindings) {
    const fileKey = item.location?.file ?? '(general)';
    const group = findingsByFile.get(fileKey) ?? [];
    group.push(item);
    findingsByFile.set(fileKey, group);
  }
  for (const fileKey of [...findingsByFile.keys()].sort()) {
    lines.push(fileKey);
    for (const item of findingsByFile.get(fileKey) ?? []) {
      lines.push(...formatFinding(item, options.color));
    }
  }
  lines.push(...(outcome.humanLines ?? []));
  if (!options.quiet) {
    lines.push(`${outcome.command}: ${renderedEnvelope.ok ? 'ok' : 'failed'}`);
  }
  if (lines.length > 0) {
    write(`${lines.join('\n')}\n`);
  }
  return renderedEnvelope;
}
