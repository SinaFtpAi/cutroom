import { FindingSchema, type Finding } from '@cutwright/core';
import { z } from 'zod';

/**
 * Version of the Python bridge protocol (architecture section 6).
 *
 * Sent as `protocol` in both directions; bumped only when the request or
 * response shape changes, which is a contract change for every Python tool.
 */
export const BRIDGE_PROTOCOL_VERSION = 1 as const;

/**
 * The one JSON object a Python node receives on stdin (section 6): the
 * operation to run, its params, input file paths by port name, and the
 * output and scratch folders the tool must write into. Tools write outputs
 * to `tmp_dir` and move them at the end, so a killed tool leaves nothing
 * half-visible in `out_dir`.
 */
export interface BridgeRequest {
  protocol: 1;
  operation: string;
  params: Record<string, unknown>;
  inputs: Record<string, string>;
  out_dir: string;
  tmp_dir: string;
}

/**
 * The one JSON object a Python node prints on stdout (section 6): success,
 * output paths by port name, typed findings, and the tool's own version.
 * Nothing else may reach stdout; logs go to stderr as JSON lines.
 */
export interface BridgeResponse {
  protocol: 1;
  ok: boolean;
  outputs: Record<string, string>;
  findings: Finding[];
  tool_version: string;
  /**
   * The tool's stderr tail, attached by the TS runner after the wire
   * response is validated (never part of the stdout envelope, so the
   * frozen protocol shape is unchanged). Present only on failure, so
   * a node can surface the tool's own last words in its error when
   * the findings alone do not say why the tool failed.
   */
  stderrTail?: readonly string[] | undefined;
}

/**
 * One stderr log line from a Python tool (section 6): always `level` and
 * `msg`, plus any tool-specific fields the runner forwards to its log.
 */
export interface BridgeLogLine {
  level: string;
  msg: string;
  [key: string]: unknown;
}

/**
 * Boundary schema for {@link BridgeRequest}: the one JSON object crossing
 * into a Python tool on stdin is parsed with this before the tool trusts
 * it, and the runner builds requests that satisfy it.
 */
export const BridgeRequestSchema = z.strictObject({
  protocol: z.literal(BRIDGE_PROTOCOL_VERSION),
  operation: z.string().min(1),
  params: z.record(z.string(), z.unknown()),
  inputs: z.record(z.string(), z.string()),
  out_dir: z.string().min(1),
  tmp_dir: z.string().min(1),
});

/**
 * Boundary schema for {@link BridgeResponse}: the one JSON object a
 * Python tool prints on stdout is parsed with this before its findings
 * or output paths are trusted inside a node.
 */
export const BridgeResponseSchema = z.strictObject({
  protocol: z.literal(BRIDGE_PROTOCOL_VERSION),
  ok: z.boolean(),
  outputs: z.record(z.string(), z.string()),
  findings: z.array(FindingSchema),
  tool_version: z.string().min(1),
});

/**
 * Boundary schema for {@link BridgeLogLine}: stderr lines from a tool
 * that parse as JSON with string `level` and `msg` are forwarded to the
 * run log; extra tool-specific fields pass through untouched.
 */
export const BridgeLogLineSchema = z.looseObject({
  level: z.string().min(1),
  msg: z.string(),
});
