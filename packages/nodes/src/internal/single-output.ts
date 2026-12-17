import type { Asset, FindingSink, Logger, PortType } from '@cutwright/core';

import type { BridgeRunner } from './bridge-helpers.js';
import { bridgeOperationFailure, forwardBridgeLog, throwToolFailure } from './bridge-helpers.js';
import { hashFileSha256 } from './media-helpers.js';

/**
 * The single-output bridge runner for Python-backed nodes (task
 * P4.05, review finding 7): split out of `bridge-helpers.ts` so
 * that file stays under the ~300-line guideline in
 * `plan/quality.md` section 1. This module owns running one
 * operation on one primary input (plus any wired optional inputs),
 * forwarding its findings and log lines, and hashing and stamping
 * the one produced file.
 */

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
 * @throws {CutwrightError} The first error finding on tool failure, or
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
