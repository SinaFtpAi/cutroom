import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  sanitizeToolDetail,
  summarizeStderrTail,
  type BridgeLogLine,
  type BridgeResponse,
  type RunBridgeOptions,
} from '@cutroom/bridge';
import { CutroomError, finding } from '@cutroom/core';
import type { Asset, Finding, FindingSink, Logger, PortType } from '@cutroom/core';

import { hashFileSha256 } from './media-helpers.js';

/**
 * Shared bridge-node helpers for Python-backed nodes (`transcribe`, `align`,
 * `voice-clean`), keeping log forwarding, `CR-E2001` error wrapping, tool
 * failure handling, and JSON asset stamping in one place.
 */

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
 * operation: shared by the single-output helper here, the audio
 * nodes (`voice-clean`, `voice-enhance`) and the `grade` video
 * node, which all fail node wiring the same way, so the
 * `CR-E2001` code, hint and shape live here once. The message
 * names the missing wiring or output so the user can fix the plan.
 *
 * @param message - One sentence naming what went wrong.
 * @returns A CutroomError carrying the finding.
 */
export function bridgeOperationFailure(message: string): CutroomError {
  return new CutroomError(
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
 * Options for {@link runSingleOutputBridgeOperation}, the shared
 * execution path of every single-output bridge node (the audio nodes
 * and the `grade` video node): one primary input port in, one named
 * output file out, findings and log lines forwarded, the produced
 * file hashed and stamped once here instead of re-implemented per
 * node.
 */
export interface SingleOutputBridgeRunOptions {
  /** Bridge tool directory name under `py/tools`, such as `grade`. */
  tool: string;
  /** Operation the tool should perform, such as `grade`. */
  operation: string;
  /** Output name the response must carry, such as `graded`. */
  outputName: string;
  /** Input port name carrying the primary input asset, such as `video`. */
  inputName: string;
  /** Port type stamped on the produced asset, such as `video`. */
  outputType: PortType;
  /** Validated node params, sent as the request `params`. */
  params: Record<string, unknown>;
  /** The primary input asset the operation reads. */
  input: Asset;
  /**
   * Extra wired inputs forwarded under their port names, such as the
   * grade node's optional matte. Their keys join the produced
   * asset's provenance inputs, so a cache key or an explanation can
   * tell a run that used the extra input from one that did not.
   */
  additionalInputs?: Readonly<Record<string, Asset>>;
  /** Folder the tool moves its finished output into. */
  outDir: string;
  /** Scratch folder the tool writes its output to while running. */
  tmpDir: string;
  /** Cancellation signal forwarded to the bridge runner. */
  signal: AbortSignal;
  /** Node logger bridge log lines are forwarded to. */
  log: Logger;
  /** Sink receiving every finding the tool reports. */
  findings: FindingSink;
  /** Runner to invoke; defaults are owned by the node factories. */
  runner: BridgeRunner;
  /** Node memory cap forwarded to the runner, in megabytes. */
  memoryMb: number;
  /** Bridge timeout forwarded to the runner, in milliseconds. */
  timeoutMs: number;
  /** Node kind name stamped on the produced asset. */
  kind: string;
  /** Node kind version stamped on the produced asset. */
  kindVersion: string;
}

/**
 * Runs one single-output bridge operation and hashes its file.
 *
 * Shared by the audio nodes (through their own spelling in
 * `voice-clean.ts`) and by the `grade` video node: each calls one
 * Python operation on one primary input asset at one named port
 * (plus any wired optional inputs), forwards its findings and log
 * lines, and returns one hashed asset of the caller's port type
 * under the named output, so the behaviour lives in one place. A
 * tool failure (`ok: false`) forwards every finding to the sink and
 * then throws the first error finding, so the run stops with the
 * tool's own words.
 *
 * @param options - Tool, operation, ports, params, folders and sinks.
 * @returns The single produced asset, keyed by its SHA-256.
 * @throws {CutroomError} The first error finding on tool failure, or
 *   `CR-E2001` when a successful response names no output file.
 */
export async function runSingleOutputBridgeOperation(
  options: SingleOutputBridgeRunOptions,
): Promise<Asset> {
  const bridgeInputs: Record<string, string> = {
    [options.inputName]: options.input.path,
  };
  const provenanceInputKeys = [options.input.key];
  for (const [portName, asset] of Object.entries(options.additionalInputs ?? {})) {
    bridgeInputs[portName] = asset.path;
    provenanceInputKeys.push(asset.key);
  }
  const response = await options.runner({
    tool: options.tool,
    operation: options.operation,
    params: options.params,
    inputs: bridgeInputs,
    outDir: options.outDir,
    tmpDir: options.tmpDir,
    signal: options.signal,
    memoryMb: options.memoryMb,
    timeoutMs: options.timeoutMs,
    onLog: (line) => {
      forwardBridgeLog(line, options.log);
    },
  });
  for (const toolFinding of response.findings) {
    options.findings.add(toolFinding);
  }
  if (!response.ok) {
    // Shared with the other bridge nodes: the thrown error carries
    // the tool's own detail, or its last stderr lines, in message.
    throwToolFailure(response.findings, options.tool, response.stderrTail);
  }
  const outputPath: string | undefined = response.outputs[options.outputName];
  if (outputPath === undefined) {
    throw bridgeOperationFailure(
      `Python tool "${options.tool}" operation "${options.operation}" returned no "${options.outputName}" output.`,
    );
  }
  // Stream the hash instead of reading the whole file: a cleaned
  // reel take is about 193 MB and a graded 4K asset can be
  // gigabytes (constitution C9, tests must not hold either in
  // memory).
  const { sha256, bytes: byteCount } = await hashFileSha256(outputPath);
  return {
    key: sha256,
    type: options.outputType,
    path: outputPath,
    sha256,
    bytes: byteCount,
    producedBy: {
      node: options.kind,
      kind: options.kind,
      kindVersion: options.kindVersion,
      inputs: provenanceInputKeys,
    },
  };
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
