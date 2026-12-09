import type { ZodType } from 'zod';

import type { FindingSink } from './findings.js';
import { CutroomError, notImplemented } from './findings.js';
import type { Locks } from './locks.js';
import type { Rate } from './time.js';

/**
 * A typed node port (architecture section 4): what flows between nodes in
 * the plan graph, checked when the graph is built (P1.09).
 */
export type PortType =
  | 'video'
  | 'audio'
  | 'frames'
  | 'matte'
  | 'words'
  | 'timeline'
  | 'cues'
  | 'captions'
  | 'composition'
  | 'image'
  | 'json'
  | 'report';

/**
 * One produced file in the content store, with the node that produced it so
 * provenance and cache invalidation can be explained per output.
 */
export interface Asset {
  key: string;
  type: PortType;
  path: string;
  sha256: string;
  bytes: number;
  producedBy: { node: string; kind: string; kindVersion: string; inputs: string[] };
}

/**
 * One node instance in a plan: its id, its kind, its typed params, and its
 * inputs as asset keys per port name.
 */
export interface NodeSpec<P> {
  id: string;
  kind: string;
  params: P;
  inputs: Record<string, string>;
}

/**
 * Minimal logger a node writes progress and diagnostics to.
 *
 * The executor adapts the file logger (pino, architecture section 1) to
 * these four calls, keeping node code free of a logging-library type and
 * of `console` (quality section 1 allows console only in the CLI renderer).
 */
export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/**
 * Everything a node execution needs: typed params, input assets, working
 * and output folders, the timeline rate, logging, cancellation, findings
 * and the machine locks it may declare.
 */
export interface NodeContext<P> {
  params: P;
  inputs: Record<string, Asset>;
  tmpDir: string;
  outDir: string;
  rate: Rate;
  log: Logger;
  signal: AbortSignal;
  findings: FindingSink;
  locks: Locks;
}

/**
 * A registered node kind: the contract every built-in node implements.
 *
 * `params` is the kind's zod schema, used at the boundary before execution
 * and for JSON Schema generation; `execute` writes outputs to `tmpDir` and
 * the executor renames them into the store on success, so a failed node
 * never leaves a half-written asset (constitution C4).
 */
export interface NodeKind<P, O extends Record<string, PortType>> {
  kind: string;
  /** Bump when the output can change; part of every cache key. */
  version: string;
  params: ZodType<P>;
  inputs: Record<string, PortType>;
  outputs: O;
  resources: {
    heavy?: boolean;
    gpu?: 'required' | 'optional';
    memoryMb: number;
    decoders4k?: number;
  };
  /** False means the output hash is recorded and never reused across runs. */
  deterministic: boolean;
  /** True means the run stops here until the gate's file exists. */
  humanGate?: boolean;
  execute(ctx: NodeContext<P>): Promise<Record<keyof O, Asset>>;
}

/**
 * A compiled run plan: node specs, dependency edges between node ids, and
 * the target nodes whose assets the run must produce.
 */
export interface Plan {
  nodes: NodeSpec<unknown>[];
  edges: [from: string, to: string][];
  targets: string[];
}

/**
 * Everything a cache key is hashed from (architecture section 4): the kind
 * and its version, the canonical params, the input hashes, and the versions
 * of the external tools that can change the output.
 */
export interface CacheKeyInput {
  kind: string;
  kindVersion: string;
  params: unknown;
  inputs: string[];
  tools: Record<string, string>;
}

/**
 * Computes the cache key of one node execution.
 *
 * Implemented in P1.08 together with canonical JSON (sorted keys, no
 * whitespace, shortest round-trip numbers, `undefined` dropped); until
 * then it refuses with the registered not-implemented finding.
 *
 * @param input - Kind, version, canonical params, input hashes and tools.
 * @returns The hex SHA-256 cache key for `input`.
 * @throws {CutroomError} CR-E0001 until P1.08 lands.
 */
export function cacheKey(input: CacheKeyInput): string {
  throw new CutroomError(notImplemented(`cacheKey(${input.kind})`));
}
