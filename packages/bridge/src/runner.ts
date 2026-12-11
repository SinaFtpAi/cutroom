import { CutroomError, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';

import type { BridgeLogLine, BridgeRequest, BridgeResponse } from './protocol.js';
import { BRIDGE_PROTOCOL_VERSION, BridgeLogLineSchema, BridgeResponseSchema } from './protocol.js';
import type { BridgeMemoryCapMode, ProcessCommand } from './spawn.js';
import { spawnCaptured } from './spawn.js';

/**
 * A process command for the bridge runner: the frozen `uv run` of a
 * Python tool by default, or an explicit override in tests.
 */
export type BridgeCommand = ProcessCommand;

/**
 * Everything one bridge invocation needs: which tool operation to run,
 * the request fields of architecture section 6, and the run limits.
 */
export interface RunBridgeOptions {
  /** Tool directory name under `py/tools`, such as `echo`. */
  tool: string;
  /** Operation name the tool should perform, such as `echo`. */
  operation: string;
  /** Operation params, validated by the tool's own request model. */
  params: Record<string, unknown>;
  /** Input name to file path, for every input the operation declared. */
  inputs: Record<string, string>;
  /** Folder the tool moves its finished outputs into. */
  outDir: string;
  /** Scratch folder the tool writes outputs to while running. */
  tmpDir: string;
  /** Repository root holding `py/tools`; the process cwd when unset. */
  cwd?: string | undefined;
  /** Command override; defaults to {@link bridgeToolCommand}. */
  command?: BridgeCommand | undefined;
  /** Milliseconds before the tool is timed out; see {@link DEFAULT_TIMEOUT_MS}. */
  timeoutMs?: number | undefined;
  /** Milliseconds between SIGTERM and SIGKILL; defaults to 10 s (section 6). */
  killGraceMs?: number | undefined;
  /** Node memory cap in megabytes, forwarded to the spawn helper. */
  memoryMb?: number | undefined;
  /**
   * Cap mechanism to use: `auto` (the default) detects systemd-run
   * first, a concrete kind forces that mechanism for tests and
   * doctor-style diagnosis.
   */
  memoryCap?: BridgeMemoryCapMode | undefined;
  /** Cancellation signal forwarded to the spawn helper. */
  signal?: AbortSignal | undefined;
  /** Maximum stdout response bytes retained; see the spawn helper defaults. */
  stdoutMaxBytes?: number | undefined;
  /** Maximum bytes in one stderr line; see the spawn helper defaults. */
  stderrLineMaxBytes?: number | undefined;
  /** Maximum bytes retained in the stderr tail; see the spawn helper defaults. */
  stderrTailMaxBytes?: number | undefined;
  /** Extra environment for the tool; secrets travel here, never in argv. */
  env?: Record<string, string> | undefined;
  /** Receives each JSON log line the tool writes to stderr, in order. */
  onLog?: ((line: BridgeLogLine) => void) | undefined;
}

/**
 * Default tool timeout: ten minutes. Long tools (transcription,
 * enhancement) pass an explicit larger `timeoutMs` from their node
 * resources; a missing timeout must never hang a run forever.
 */
const DEFAULT_TIMEOUT_MS = 600_000;

/**
 * SIGTERM-to-SIGKILL grace from architecture section 6: cancel with
 * SIGTERM, then SIGKILL after 10 s.
 */
const DEFAULT_KILL_GRACE_MS = 10_000;

/**
 * Characters of a malformed stdout kept in finding data. Enough to
 * diagnose a bad response without flooding the run log.
 */
const STDOUT_SNIPPET_LIMIT = 1000;

/** Tool stderr lines summarized into one finding detail. */
const SUMMARY_LINE_COUNT = 3;

/** Characters of one summarized stderr line kept in a finding. */
const SUMMARY_LINE_LIMIT = 300;

/** Characters of one sanitized detail kept in a finding message. */
const DETAIL_LIMIT = 1000;

/**
 * Secret shapes a tool could echo onto stderr: `name=value` and
 * `name: value` pairs for credential-like keys (quoted or bare,
 * including compound names such as `OPENAI_API_KEY`), bearer tokens,
 * plus `sk-...` API key tokens. Values are replaced before any
 * detail reaches a finding, so a secret a tool printed is never
 * printed again.
 */
const SECRET_VALUE_REPLACEMENTS: readonly (readonly [RegExp, string])[] = [
  [/\b(bearer)(\s+)[^\s,;}\]]+/gi, '$1$2[redacted]'],
  [
    /\b([A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?token|auth[_-]?token|authorization|password|passwd|secret|token|credential)[A-Za-z0-9_-]*)(\s*[:=]\s*)(?!bearer\s)("[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
    '$1$2[redacted]',
  ],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]'],
];

/**
 * Object keys whose whole value is treated as a credential: the key
 * ends with a credential word (so `token_count` stays a count, while
 * `openai_api_key` is redacted) or is exactly `token`/`tokens`.
 */
const SECRET_KEY_PATTERN =
  /(?:api[_-]?key|access[_-]?token|auth[_-]?token|authorization|password|passwd|secret|credentials?|private[_-]?key)$|^tokens?$/i;

/**
 * Redacts secret-shaped values inside one string, leaving every
 * other character (including whitespace) untouched.
 *
 * @param text - Raw tool-provided text.
 * @returns The text with credential values replaced by `[redacted]`.
 */
export function redactSecretValues(text: string): string {
  let redacted = text;
  for (const [pattern, replacement] of SECRET_VALUE_REPLACEMENTS) {
    redacted = redacted.replace(pattern, replacement);
  }
  return redacted;
}

/**
 * Redacts secrets in an arbitrary JSON-shaped value: strings get
 * {@link redactSecretValues}, objects and arrays recurse, and a
 * value under a credential-shaped key is replaced wholesale. This
 * is the export-boundary scrub for structured logs, finding data
 * (nested included), raw stderr tails and raw stdout snippets, so
 * no secret a tool printed can reach run logs or JSON output
 * through any of those paths (finding 9).
 *
 * @param value - JSON-shaped value from a tool or a finding being built.
 * @returns A redacted copy of the value (primitives pass through).
 */
export function sanitizeValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactSecretValues(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item));
  }
  if (typeof value === 'object' && value !== null) {
    const sanitized: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      sanitized[key] = SECRET_KEY_PATTERN.test(key) ? '[redacted]' : sanitizeValue(entryValue);
    }
    return sanitized;
  }
  return value;
}

/**
 * Trims one tool-provided detail for a finding message: whitespace
 * runs collapse to one space, credential values are redacted, and
 * the result is capped so a verbose tool cannot flood the message.
 *
 * @param text - Raw detail text, for example a tool exception message.
 * @returns The trimmed detail, or an empty string when nothing usable remains.
 */
export function sanitizeToolDetail(text: string): string {
  let sanitized = redactSecretValues(text.replace(/\s+/g, ' ').trim());
  if (sanitized.length > DETAIL_LIMIT) {
    sanitized = `${sanitized.slice(0, DETAIL_LIMIT).trimEnd()}...`;
  }
  return sanitized;
}

/**
 * Summarizes a tool's stderr tail into one finding detail: the last
 * {@link SUMMARY_LINE_COUNT} non-empty lines, each sanitized and
 * capped, joined for one message sentence. This is the tool's own
 * last words, which say why it failed when its findings do not.
 *
 * @param stderrTail - Bounded stderr lines captured from the tool.
 * @returns The one-line detail, or an empty string for an empty tail.
 */
export function summarizeStderrTail(stderrTail: readonly string[]): string {
  const lines: string[] = [];
  for (const line of stderrTail) {
    const trimmed = line.trim();
    if (trimmed !== '') {
      lines.push(trimmed);
    }
  }
  return lines
    .slice(-SUMMARY_LINE_COUNT)
    .map((line) => {
      const sanitized = sanitizeToolDetail(line);
      return sanitized.length > SUMMARY_LINE_LIMIT
        ? `${sanitized.slice(0, SUMMARY_LINE_LIMIT).trimEnd()}...`
        : sanitized;
    })
    .filter((line) => line !== '')
    .join(' | ');
}

/**
 * Builds the frozen command that runs one Python tool operation
 * (architecture section 6):
 * `uv run --frozen --project py/tools/<tool> python -m <package>.cutroom_node <operation>`.
 * The Python package name is the tool directory name with hyphens
 * replaced by underscores, so `voice-clean` runs as `voice_clean`.
 *
 * @param tool - Tool directory name under `py/tools`.
 * @param operation - Operation the tool should perform.
 * @returns The `uv` command for this tool and operation.
 */
export function bridgeToolCommand(tool: string, operation: string): BridgeCommand {
  const packageName = tool.replaceAll('-', '_');
  return {
    executable: 'uv',
    args: [
      'run',
      '--frozen',
      '--project',
      `py/tools/${tool}`,
      'python',
      '-m',
      `${packageName}.cutroom_node`,
      operation,
    ],
  };
}

/**
 * Builds the registered process-failure error for one bridge run.
 * When the tool left stderr behind, its summarized last lines join
 * the message (and `data.detail`), because the human renderer shows
 * the message and hint only: a generic "the process failed" message
 * with the reason hidden in machine data cannot be acted on.
 *
 * @param message - One sentence naming what went wrong.
 * @param data - Machine-readable details attached to the finding.
 * @param stderrTail - The tool's captured stderr lines, when any.
 * @returns A `CR-E2001` CutroomError carrying the finding.
 */
function processFailure(
  message: string,
  data: Record<string, unknown>,
  stderrTail?: readonly string[],
): CutroomError {
  const detail = stderrTail === undefined ? '' : summarizeStderrTail(stderrTail);
  const fullMessage = detail === '' || message.includes(detail) ? message : `${message} ${detail}`;
  const fullData = detail === '' ? data : { ...data, detail };
  // Every export boundary scrubs secrets: the message and the whole
  // nested data record (raw stderr tails and stdout snippets included).
  const safeData = sanitizeValue(fullData) as Record<string, unknown>;
  return new CutroomError(
    finding('CR-E2001', { message: redactSecretValues(fullMessage), data: safeData }),
  );
}

/**
 * Reads a caught unknown value as its message.
 *
 * @param error - Value caught from JSON parsing or serialization.
 * @returns The error message, or a generic line for non-Error values.
 */
function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error.';
}

/**
 * Forwards one stderr line to the run log when it is a JSON log line.
 * Plain diagnostic text stays in the stderr tail for finding data; it
 * is never forwarded as if it were a structured log record.
 *
 * @param line - One complete stderr line from the tool.
 * @param onLog - Optional log sink from the run options.
 */
function forwardLogLine(line: string, onLog: RunBridgeOptions['onLog']): void {
  if (onLog === undefined) {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    return;
  }
  const validated = BridgeLogLineSchema.safeParse(parsed);
  if (!validated.success) {
    return;
  }
  // Structured logs are an export boundary too: scrub the message
  // and every nested field before the line reaches the run log.
  onLog(sanitizeValue(validated.data) as BridgeLogLine);
}

/**
 * Rebuilds a parsed JSON value without `undefined` object values.
 *
 * The zod boundary schema already validated the shape. Its inferred
 * output types mark optional keys as `| undefined`, which the frozen
 * interfaces (under `exactOptionalPropertyTypes`) reject, even though
 * parsed objects never carry undefined-valued keys at runtime. This
 * normalises the validated value onto the frozen interface shape.
 *
 * @param value - Validated parsed JSON value.
 * @returns The same value with undefined-valued keys removed.
 */
function stripUndefinedValues(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedValues(item));
  }
  if (typeof value === 'object' && value !== null) {
    const stripped: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (entryValue !== undefined) {
        stripped[key] = stripUndefinedValues(entryValue);
      }
    }
    return stripped;
  }
  return value;
}

/**
 * Checks the exit code against the response the tool reported, per
 * architecture section 6: exit 0 pairs with `ok: true`, and exit 1
 * pairs with `ok: false` plus at least one error finding.
 *
 * @param responseOk - The `ok` flag of the validated response.
 * @param hasErrorFinding - Whether any finding has error severity.
 * @param exitCode - The process exit code.
 * @returns True when the pairing matches the frozen protocol.
 */
function hasConsistentExit(
  responseOk: boolean,
  hasErrorFinding: boolean,
  exitCode: number,
): boolean {
  if (exitCode === 0) {
    return responseOk;
  }
  return !responseOk && hasErrorFinding;
}

/**
 * Runs one Python bridge operation and returns its response.
 *
 * The request is the single JSON object of architecture section 6 on
 * stdin; the response is the single JSON object on stdout, parsed with
 * the zod boundary schema before its findings or output paths are
 * trusted. A well-formed response is returned as-is, including an
 * `ok: false` tool failure with its findings intact for the caller to
 * route. Protocol-level failures throw a `CutroomError`: timeouts as
 * `CR-E2002` (constructed directly until Lane A registers the code),
 * and crashes, spawn failures, aborts, unparseable or invalid stdout
 * and exit-code mismatches as `CR-E2001` with the stderr tail in
 * `data`. JSON stderr lines are forwarded to `onLog` in order.
 *
 * @param options - Tool, operation, request fields and run limits.
 * @returns The validated bridge response from the tool.
 * @throws {CutroomError} `CR-E2002` on timeout; `CR-E2001` on crash,
 *   spawn failure, abort, invalid stdout or an exit mismatch.
 */
export async function runBridgeNode(options: RunBridgeOptions): Promise<BridgeResponse> {
  const command = options.command ?? bridgeToolCommand(options.tool, options.operation);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const request: BridgeRequest = {
    protocol: BRIDGE_PROTOCOL_VERSION,
    operation: options.operation,
    params: options.params,
    inputs: options.inputs,
    out_dir: options.outDir,
    tmp_dir: options.tmpDir,
  };
  let input: string;
  try {
    input = JSON.stringify(request);
  } catch (error) {
    throw processFailure(
      `Bridge request for tool "${options.tool}" operation "${options.operation}" could not be serialized to JSON.`,
      {
        reason: 'unserializable-request',
        tool: options.tool,
        operation: options.operation,
        detail: errorDetail(error),
      },
    );
  }

  const outcome = await spawnCaptured(command, {
    input,
    cwd: options.cwd,
    env: { ...process.env, ...(options.env ?? {}) },
    timeoutMs,
    killGraceMs: options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
    memoryMb: options.memoryMb,
    memoryCap: options.memoryCap,
    signal: options.signal,
    stdoutMaxBytes: options.stdoutMaxBytes,
    stderrLineMaxBytes: options.stderrLineMaxBytes,
    stderrTailMaxBytes: options.stderrTailMaxBytes,
    onStderrLine: (line) => {
      forwardLogLine(line, options.onLog);
    },
  });

  if (outcome.limitExceeded !== null) {
    throw processFailure(
      `Python tool "${options.tool}" operation "${options.operation}" exceeded its ${outcome.limitExceeded} output limit.`,
      {
        reason: 'output-too-large',
        limitExceeded: outcome.limitExceeded,
        tool: options.tool,
        operation: options.operation,
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        stderrTail: outcome.stderrTail,
      },
      outcome.stderrTail,
    );
  }
  if (outcome.timedOut) {
    const detail = summarizeStderrTail(outcome.stderrTail);
    const baseMessage = `Python tool "${options.tool}" operation "${options.operation}" timed out after ${String(timeoutMs)} ms.`;
    throw new CutroomError({
      code: 'CR-E2002',
      severity: 'error',
      message: detail === '' ? baseMessage : `${baseMessage} ${detail}`,
      hint: 'Increase the timeout for this node, or fix the tool so it finishes sooner.',
      data: sanitizeValue({
        tool: options.tool,
        operation: options.operation,
        timeoutMs,
        stderrTail: outcome.stderrTail,
        memoryCapKind: outcome.capKind,
        ...(detail === '' ? {} : { detail }),
      }) as Record<string, unknown>,
    });
  }
  if (outcome.aborted) {
    throw processFailure(
      `Python tool "${options.tool}" operation "${options.operation}" was aborted.`,
      {
        reason: 'aborted',
        aborted: true,
        tool: options.tool,
        operation: options.operation,
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        stderrTail: outcome.stderrTail,
      },
      outcome.stderrTail,
    );
  }
  if (outcome.spawnError !== null) {
    throw processFailure(
      `Python tool "${options.tool}" operation "${options.operation}" could not be started.`,
      {
        reason: 'spawn-failed',
        tool: options.tool,
        operation: options.operation,
        error: outcome.spawnError,
        exitCode: outcome.exitCode,
        stderrTail: outcome.stderrTail,
      },
      outcome.stderrTail,
    );
  }
  if (outcome.exitCode !== 0 && outcome.exitCode !== 1) {
    throw processFailure(
      `Python tool "${options.tool}" operation "${options.operation}" crashed with exit code ${String(outcome.exitCode)}.`,
      {
        reason: 'crash',
        tool: options.tool,
        operation: options.operation,
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        memoryCapKind: outcome.capKind,
        stderrTail: outcome.stderrTail,
      },
      outcome.stderrTail,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(outcome.stdout) as unknown;
  } catch (error) {
    throw processFailure(
      `Python tool "${options.tool}" operation "${options.operation}" did not print one JSON response.`,
      {
        reason: 'invalid-json',
        tool: options.tool,
        operation: options.operation,
        exitCode: outcome.exitCode,
        detail: errorDetail(error),
        stdout: outcome.stdout.slice(0, STDOUT_SNIPPET_LIMIT),
        stderrTail: outcome.stderrTail,
      },
      outcome.stderrTail,
    );
  }
  const validated = BridgeResponseSchema.safeParse(parsed);
  if (!validated.success) {
    throw processFailure(
      `Python tool "${options.tool}" operation "${options.operation}" printed a response outside the bridge protocol.`,
      {
        reason: 'invalid-response',
        tool: options.tool,
        operation: options.operation,
        exitCode: outcome.exitCode,
        issues: validated.error.issues.map((issue) => ({
          path: issue.path.map((part) => String(part)).join('.'),
          message: issue.message,
        })),
        stderrTail: outcome.stderrTail,
      },
      outcome.stderrTail,
    );
  }
  const response = validated.data;
  const hasErrorFinding = response.findings.some((item) => item.severity === 'error');
  if (!hasConsistentExit(response.ok, hasErrorFinding, outcome.exitCode)) {
    throw processFailure(
      `Python tool "${options.tool}" operation "${options.operation}" paired exit code ${String(outcome.exitCode)} with an inconsistent response.`,
      {
        reason: 'exit-mismatch',
        tool: options.tool,
        operation: options.operation,
        exitCode: outcome.exitCode,
        ok: response.ok,
        stderrTail: outcome.stderrTail,
      },
      outcome.stderrTail,
    );
  }
  // Findings cross an export boundary here: scrub secret-shaped
  // values from messages, hints and nested finding data before the
  // response reaches nodes, logs or JSON output (finding 9). Output
  // paths stay untouched: they are functional, not diagnostics.
  const sanitizedFindings = response.findings.map((item) => sanitizeValue(item) as Finding);
  const safeResponse: BridgeResponse = { ...response, findings: sanitizedFindings };
  // Attach the captured stderr tail to a failed response (never on
  // the wire) so the calling node can put the tool's last words in
  // its error when the findings alone do not say why it failed. The
  // attached lines are scrubbed like every other diagnostic field.
  const stripped = stripUndefinedValues(safeResponse) as BridgeResponse;
  return !response.ok && outcome.stderrTail.length > 0
    ? { ...stripped, stderrTail: outcome.stderrTail.map((line) => redactSecretValues(line)) }
    : stripped;
}
