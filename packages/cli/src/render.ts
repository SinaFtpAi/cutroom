import { envelope } from '@cutroom/core';
import type { Envelope, ExecutePlanOptions, Finding, Plan, RunOutcome } from '@cutroom/core';
import type { DoctorFixRunner, DoctorProbes } from '@cutroom/media';

/**
 * Removes a just-published final video as the rollback for a failed
 * timeline publish (run command): resolves with the failure finding
 * when the file remains, or undefined when it is gone. Injectable so
 * tests can force the removal-failure branch of the caller instead of
 * only pinning the default remover in isolation.
 */
export type PublishedFinalRemover = (finalPath: string) => Promise<Finding | undefined>;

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
  /** Published-final remover override for tests; the real remover by default. */
  removePublishedFinal?: PublishedFinalRemover;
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
  /** Published-final remover override for tests; the real remover by default. */
  removePublishedFinal?: PublishedFinalRemover;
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
 * to write output (quality section 1).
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
  if (options.json) {
    io.writeOut(`${JSON.stringify(renderedEnvelope)}\n`);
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
    io.writeOut(`${lines.join('\n')}\n`);
  }
  return renderedEnvelope;
}
