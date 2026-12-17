import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  redactSecretValues,
  sanitizeToolDetail,
  sanitizeValue,
  summarizeStderrTail,
  type BridgeLogLine,
  type BridgeResponse,
  type RunBridgeOptions,
} from '@cutwright/bridge';
import { CutwrightError, finding } from '@cutwright/core';
import type { Asset, Finding, Logger, PortType } from '@cutwright/core';

/**
 * Shared bridge-node helpers for Python-backed nodes (`transcribe`, `align`,
 * `voice-clean`), keeping log forwarding, `CR-E2001` error wrapping, tool
 * failure handling, and JSON asset stamping in one place. The
 * single-output runner lives in `internal/single-output.ts` (split
 * out in review P4.05 finding 7, to stay under the ~300-line
 * guideline in `plan/quality.md` section 1).
 */

/**
 * Creates and returns the private output folder one bridge call
 * writes into: under the node's own `tmpDir`, never the shared work
 * folder (`ctx.outDir`), because the executor publishes only outputs
 * returned from inside `tmpDir` and rejects anything else.
 *
 * @param tmpDir - The node execution's private temporary folder.
 * @returns The created bridge output folder path.
 */
export async function privateBridgeOutDir(tmpDir: string): Promise<string> {
  const bridgeOutDir = join(tmpDir, 'bridge-out');
  await mkdir(bridgeOutDir, { recursive: true });
  return bridgeOutDir;
}

/**
 * Builds a `CR-E2001` CutwrightError for a bridge wiring or output failure.
 *
 * @param message - One sentence naming what failed.
 * @param hint - One sentence telling the user how to fix it.
 * @param data - Machine-readable details attached to the finding.
 * @param cause - Underlying error, when this failure wraps another one.
 * @returns A `CR-E2001` CutwrightError carrying the finding.
 */
export function processFailure(
  message: string,
  hint: string,
  data: Record<string, unknown>,
  cause?: unknown,
): CutwrightError {
  // Data crossing into a finding is an export boundary: scrub
  // secret-shaped values from the detail fields (finding 9).
  const safeData = sanitizeValue(data) as Record<string, unknown>;
  const built = finding('CR-E2001', {
    message: redactSecretValues(message),
    hint: redactSecretValues(hint),
    data: safeData,
  });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Runs one bridge operation and resolves with its validated response.
 *
 * This is the seam the node factories accept so unit tests can fake
 * the Python tool while the default node runs the real bridge;
 * {@link runBridgeNode} satisfies it unchanged. The name is neutral
 * because audio and video nodes share the seam.
 */
export type BridgeRunner = (options: RunBridgeOptions) => Promise<BridgeResponse>;

/**
 * Builds the bridge process-failure error for one single-output
 * operation: shared by the single-output helper in
 * `internal/single-output.ts`, the audio nodes (`voice-clean`,
 * `voice-enhance`) and the `grade` video
 * node, which all fail node wiring the same way, so the
 * `CR-E2001` code, hint and shape live here once. The message
 * names the missing wiring or output so the user can fix the plan.
 *
 * @param message - One sentence naming what went wrong.
 * @returns A CutwrightError carrying the finding.
 */
export function bridgeOperationFailure(message: string): CutwrightError {
  return new CutwrightError(
    finding('CR-E2001', {
      message,
      hint: 'Fix the node wiring or the tool inputs, then run the node again.',
    }),
  );
}

/**
 * The former name of {@link bridgeOperationFailure}, kept as a
 * deprecated alias for the public export: the helper backs the
 * `grade` video node as well as the audio nodes, so the old
 * audio-only name misstated its scope. New code calls
 * {@link bridgeOperationFailure} directly.
 *
 * @deprecated Use {@link bridgeOperationFailure} instead.
 */
export const audioOperationFailure: typeof bridgeOperationFailure = bridgeOperationFailure;

/**
 * Forwards one bridge stderr log line to a Cutwright logger.
 *
 * Bridge levels `debug`, `warn`/`warning`, and `error` map onto the matching
 * logger methods, and every other level maps to `info`. Extra fields travel
 * as the meta record; a bare line forwards `undefined` meta.
 *
 * @param line - One log line from the Python tool.
 * @param log - Logger sink receiving the forwarded line.
 */
export function forwardBridgeLog(line: BridgeLogLine, log: Logger): void {
  const { level, msg, ...meta } = line;
  // Defense in depth at the node boundary: the runner already scrubs
  // structured logs, but a forwarded line must never carry a secret
  // into the run log even from another bridge source (finding 9).
  const safeMessage = redactSecretValues(msg);
  const metaRecord: Record<string, unknown> | undefined =
    Object.keys(meta).length === 0 ? undefined : (sanitizeValue(meta) as Record<string, unknown>);
  switch (level) {
    case 'debug':
      log.debug(safeMessage, metaRecord);
      break;
    case 'warn':
    case 'warning':
      log.warn(safeMessage, metaRecord);
      break;
    case 'error':
      log.error(safeMessage, metaRecord);
      break;
    default:
      log.info(safeMessage, metaRecord);
      break;
  }
}

/**
 * Reads a caught unknown value as its error message.
 *
 * @param error - Caught error value.
 * @returns The error message, or a generic line for non-Error values.
 */
export function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error.';
}

/**
 * Reads the tool's own failure detail out of one finding's data.
 *
 * The Python dispatcher puts the handler exception in `data.error`;
 * other tools may use `data.detail`. Both are sanitized (trimmed,
 * secret-shaped values redacted, capped) before they can reach a
 * user-facing message.
 *
 * @param data - The finding's machine-readable data, when present.
 * @returns The sanitized detail, or an empty string when none is usable.
 */
function detailFromFindingData(data: Record<string, unknown> | undefined): string {
  if (data === undefined) {
    return '';
  }
  for (const key of ['error', 'detail'] as const) {
    const value: unknown = data[key];
    if (typeof value === 'string') {
      const detail = sanitizeToolDetail(value);
      if (detail !== '') {
        return detail;
      }
    }
  }
  return '';
}

/**
 * Throws the tool's first error finding for a failed bridge response, or a
 * synthesized `CR-E2001` process failure when the tool reported none.
 *
 * The thrown finding always carries why the tool failed in its
 * message (and in `data.detail`): the tool's own error detail when
 * it reported one, otherwise its last stderr lines. A bare "failed
 * in the tool" message with the reason hidden in machine data gives
 * the user nothing to act on.
 *
 * @param findings - Every finding of the failed bridge response.
 * @param toolName - Human-readable tool name for the fallback message.
 * @param stderrTail - The tool's captured stderr lines, when the runner kept any.
 * @returns Never; this function always throws.
 * @throws {CutwrightError} The first error finding, or `CR-E2001`.
 */
export function throwToolFailure(
  findings: Finding[],
  toolName: string,
  stderrTail?: readonly string[],
): never {
  const foundFinding = findings.find((item) => item.severity === 'error') ?? findings[0];
  // The thrown finding is an export boundary: scrub its message,
  // hint and nested data even if the runner that produced it did not.
  const errorFinding =
    foundFinding === undefined ? undefined : (sanitizeValue(foundFinding) as Finding);
  const tailDetail = stderrTail === undefined ? '' : summarizeStderrTail(stderrTail);
  const safeStderrTail =
    stderrTail === undefined ? undefined : stderrTail.map((line) => redactSecretValues(line));
  if (errorFinding !== undefined) {
    const detail = detailFromFindingData(errorFinding.data) || tailDetail;
    if (detail === '') {
      throw new CutwrightError(errorFinding);
    }
    throw new CutwrightError({
      ...errorFinding,
      message: redactSecretValues(
        errorFinding.message.includes(detail)
          ? errorFinding.message
          : `${errorFinding.message} ${detail}`,
      ),
      data: {
        ...(errorFinding.data ?? {}),
        detail,
        ...(safeStderrTail !== undefined && safeStderrTail.length > 0
          ? { stderrTail: safeStderrTail }
          : {}),
      },
    });
  }
  throw processFailure(
    tailDetail === ''
      ? `The ${toolName} tool failed without reporting an error.`
      : `The ${toolName} tool failed without reporting an error. ${tailDetail}`,
    'Read the tool log for this run and fix the failing tool or its inputs.',
    {
      reason: 'tool-failed-without-finding',
      ...(tailDetail === '' ? {} : { detail: tailDetail }),
      ...(safeStderrTail !== undefined && safeStderrTail.length > 0
        ? { stderrTail: safeStderrTail }
        : {}),
    },
  );
}

/**
 * Reads, hashes, and stamps a JSON output file produced by a bridge tool.
 *
 * @param options - Output file location and provenance metadata.
 * @returns The stamped Cutwright asset.
 * @throws {CutwrightError} `CR-E2001` if the output file cannot be read.
 */
export async function stampJsonAsset(options: {
  outputPath: string;
  assetType: PortType;
  node: string;
  kind: string;
  kindVersion: string;
  inputs: string[];
  outputName: string;
  toolName: string;
}): Promise<Asset> {
  let content: Buffer;
  try {
    content = await readFile(options.outputPath);
  } catch (error) {
    throw processFailure(
      `The ${options.outputName} output of the ${options.toolName} tool could not be read.`,
      `Check that the ${options.toolName} tool finished writing its ${options.outputName} output.`,
      {
        reason: `unreadable-${options.outputName}`,
        path: options.outputPath,
        detail: errorDetail(error),
      },
      error,
    );
  }
  const sha256 = createHash('sha256').update(content).digest('hex');
  return {
    key: sha256,
    type: options.assetType,
    path: options.outputPath,
    sha256,
    bytes: content.byteLength,
    producedBy: {
      node: options.node,
      kind: options.kind,
      kindVersion: options.kindVersion,
      inputs: options.inputs,
    },
  };
}
