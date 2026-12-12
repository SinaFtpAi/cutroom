import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sanitizeToolDetail, summarizeStderrTail, type BridgeLogLine } from '@cutroom/bridge';
import { CutroomError, finding } from '@cutroom/core';
import type { Asset, Finding, Logger, PortType } from '@cutroom/core';

/**
 * Shared bridge-node helpers for Python-backed nodes (`transcribe`, `align`,
 * `voice-clean`), keeping log forwarding, `CR-E2001` error wrapping, tool
 * failure handling, and JSON asset stamping in one place.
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
 * Builds a `CR-E2001` CutroomError for a bridge wiring or output failure.
 *
 * @param message - One sentence naming what failed.
 * @param hint - One sentence telling the user how to fix it.
 * @param data - Machine-readable details attached to the finding.
 * @param cause - Underlying error, when this failure wraps another one.
 * @returns A `CR-E2001` CutroomError carrying the finding.
 */
export function processFailure(
  message: string,
  hint: string,
  data: Record<string, unknown>,
  cause?: unknown,
): CutroomError {
  const built = finding('CR-E2001', { message, hint, data });
  return cause === undefined ? new CutroomError(built) : new CutroomError(built, { cause });
}

/**
 * Forwards one bridge stderr log line to a Cutroom logger.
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
  const metaRecord: Record<string, unknown> | undefined =
    Object.keys(meta).length === 0 ? undefined : meta;
  switch (level) {
    case 'debug':
      log.debug(msg, metaRecord);
      break;
    case 'warn':
    case 'warning':
      log.warn(msg, metaRecord);
      break;
    case 'error':
      log.error(msg, metaRecord);
      break;
    default:
      log.info(msg, metaRecord);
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
 * @throws {CutroomError} The first error finding, or `CR-E2001`.
 */
export function throwToolFailure(
  findings: Finding[],
  toolName: string,
  stderrTail?: readonly string[],
): never {
  const errorFinding = findings.find((item) => item.severity === 'error') ?? findings[0];
  const tailDetail = stderrTail === undefined ? '' : summarizeStderrTail(stderrTail);
  if (errorFinding !== undefined) {
    const detail = detailFromFindingData(errorFinding.data) || tailDetail;
    if (detail === '') {
      throw new CutroomError(errorFinding);
    }
    throw new CutroomError({
      ...errorFinding,
      message: errorFinding.message.includes(detail)
        ? errorFinding.message
        : `${errorFinding.message} ${detail}`,
      data: {
        ...(errorFinding.data ?? {}),
        detail,
        ...(stderrTail !== undefined && stderrTail.length > 0
          ? { stderrTail: [...stderrTail] }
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
      ...(stderrTail !== undefined && stderrTail.length > 0 ? { stderrTail: [...stderrTail] } : {}),
    },
  );
}

/**
 * Reads, hashes, and stamps a JSON output file produced by a bridge tool.
 *
 * @param options - Output file location and provenance metadata.
 * @returns The stamped Cutroom asset.
 * @throws {CutroomError} `CR-E2001` if the output file cannot be read.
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
