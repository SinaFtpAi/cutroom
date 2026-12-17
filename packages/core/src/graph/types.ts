import type { ZodType } from 'zod';

import type { FindingSink } from '../findings.js';
import type { Locks } from '../locks.js';
import type { Rate } from '../time.js';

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
  /**
   * Input ports a plan may wire or omit. A wired optional port is
   * type-checked and hashed into the cache key like a required one;
   * an omitted one is simply absent from the node's context inputs.
   * The grade node's matte port is the first user (task P4.05): the
   * skin region comes from the explicit `skinRegion` param when one
   * is set, else from the matte when a caller wires one, else from
   * the centre box.
   */
  optionalInputs?: Record<string, PortType>;
  outputs: O;
  resources: {
    heavy?: boolean;
    gpu?: 'required' | 'optional';
    memoryMb: number;
    decoders4k?: number;
  };
  /** False means the output hash is recorded and never reused across runs. */
  deterministic: boolean;
  /**
   * Files the params name directly, whose content hashes join every
   * cache key for this kind (see {@link CacheKeyInput.paramFiles}).
   * Pure and synchronous: it only reads the params shape; the
   * executor hashes the returned paths before its cache lookup. Omit
   * for kinds whose inputs are all wired assets. The grade node's
   * preset LUT is the first user: replacing the file at the same
   * path must miss the cache even though the path string is unchanged.
   */
  paramFilePaths?: ((params: unknown) => string[]) | undefined;
  /** True means the run stops here until the gate's file exists. */
  humanGate?: boolean;
  /**
   * Names the file whose appearance satisfies a human gate, read from
   * the parsed params (the picks gate's `choicesPath`, for example).
   * The executor hashes that file into the gate's cache key and only
   * stops the run while it is missing (R5b P1 major 6). Absent means
   * the gate can never be satisfied from outside the run.
   */
  humanGateFile?(params: P): string | undefined;
  execute(ctx: NodeContext<P>): Promise<Record<keyof O, Asset>>;
  /**
   * Extra content hashes, in order, appended to the input-port hashes
   * in this kind's cache key. A kind whose `execute` reads files that
   * are named in its params rather than wired in as input assets (the
   * ingest node's multipart `parts`, for example) must hash every such
   * file here, so replacing a file at the same path changes the cache
   * key instead of silently reusing the previous run's output
   * (R5b P2 finding 5). Absent means the port hashes are the whole
   * content input to the key.
   */
  cacheInputHashes?(params: P, inputs: Record<string, Asset>): Promise<readonly string[]>;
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
 * One wired input's contribution to a cache key: the port it is
 * wired to and the content hash of the asset it carries. The port
 * name travels with the hash because bare ordered hash lists
 * coincide when a different optional socket carries the same
 * content, which must never share a cache identity.
 */
export interface PortInputHash {
  /** Input port name the asset is wired to. */
  portName: string;
  /** Lowercase hex SHA-256 of the asset content. */
  sha256: string;
}

/**
 * Everything a cache key is hashed from (architecture section 4): the kind
 * and its version, the canonical params, the (port, hash) input pairs, and
 * the versions of the external tools that can change the output.
 */
export interface CacheKeyInput {
  kind: string;
  kindVersion: string;
  params: unknown;
  inputs: PortInputHash[];
  /**
   * Extra content hashes, in order, a kind supplies through its
   * `cacheInputHashes` hook (plus a human gate's file hash): files
   * its `execute` reads that are not wired as input assets. They key
   * apart from the port-named input hashes because they belong to
   * no port. Absent or empty keeps the plain key.
   */
  extraInputs?: readonly string[] | undefined;
  tools: Record<string, string>;
  /**
   * Execution frame rate a node reading `ctx.rate` can observe. When
   * present it joins the key in normalized (reduced) form, so a node
   * never reuses a result computed at a different rate (R5b P1 major
   * 2). Absent means the key predates rate-aware keys.
   */
  rate?: Rate;
  /**
   * Content hashes of files the params name directly (a cut-plan
   * `sourcePath`, a libass `fontsDir` font): replacing such a file at
   * the same path changes the key even though the path string in
   * params is identical (findings 1 and 9; the grade node's preset
   * LUT, task P4.05). Absent or empty keeps the plain key.
   */
  paramFiles?: { path: string; sha256: string }[] | undefined;
}

/**
 * Finding code for a connection between ports of different types, with
 * the expected and actual port types in the finding data.
 */
export const GRAPH_PORT_MISMATCH_CODE = 'CR-E4201' as const;

/**
 * Finding code for a dependency cycle in the plan graph; the finding
 * message and data name the cycle in order.
 */
export const GRAPH_CYCLE_CODE = 'CR-E4202' as const;

/**
 * Finding code for a structurally invalid plan: a duplicate node id or
 * asset key, a missing or extra input port, an input asset nobody
 * produces, or an edge naming an unknown node.
 */
export const GRAPH_PLAN_INVALID_CODE = 'CR-E4203' as const;

/**
 * Finding code for an invalid `--until`, `--from` or `--force` target:
 * an unknown node, a `--from` whose ancestors are not cached or done,
 * a `--force` outside the selected nodes, or a `--from` past `--until`.
 */
export const GRAPH_TARGET_INVALID_CODE = 'CR-E4204' as const;

/**
 * Finding code for a node kind that is not registered, including kinds
 * the compiler marks planned until their own task implements them.
 */
export const GRAPH_KIND_NOT_IMPLEMENTED_CODE = 'CR-E4401' as const;

/**
 * A node kind with its generics erased, as stored in a registry and read
 * back by the graph builder, which only needs ports and versions.
 */
export type AnyNodeKind = NodeKind<unknown, Record<string, PortType>>;

/**
 * Read-only lookup of node kinds by name: the part of
 * `NodeKindRegistry` (in `registry.ts`) the graph builder depends on,
 * so tests and the compiler can supply any faithful lookup.
 */
export interface NodeKindLookup {
  /**
   * Returns the kind registered under a name, when there is one.
   *
   * @param kindName - Kind name from a node spec.
   * @returns The erased kind, or undefined when unregistered.
   */
  get(kindName: string): AnyNodeKind | undefined;
  /**
   * Lists every registered kind, for did-you-mean suggestions.
   *
   * @returns The registered kinds.
   */
  list(): readonly AnyNodeKind[];
}

/**
 * An asset that exists before the plan runs, such as a source media
 * file: its key and port type wire it into node inputs, and its hash
 * feeds cache keys and explanations.
 */
export interface ExternalAsset {
  /** Asset key a node spec references in its inputs. */
  key: string;
  /** Port type the asset carries. */
  type: PortType;
  /** Lowercase hex SHA-256 of the asset content. */
  sha256: string;
}

/**
 * Options for {@link buildPlan}.
 */
export interface BuildPlanOptions {
  /** Assets produced outside the plan, wired in by asset key. */
  externalAssets?: readonly ExternalAsset[];
  /**
   * Nodes whose outputs the run must produce, in the order given. When
   * omitted, the targets are the sink nodes: nodes nothing consumes.
   */
  targets?: readonly string[];
}

/**
 * Options for {@link selectTargets}, mirroring the run flags
 * `--until`, `--from` and `--force` of architecture section 7.
 */
export interface PlanSelectionOptions {
  /** Run this node and its ancestors, then stop. */
  until?: string;
  /**
   * Start at this node and run it and its descendants. Every ancestor
   * of a selected node that stays outside the selection must be listed
   * in `satisfiedNodeIds` as cached or done.
   */
  from?: string;
  /** Ignore the cache for this node; it must be inside the selection. */
  force?: string;
  /** Node ids already cached or done, satisfying `--from` ancestors. */
  satisfiedNodeIds?: readonly string[];
}

/**
 * The outcome of {@link selectTargets}: the sub-plan to run and the
 * nodes whose cache entries must be ignored. The forced ids travel
 * beside the plan because the frozen {@link Plan} shape has no field
 * for them; `explainPlan` and the executor consume them from here.
 */
export interface PlanSelection {
  /** The selected nodes as a plan, in topological order. */
  plan: Plan;
  /** Nodes to re-run regardless of the cache, in selection order. */
  forcedNodeIds: string[];
}

/**
 * What a previous run recorded for one node, in the form
 * `explainPlan` compares against: enough to say which input hash,
 * param, tool or kind version changed since.
 */
export interface NodeCacheSnapshot {
  /** Cache key the previous run computed for this node. */
  cacheKey: string;
  /** Kind version the previous run used. */
  kindVersion: string;
  /** Params the previous run used. */
  params: unknown;
  /** Input content hash per input port the previous run used. */
  inputHashes: Record<string, string>;
  /** Extra content hashes the kind supplied for its cache key, when recorded. */
  extraInputHashes?: readonly string[] | undefined;
  /** Tool versions the previous run used. */
  tools: Record<string, string>;
  /** Execution frame rate the previous run used, when recorded. */
  rate?: Rate;
  /**
   * Content hash per param-referenced file path the previous run
   * used; absent for kinds (or runs) that declare none.
   */
  paramFileHashes?: Record<string, string> | undefined;
}

/**
 * Why `explainPlan` expects a node to run again, or why it is cached.
 * `ancestor-will-run` names the nearest will-run predecessors: their
 * outputs are not known until they run, so this node cannot be
 * claimed cached however unchanged its own hashes look.
 */
export type PlanExplanationReason =
  | { kind: 'forced' }
  | { kind: 'not-deterministic' }
  | { kind: 'no-previous-result' }
  | { kind: 'kind-version-changed'; previousVersion: string; currentVersion: string }
  | { kind: 'params-changed'; changedParamKeys: string[] }
  | { kind: 'inputs-changed'; changedInputPorts: string[] }
  | { kind: 'extra-inputs-changed' }
  | { kind: 'tools-changed'; changedToolNames: string[] }
  | { kind: 'rate-changed'; previousRate: Rate; currentRate: Rate }
  | { kind: 'param-files-changed'; paramPaths: string[] }
  | { kind: 'ancestor-will-run'; ancestorNodeIds: string[] }
  | { kind: 'unchanged'; cacheKey: string };

/**
 * One node's line of a {@link explainPlan} report: the decision, the
 * structured reasons behind it, and a one-sentence message a user can
 * read without decoding the reasons.
 */
export interface PlanNodeExplanation {
  /** Node id this explanation is about. */
  nodeId: string;
  /** Kind name of the node. */
  kind: string;
  /** Whether the node will run or can be reused from the cache. */
  decision: 'will-run' | 'cached';
  /**
   * Cache key computed from the current inputs when every input hash
   * is known; the previous key when they are not (an ancestor will
   * run first and produce new hashes), or empty when neither exists.
   */
  cacheKey: string;
  /** Every reason for the decision, in the order they were found. */
  reasons: PlanExplanationReason[];
  /** One-sentence human reading of the reasons. */
  message: string;
}

/**
 * Options for {@link explainPlan}. Everything is a snapshot the caller
 * already holds: the cache store's previous entries, the run state's
 * done nodes are folded into `previous`, and the current input hashes
 * are the ones known before anything runs (external assets and
 * outputs of nodes that will be reused).
 */
export interface ExplainPlanOptions {
  /** Lookup for kind versions and determinism. */
  registry: NodeKindLookup;
  /** Previous run's snapshots keyed by node id; absent means no result. */
  previous?: Readonly<Record<string, NodeCacheSnapshot>>;
  /**
   * Current input content hash per node id and input port. A port
   * in the current plan absent here is unknown until its producer
   * runs and is never reported as changed on its own; a previous
   * port absent from the current plan's port set (an optional port
   * such as `matte` that was wired before and unwired now) is a
   * known removal and is reported as changed.
   */
  currentInputHashes?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /**
   * Current content hash per node id and param-referenced file path
   * (see {@link NodeKind.paramFilePaths}). A path absent here is
   * unknown until hashed and is never reported as changed on its own.
   */
  currentParamFileHashes?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /**
   * Current tool versions, compared with each snapshot's tools. When
   * omitted, tool comparison is skipped.
   */
  tools?: Readonly<Record<string, string>>;
  /**
   * Extra cache-input hashes per node id, as a kind's
   * `cacheInputHashes` hook computes them (this function is pure and
   * hashes no files itself). When supplied for a node they join the
   * computed cache key after the port hashes and are compared with
   * the snapshot's recorded extras; kinds without the hook need none.
   */
  extraCacheInputHashes?: Readonly<Record<string, readonly string[]>>;
  /** Nodes forced by `--force`, as a selection reports them. */
  forcedNodeIds?: readonly string[];
  /**
   * Current execution frame rate. When supplied it joins every
   * computed key in normalized form and is compared with each
   * snapshot's recorded rate (R5b P1 major 2).
   */
  rate?: Rate;
}
