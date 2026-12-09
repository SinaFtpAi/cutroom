import type { Finding } from '@cutroom/core';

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
