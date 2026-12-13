import { suggest } from '@cutroom/schema';
import type { ZodType } from 'zod';

import { cacheKey, normalizeRate } from './cache.js';
import { canonicalJson } from './canonical.js';
import type { FindingSink } from './findings.js';
import { CutroomError, finding } from './findings.js';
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
 * An asset-key naming convention for node outputs: node id, a colon,
 * then the output port name, so an input referencing
 * `transcribe-b:words` unambiguously means the `words` output of the
 * `transcribe-b` node. Node ids must not contain a colon.
 *
 * @param nodeId - Id of the producing node.
 * @param outputPort - Name of the output port on its kind.
 * @returns The asset key other specs reference.
 */
export function outputAssetKey(nodeId: string, outputPort: string): string {
  return `${nodeId}:${outputPort}`;
}

/**
 * Encodes one name (a node id, port name or source id) into a single
 * filesystem-safe path segment. ASCII letters, digits and `-` pass
 * through; every other UTF-8 byte becomes `_` plus two lowercase hex
 * digits, so `_` itself is escaped (`_5f`) and the encoding stays
 * injective: two different names never encode to the same segment,
 * and no encoded segment can be `.`, `..` or contain a separator.
 * The compiler applies it to source ids when it builds node ids, and
 * the executor applies it again to every segment it turns into a
 * path, so a hand-built plan with a hostile node id still cannot
 * escape the work directory.
 *
 * @param name - Name to encode.
 * @returns One safe path segment (never empty).
 */
export function safeFilesystemName(name: string): string {
  if (name === '') {
    return '_';
  }
  let encodedName = '';
  for (const byte of new TextEncoder().encode(name)) {
    const byteCharacter = String.fromCharCode(byte);
    const passesThrough =
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      (byte >= 0x30 && byte <= 0x39) ||
      byteCharacter === '-';
    encodedName += passesThrough ? byteCharacter : `_${byte.toString(16).padStart(2, '0')}`;
  }
  return encodedName;
}

/**
 * Compares two strings by UTF-16 code unit, the locale-independent
 * order plans and explanations sort by, so output bytes never depend
 * on the machine locale.
 *
 * @param first - First string.
 * @param second - Second string.
 * @returns Negative when `first` sorts first, positive when it sorts
 *   last, and zero when they are equal.
 */
function compareStrings(first: string, second: string): number {
  if (first < second) {
    return -1;
  }
  return first > second ? 1 : 0;
}

/**
 * Compares two edges by their from-node, then their to-node, so plan
 * edge lists sort into one canonical order.
 *
 * @param firstEdge - First edge.
 * @param secondEdge - Second edge.
 * @returns Negative when `firstEdge` sorts first, positive when it
 *   sorts last, and zero when they are equal.
 */
function compareEdges(
  firstEdge: readonly [string, string],
  secondEdge: readonly [string, string],
): number {
  const [firstFrom, firstTo] = firstEdge;
  const [secondFrom, secondTo] = secondEdge;
  return firstFrom === secondFrom
    ? compareStrings(firstTo, secondTo)
    : compareStrings(firstFrom, secondFrom);
}

/**
 * Returns one adjacency list, or throws a plain internal error: the
 * adjacency maps in this file are built from the same node set they
 * are read with, so a miss is a bug in this file, never user input,
 * and must not be disguised as a finding.
 *
 * @param listsByNode - Adjacency lists keyed by node id.
 * @param nodeId - Node whose list is needed.
 * @returns The node's adjacency list.
 */
function requiredAdjacencyList<AdjacencyList extends readonly string[]>(
  listsByNode: ReadonlyMap<string, AdjacencyList>,
  nodeId: string,
): AdjacencyList {
  const adjacencyList = listsByNode.get(nodeId);
  if (adjacencyList === undefined) {
    throw new Error(`internal error: no adjacency list for node "${nodeId}"`);
  }
  return adjacencyList;
}

/**
 * Returns one map entry, or throws a plain internal error for the
 * same reason as {@link requiredAdjacencyList}: every map read through
 * this helper is keyed by the node ids it was built from.
 *
 * @param valuesByKey - Map keyed by node id.
 * @param key - Node id to look up.
 * @returns The stored value.
 */
function requiredMapValue<T>(valuesByKey: ReadonlyMap<string, T>, key: string): T {
  const value = valuesByKey.get(key);
  if (value === undefined) {
    throw new Error(`internal error: no value for node "${key}"`);
  }
  return value;
}

/**
 * Builds the CR-E4203 error for a structurally invalid plan, keeping
 * the node id as the finding location when one node is at fault.
 *
 * @param message - What is wrong, in plain words.
 * @param hint - The exact fix.
 * @param data - Machine-readable detail for the finding.
 * @param nodeId - Node to blame, when a single node is at fault.
 * @returns The error to throw.
 */
function graphPlanInvalidError(
  message: string,
  hint: string,
  data: Record<string, unknown>,
  nodeId?: string,
): CutroomError {
  return new CutroomError(
    finding(GRAPH_PLAN_INVALID_CODE, {
      message,
      hint,
      data,
      ...(nodeId === undefined ? {} : { location: { node: nodeId } }),
    }),
  );
}

/**
 * Builds the CR-E4204 error for an invalid target selection. The
 * `selection` word names which flag carried the bad value, for the
 * message.
 *
 * @param message - What is wrong, in plain words.
 * @param hint - The exact fix.
 * @param data - Machine-readable detail for the finding.
 * @returns The error to throw.
 */
function graphTargetInvalidError(
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(GRAPH_TARGET_INVALID_CODE, { message, hint, data }));
}

/**
 * Builds the CR-E4401 error for a node kind name that no registry entry
 * matches, with a did-you-mean suggestion when a registered kind is
 * close. Every caller that resolves a kind name shares this wording,
 * so the same mistake reads the same from the compiler, the registry
 * and `explain`.
 *
 * @param kindName - The unknown kind name.
 * @param knownKinds - Registered kind names to suggest from.
 * @param nodeId - Node spec carrying the unknown kind, when known.
 * @returns The error to throw.
 */
export function unknownNodeKindError(
  kindName: string,
  knownKinds: readonly string[],
  nodeId?: string,
): CutroomError {
  const suggestions = suggest(kindName, knownKinds);
  const suggestion = suggestions[0];
  return new CutroomError(
    finding(GRAPH_KIND_NOT_IMPLEMENTED_CODE, {
      message:
        `Node kind "${kindName}" is not registered.` +
        (suggestion === undefined ? '' : ` Did you mean "${suggestion}"?`),
      hint:
        suggestion === undefined
          ? 'Register the kind, or fix the kind name to a registered kind.'
          : `Use the registered kind "${suggestion}", or register "${kindName}" if it is new.`,
      data: {
        kind: kindName,
        suggestions,
        ...(nodeId === undefined ? {} : { node: nodeId }),
      },
      ...(nodeId === undefined ? {} : { location: { node: nodeId } }),
    }),
  );
}

/**
 * Finds the first input port a kind declares as both required and
 * optional, when there is one. Such a port would be hashed twice in
 * a cache key but once by the executor, desyncing `explainPlan`
 * from execution, so registration, `buildPlan` and `explainPlan`
 * all refuse it; this one check keeps the three guards from
 * drifting apart, while each caller builds its own error wording.
 *
 * @param kindDefinition - Kind whose declared ports are checked.
 * @returns The overlapping port name, or undefined when none overlap.
 */
export function overlappingOptionalInputPort(
  kindDefinition: Pick<AnyNodeKind, 'inputs' | 'optionalInputs'>,
): string | undefined {
  return Object.keys(kindDefinition.optionalInputs ?? {}).find(
    (portName) => portName in kindDefinition.inputs,
  );
}

/**
 * Builds the CR-E4204 error for a node id that is not in the plan,
 * naming the flag or option that carried it.
 *
 * @param nodeId - The unknown node id.
 * @param knownNodeIds - Node ids in the plan, for suggestions.
 * @param origin - Where the id came from, for example `--until`.
 * @returns The error to throw.
 */
function unknownNodeError(
  nodeId: string,
  knownNodeIds: readonly string[],
  origin: string,
): CutroomError {
  const suggestions = suggest(nodeId, knownNodeIds);
  const suggestion = suggestions[0];
  return graphTargetInvalidError(
    `Unknown node "${nodeId}" in ${origin}.` +
      (suggestion === undefined ? '' : ` Did you mean "${suggestion}"?`),
    suggestion === undefined
      ? 'Use a node id from the plan.'
      : `Use "${suggestion}" or another node id from the plan.`,
    { node: nodeId, origin, suggestions },
  );
}

/**
 * Builds the CR-E4201 error for one mistyped connection, naming the
 * expected and actual port types in the message and the data, because
 * that pair is the whole diagnosis.
 *
 * @param nodeId - Consuming node.
 * @param portName - Input port being wired.
 * @param expectedType - Port type the consuming kind declares.
 * @param gotType - Port type the asset actually carries.
 * @param assetKey - Asset key that was wired in.
 * @returns The error to throw.
 */
function portMismatchError(
  nodeId: string,
  portName: string,
  expectedType: PortType,
  gotType: PortType,
  assetKey: string,
): CutroomError {
  return new CutroomError(
    finding(GRAPH_PORT_MISMATCH_CODE, {
      message:
        `Node "${nodeId}" input "${portName}" expects ${expectedType} ` +
        `but got ${gotType} from asset "${assetKey}".`,
      data: { node: nodeId, port: portName, expected: expectedType, got: gotType, assetKey },
      location: { node: nodeId },
    }),
  );
}

/**
 * Builds the CR-E4202 error for a dependency cycle, spelling the cycle
 * as `a -> b -> a` so the loop is visible without drawing the graph.
 *
 * @param cyclePath - Cycle node ids with the first node repeated last.
 * @returns The error to throw.
 */
function graphCycleError(cyclePath: readonly string[]): CutroomError {
  return new CutroomError(
    finding(GRAPH_CYCLE_CODE, {
      message: `Graph dependency cycle: ${cyclePath.join(' -> ')}.`,
      data: { cycle: [...cyclePath] },
    }),
  );
}

/**
 * Finds one dependency cycle among the nodes Kahn's algorithm could
 * not order, by walking successors in node id order until a node
 * repeats on the current path. Walking in sorted order makes the
 * reported cycle deterministic; every remaining node has a successor
 * in the remaining set, so a repeat is always reached.
 *
 * @param remainingNodeIds - Nodes left unordered by the topo sort.
 * @param successorsByNode - Successor adjacency of the whole plan.
 * @returns The cycle with its first node repeated at the end.
 */
function findCycle(
  remainingNodeIds: ReadonlySet<string>,
  successorsByNode: ReadonlyMap<string, readonly string[]>,
): string[] {
  const visitedNodeIds = new Set<string>();
  for (const startNodeId of [...remainingNodeIds].sort(compareStrings)) {
    if (visitedNodeIds.has(startNodeId)) {
      continue;
    }
    const path: string[] = [];
    let currentNodeId: string | undefined = startNodeId;
    while (currentNodeId !== undefined) {
      const pathIndex = path.indexOf(currentNodeId);
      if (pathIndex >= 0) {
        return [...path.slice(pathIndex), currentNodeId];
      }
      path.push(currentNodeId);
      visitedNodeIds.add(currentNodeId);
      const nextNodeId: string | undefined = requiredAdjacencyList(
        successorsByNode,
        currentNodeId,
      ).find((successor) => remainingNodeIds.has(successor));
      currentNodeId = nextNodeId;
    }
  }
  // Unreachable in a finite graph where every remaining node keeps a
  // remaining successor, but returning the sorted remainder keeps this
  // helper total instead of throwing past the cycle error.
  return [...remainingNodeIds].sort(compareStrings);
}

/**
 * Orders a plan's nodes so every node follows the nodes it depends on.
 * Ready nodes are taken in node id order, so the result is stable:
 * the same plan always yields the same order whatever order its edges
 * were listed in, which is what makes run logs and resume tests
 * comparable across machines.
 *
 * @param plan - Plan to order; duplicate edges are ignored.
 * @returns Node ids in execution order.
 * @throws {CutroomError} CR-E4203 when a node id repeats or an edge
 *   names an unknown node; CR-E4202 naming the cycle when the graph
 *   cannot be ordered.
 */
export function topologicalOrder(plan: Plan): string[] {
  const nodeIds = new Set<string>();
  for (const node of plan.nodes) {
    if (nodeIds.has(node.id)) {
      throw graphPlanInvalidError(
        `Node id "${node.id}" appears twice in the plan.`,
        'Give every node a unique id.',
        { node: node.id },
        node.id,
      );
    }
    nodeIds.add(node.id);
  }
  const successorsByNode = new Map<string, string[]>();
  const predecessorsByNode = new Map<string, string[]>();
  for (const nodeId of nodeIds) {
    successorsByNode.set(nodeId, []);
    predecessorsByNode.set(nodeId, []);
  }
  const seenEdges = new Set<string>();
  for (const [fromNodeId, toNodeId] of plan.edges) {
    for (const endpointNodeId of [fromNodeId, toNodeId]) {
      if (!nodeIds.has(endpointNodeId)) {
        throw graphPlanInvalidError(
          `Plan edge names unknown node "${endpointNodeId}".`,
          'Fix the edge to name nodes in the plan.',
          { node: endpointNodeId, from: fromNodeId, to: toNodeId },
        );
      }
    }
    const edgeKey = `${fromNodeId}\u0000${toNodeId}`;
    if (seenEdges.has(edgeKey)) {
      continue;
    }
    seenEdges.add(edgeKey);
    requiredAdjacencyList(successorsByNode, fromNodeId).push(toNodeId);
    requiredAdjacencyList(predecessorsByNode, toNodeId).push(fromNodeId);
  }
  for (const successors of successorsByNode.values()) {
    successors.sort(compareStrings);
  }
  const indegreeByNode = new Map<string, number>();
  for (const nodeId of nodeIds) {
    indegreeByNode.set(nodeId, requiredAdjacencyList(predecessorsByNode, nodeId).length);
  }
  // Ready nodes are picked as the smallest id each round; plans hold
  // tens of nodes, so a scan beats a heap here and stays obviously
  // correct about the stable-by-id rule.
  const readyNodeIds = new Set(
    [...nodeIds].filter((nodeId) => requiredMapValue(indegreeByNode, nodeId) === 0),
  );
  const order: string[] = [];
  while (readyNodeIds.size > 0) {
    let nextNodeId: string | undefined;
    for (const candidate of readyNodeIds) {
      if (nextNodeId === undefined || compareStrings(candidate, nextNodeId) < 0) {
        nextNodeId = candidate;
      }
    }
    if (nextNodeId === undefined) {
      throw new Error('internal error: ready node set is non-empty but has no smallest node');
    }
    readyNodeIds.delete(nextNodeId);
    order.push(nextNodeId);
    for (const successor of requiredAdjacencyList(successorsByNode, nextNodeId)) {
      const remainingIndegree = requiredMapValue(indegreeByNode, successor) - 1;
      indegreeByNode.set(successor, remainingIndegree);
      if (remainingIndegree === 0) {
        readyNodeIds.add(successor);
      }
    }
  }
  if (order.length < nodeIds.size) {
    const remainingNodeIds = new Set(
      [...nodeIds].filter((nodeId) => indegreeByNode.get(nodeId) !== 0),
    );
    throw graphCycleError(findCycle(remainingNodeIds, successorsByNode));
  }
  return order;
}

/**
 * Builds a validated plan from node specs: every spec's kind must be
 * registered, every declared input port must be wired to an asset of
 * the matching port type (produced by another node in the plan via
 * {@link outputAssetKey}, or declared external), and no extra ports
 * may be wired. The returned nodes are in topological order and the
 * edges sorted, so two builders given the same specs in any order
 * produce the identical plan. Params are trusted as the compiler
 * produced them (quality section 1: no re-validation inside a package).
 *
 * @param specs - Node specs to wire together.
 * @param registry - Lookup of the kinds the specs name.
 * @param options - External assets and explicit targets.
 * @returns The plan, nodes in execution order.
 * @throws {CutroomError} CR-E4201 on a port type mismatch, naming the
 *   expected and actual types; CR-E4202 on a dependency cycle;
 *   CR-E4203 on a duplicate node id or asset key, a missing or extra
 *   input port, or an input asset nobody produces; CR-E4204 on an
 *   unknown explicit target; CR-E4401 on an unregistered kind.
 */
export function buildPlan(
  specs: readonly NodeSpec<unknown>[],
  registry: NodeKindLookup,
  options: BuildPlanOptions = {},
): Plan {
  const knownKindNames = registry.list().map((kind) => kind.kind);
  // One map carries each spec with its resolved kind, so later loops
  // never re-resolve (or defensively re-check) what validation proved.
  const nodeById = new Map<string, { spec: NodeSpec<unknown>; kind: AnyNodeKind }>();
  for (const spec of specs) {
    if (spec.id === '') {
      throw graphPlanInvalidError(
        'A node spec has an empty id.',
        'Give every node a non-empty unique id.',
        { kind: spec.kind },
      );
    }
    if (nodeById.has(spec.id)) {
      throw graphPlanInvalidError(
        `Node id "${spec.id}" appears twice in the plan.`,
        'Give every node a unique id.',
        { node: spec.id },
        spec.id,
      );
    }
    const kindDefinition = registry.get(spec.kind);
    if (kindDefinition === undefined) {
      throw unknownNodeKindError(spec.kind, knownKindNames, spec.id);
    }
    // A port declared both required and optional hashes twice here
    // but once in the executor's cache key, desyncing explainPlan
    // from execution. The registry refuses the overlap at
    // registration; this repeats it for custom lookups, which are
    // part of the NodeKindLookup contract.
    const overlappingPort = overlappingOptionalInputPort(kindDefinition);
    if (overlappingPort !== undefined) {
      throw graphPlanInvalidError(
        `Kind "${spec.kind}" declares input port "${overlappingPort}" as both required and optional.`,
        `Declare "${overlappingPort}" in inputs or in optionalInputs of kind "${spec.kind}", not both.`,
        { node: spec.id, kind: spec.kind, port: overlappingPort },
        spec.id,
      );
    }
    nodeById.set(spec.id, { spec, kind: kindDefinition });
  }

  // Every output of every node is addressable by one asset key, so the
  // producer and type of any wired asset can be answered from this map.
  const producerByAssetKey = new Map<string, { nodeId: string; type: PortType }>();
  for (const { spec, kind: kindDefinition } of nodeById.values()) {
    for (const [outputPort, outputType] of Object.entries(kindDefinition.outputs)) {
      producerByAssetKey.set(outputAssetKey(spec.id, outputPort), {
        nodeId: spec.id,
        type: outputType,
      });
    }
  }
  const externalByKey = new Map<string, ExternalAsset>();
  for (const externalAsset of options.externalAssets ?? []) {
    if (externalByKey.has(externalAsset.key)) {
      throw graphPlanInvalidError(
        `External asset "${externalAsset.key}" is declared twice.`,
        'Declare each external asset once.',
        { assetKey: externalAsset.key },
      );
    }
    const collidingProducer = producerByAssetKey.get(externalAsset.key);
    if (collidingProducer !== undefined) {
      throw graphPlanInvalidError(
        `External asset "${externalAsset.key}" is also produced by node "${collidingProducer.nodeId}".`,
        'Rename the external asset, or remove it and use the produced asset.',
        { assetKey: externalAsset.key, node: collidingProducer.nodeId },
        collidingProducer.nodeId,
      );
    }
    externalByKey.set(externalAsset.key, externalAsset);
  }

  const edgeKeys = new Set<string>();
  for (const { spec, kind: kindDefinition } of nodeById.values()) {
    for (const wiredPort of Object.keys(spec.inputs)) {
      const isRequired = wiredPort in kindDefinition.inputs;
      const isOptional = wiredPort in (kindDefinition.optionalInputs ?? {});
      if (!isRequired && !isOptional) {
        throw graphPlanInvalidError(
          `Node "${spec.id}" wires unknown input port "${wiredPort}" that kind "${spec.kind}" does not declare.`,
          `Remove "${wiredPort}" from node "${spec.id}", or add it to the inputs of kind "${spec.kind}".`,
          { node: spec.id, port: wiredPort },
          spec.id,
        );
      }
    }
    // Required ports come first, then wired optional ports: both are
    // type-checked the same way, but an omitted optional port (the
    // grade node's matte when no caller wires one) is not an error.
    const declaredPorts: { portName: string; expectedType: PortType; required: boolean }[] = [
      ...Object.entries(kindDefinition.inputs).map(([portName, expectedType]) => ({
        portName,
        expectedType,
        required: true,
      })),
      ...Object.entries(kindDefinition.optionalInputs ?? {})
        .filter(([portName]) => portName in spec.inputs)
        .map(([portName, expectedType]) => ({ portName, expectedType, required: false })),
    ];
    for (const { portName, expectedType, required } of declaredPorts) {
      const assetKey = spec.inputs[portName];
      if (assetKey === undefined) {
        if (!required) {
          continue;
        }
        throw graphPlanInvalidError(
          `Node "${spec.id}" does not wire its required input "${portName}".`,
          `Wire input "${portName}" of node "${spec.id}" to an asset of type ${expectedType}.`,
          { node: spec.id, port: portName, expected: expectedType },
          spec.id,
        );
      }
      const producer = producerByAssetKey.get(assetKey);
      if (producer !== undefined) {
        if (producer.type !== expectedType) {
          throw portMismatchError(spec.id, portName, expectedType, producer.type, assetKey);
        }
        edgeKeys.add(`${producer.nodeId}\u0000${spec.id}`);
        continue;
      }
      const externalAsset = externalByKey.get(assetKey);
      if (externalAsset !== undefined) {
        if (externalAsset.type !== expectedType) {
          throw portMismatchError(spec.id, portName, expectedType, externalAsset.type, assetKey);
        }
        continue;
      }
      throw graphPlanInvalidError(
        `Node "${spec.id}" input "${portName}" references asset "${assetKey}", which no node produces and no external asset declares.`,
        'Fix the asset key, or declare the asset as an external asset.',
        { node: spec.id, port: portName, assetKey },
        spec.id,
      );
    }
  }
  const edges: [from: string, to: string][] = [...edgeKeys]
    .map((edgeKey): [string, string] => {
      const separatorIndex = edgeKey.indexOf('\u0000');
      return [edgeKey.slice(0, separatorIndex), edgeKey.slice(separatorIndex + 1)];
    })
    .sort(compareEdges);

  let targets: string[];
  if (options.targets !== undefined) {
    const seenTargetIds = new Set<string>();
    targets = [];
    for (const targetNodeId of options.targets) {
      if (!nodeById.has(targetNodeId)) {
        throw unknownNodeError(targetNodeId, [...nodeById.keys()], 'targets');
      }
      if (!seenTargetIds.has(targetNodeId)) {
        seenTargetIds.add(targetNodeId);
        targets.push(targetNodeId);
      }
    }
  } else {
    const producerNodeIds = new Set(edges.map(([fromNodeId]) => fromNodeId));
    // A sink is a node with no outgoing edge: nothing consumes its
    // outputs, so it is where a run must end up.
    targets = [...nodeById.keys()]
      .filter((nodeId) => !producerNodeIds.has(nodeId))
      .sort(compareStrings);
  }

  const provisionalPlan: Plan = {
    nodes: specs.map((spec) => ({ ...spec, inputs: { ...spec.inputs } })),
    edges,
    targets,
  };
  const orderedNodeIds = topologicalOrder(provisionalPlan);
  const provisionalById = new Map(provisionalPlan.nodes.map((node) => [node.id, node] as const));
  return {
    nodes: orderedNodeIds.map((nodeId) => requiredMapValue(provisionalById, nodeId)),
    edges,
    targets,
  };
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
 * Collects every node reachable from a start node along one adjacency
 * direction (predecessors for ancestors, successors for descendants).
 *
 * @param startNodeId - Node to start from; not included in the result.
 * @param adjacencyByNode - Adjacency lists keyed by node id.
 * @returns The reachable node ids, without the start node.
 */
function reachableNodeIds(
  startNodeId: string,
  adjacencyByNode: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const reachedNodeIds = new Set<string>();
  // Iterating an array being appended to visits the appended items,
  // so this walk needs no queue bookkeeping: each newly reached
  // node's neighbours join the pending list and are visited in turn.
  const pendingNodeIds = [...requiredAdjacencyList(adjacencyByNode, startNodeId)];
  for (const nextNodeId of pendingNodeIds) {
    if (reachedNodeIds.has(nextNodeId)) {
      continue;
    }
    reachedNodeIds.add(nextNodeId);
    pendingNodeIds.push(...requiredAdjacencyList(adjacencyByNode, nextNodeId));
  }
  return reachedNodeIds;
}

/**
 * Builds predecessor and successor adjacency for a plan whose edges
 * were already validated by {@link topologicalOrder}.
 *
 * @param plan - Plan to index.
 * @returns Successor and predecessor lists per node id, each sorted.
 */
function planAdjacency(plan: Plan): {
  successorsByNode: Map<string, string[]>;
  predecessorsByNode: Map<string, string[]>;
} {
  const successorsByNode = new Map<string, string[]>();
  const predecessorsByNode = new Map<string, string[]>();
  for (const node of plan.nodes) {
    successorsByNode.set(node.id, []);
    predecessorsByNode.set(node.id, []);
  }
  const seenEdges = new Set<string>();
  for (const [fromNodeId, toNodeId] of plan.edges) {
    const edgeKey = `${fromNodeId}\u0000${toNodeId}`;
    if (seenEdges.has(edgeKey)) {
      continue;
    }
    seenEdges.add(edgeKey);
    requiredAdjacencyList(successorsByNode, fromNodeId).push(toNodeId);
    requiredAdjacencyList(predecessorsByNode, toNodeId).push(fromNodeId);
  }
  for (const neighbours of [...successorsByNode.values(), ...predecessorsByNode.values()]) {
    neighbours.sort(compareStrings);
  }
  return { successorsByNode, predecessorsByNode };
}

/**
 * Selects the nodes a run should execute, applying the `--until`,
 * `--from` and `--force` semantics of architecture section 7:
 * `--until X` keeps X and its ancestors; `--from X` keeps X and its
 * descendants and refuses while any ancestor of a selected node
 * outside the selection is neither selected nor listed as cached or
 * done; combined, they keep the slice from X up to the until node;
 * `--force X` keeps the selection unchanged and marks X to ignore the
 * cache. The result targets the until node, else the plan targets
 * inside the selection, else its sink nodes.
 *
 * @param plan - The full plan to select from.
 * @param options - The `--until`, `--from` and `--force` choices.
 * @returns The selected sub-plan and its forced node ids.
 * @throws {CutroomError} CR-E4202 on a cyclic plan; CR-E4203 on a
 *   malformed plan; CR-E4204 on an unknown selector node, unsatisfied
 *   `--from` ancestors, an empty `--from`/`--until` slice, or a
 *   `--force` node outside the selection.
 */
export function selectTargets(plan: Plan, options: PlanSelectionOptions = {}): PlanSelection {
  const orderedNodeIds = topologicalOrder(plan);
  const nodeById = new Map(plan.nodes.map((node) => [node.id, node]));
  const knownNodeIds = orderedNodeIds;
  const requireKnownNode = (nodeId: string, origin: string): string => {
    if (!nodeById.has(nodeId)) {
      throw unknownNodeError(nodeId, knownNodeIds, origin);
    }
    return nodeId;
  };
  const satisfiedNodeIds = new Set<string>();
  for (const satisfiedNodeId of options.satisfiedNodeIds ?? []) {
    satisfiedNodeIds.add(requireKnownNode(satisfiedNodeId, 'satisfiedNodeIds'));
  }
  const { successorsByNode, predecessorsByNode } = planAdjacency(plan);

  let selectedNodeIds = new Set(orderedNodeIds);
  if (options.until !== undefined) {
    const untilNodeId = requireKnownNode(options.until, '--until');
    const untilAllowed = reachableNodeIds(untilNodeId, predecessorsByNode);
    untilAllowed.add(untilNodeId);
    selectedNodeIds = new Set([...selectedNodeIds].filter((nodeId) => untilAllowed.has(nodeId)));
  }
  if (options.from !== undefined) {
    const fromNodeId = requireKnownNode(options.from, '--from');
    const fromAllowed = reachableNodeIds(fromNodeId, successorsByNode);
    fromAllowed.add(fromNodeId);
    selectedNodeIds = new Set([...selectedNodeIds].filter((nodeId) => fromAllowed.has(nodeId)));
    if (selectedNodeIds.size === 0 && options.until !== undefined) {
      throw graphTargetInvalidError(
        `--from "${fromNodeId}" cannot reach --until "${options.until}"; the selection is empty.`,
        'Pick a --from node that is the until node or one of its ancestors.',
        { fromNode: fromNodeId, untilNode: options.until },
      );
    }
    // Every ancestor a selected node still needs must already be
    // cached or done: the run cannot produce it from inside the slice.
    const missingAncestorIds = new Set<string>();
    for (const selectedNodeId of selectedNodeIds) {
      for (const ancestorNodeId of reachableNodeIds(selectedNodeId, predecessorsByNode)) {
        if (!selectedNodeIds.has(ancestorNodeId) && !satisfiedNodeIds.has(ancestorNodeId)) {
          missingAncestorIds.add(ancestorNodeId);
        }
      }
    }
    if (missingAncestorIds.size > 0) {
      const missingInOrder = orderedNodeIds.filter((nodeId) => missingAncestorIds.has(nodeId));
      throw graphTargetInvalidError(
        `--from "${fromNodeId}" needs ancestors that are not cached or done: ` +
          `${missingInOrder.map((nodeId) => `"${nodeId}"`).join(', ')}.`,
        'Run those ancestors first, or pass them as cached or done.',
        { fromNode: fromNodeId, missingAncestorNodeIds: missingInOrder },
      );
    }
  }

  let forcedNodeIds: string[] = [];
  if (options.force !== undefined) {
    const forceNodeId = requireKnownNode(options.force, '--force');
    if (!selectedNodeIds.has(forceNodeId)) {
      throw graphTargetInvalidError(
        `Cannot force node "${forceNodeId}" because it is outside the selected nodes.`,
        'Force a node inside the --until/--from selection.',
        { node: forceNodeId, forcedNode: forceNodeId },
      );
    }
    forcedNodeIds = [forceNodeId];
  }

  const selectedEdges = plan.edges.filter(
    ([fromNodeId, toNodeId]) => selectedNodeIds.has(fromNodeId) && selectedNodeIds.has(toNodeId),
  );
  const uniqueSelectedEdges = [
    ...new Map(selectedEdges.map((edge) => [edge.join('\u0000'), edge])).values(),
  ]
    .map((edge): [string, string] => [edge[0], edge[1]])
    .sort(compareEdges);
  let targets: string[];
  if (options.until !== undefined) {
    targets = [options.until];
  } else {
    targets = plan.targets.filter((targetNodeId) => selectedNodeIds.has(targetNodeId));
    if (targets.length === 0) {
      const producerNodeIds = new Set(uniqueSelectedEdges.map(([fromNodeId]) => fromNodeId));
      targets = orderedNodeIds.filter(
        (nodeId) => selectedNodeIds.has(nodeId) && !producerNodeIds.has(nodeId),
      );
    }
  }
  return {
    plan: {
      nodes: orderedNodeIds
        .filter((nodeId) => selectedNodeIds.has(nodeId))
        .map((nodeId) => requiredMapValue(nodeById, nodeId)),
      edges: uniqueSelectedEdges,
      targets,
    },
    forcedNodeIds,
  };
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

/**
 * Lists the top-level param keys whose canonical JSON differs between
 * the previous snapshot and the current params, sorted. A non-object
 * params value that changed as a whole reports the root key `$`,
 * because there is no key to name.
 *
 * @param previousParams - Params the previous run used.
 * @param currentParams - Params in the current spec.
 * @returns Sorted changed keys, empty when the params are equal.
 * @throws {CutroomError} CR-E4501 when either params value is not plain
 *   JSON data, propagated from canonical JSON.
 */
function changedParamKeys(previousParams: unknown, currentParams: unknown): string[] {
  // A missing key reads as undefined here, and canonical JSON refuses
  // a bare undefined, so equality is decided before serialising: two
  // undefined sides are the same dropped field, and one undefined side
  // is a key that was added or removed, which is a change.
  const paramValuesEqual = (firstValue: unknown, secondValue: unknown): boolean => {
    if (firstValue === undefined || secondValue === undefined) {
      return firstValue === secondValue;
    }
    return canonicalJson(firstValue) === canonicalJson(secondValue);
  };
  if (paramValuesEqual(previousParams, currentParams)) {
    return [];
  }
  const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  if (!isPlainRecord(previousParams) || !isPlainRecord(currentParams)) {
    return ['$'];
  }
  const changedKeys: string[] = [];
  for (const key of new Set([...Object.keys(previousParams), ...Object.keys(currentParams)])) {
    if (!paramValuesEqual(previousParams[key], currentParams[key])) {
      changedKeys.push(key);
    }
  }
  return changedKeys.sort(compareStrings);
}

/**
 * Renders one reason as a clause of the human message, so the message
 * and the structured reasons can never disagree about names.
 *
 * @param reason - Reason to render.
 * @returns A clause such as `params changed (model)`.
 */
function reasonClause(reason: PlanExplanationReason): string {
  switch (reason.kind) {
    case 'forced': {
      return 'it is forced';
    }
    case 'not-deterministic': {
      return 'its kind is not deterministic';
    }
    case 'no-previous-result': {
      return 'there is no cached result for it';
    }
    case 'kind-version-changed': {
      return (
        `kind version changed from "${reason.previousVersion}" ` + `to "${reason.currentVersion}"`
      );
    }
    case 'params-changed': {
      return reason.changedParamKeys.includes('$')
        ? 'its params changed'
        : `its params changed (${reason.changedParamKeys.join(', ')})`;
    }
    case 'inputs-changed': {
      return `input hashes changed (${reason.changedInputPorts.join(', ')})`;
    }
    case 'extra-inputs-changed': {
      return 'extra input hashes changed';
    }
    case 'tools-changed': {
      return `tool versions changed (${reason.changedToolNames.join(', ')})`;
    }
    case 'rate-changed': {
      return (
        `frame rate changed from ${String(reason.previousRate.num)}/${String(reason.previousRate.den)} ` +
        `to ${String(reason.currentRate.num)}/${String(reason.currentRate.den)}`
      );
    }
    case 'param-files-changed': {
      return `param file hashes changed (${reason.paramPaths.join(', ')})`;
    }
    case 'ancestor-will-run': {
      return (
        `ancestor${reason.ancestorNodeIds.length === 1 ? '' : 's'} ` +
        `${reason.ancestorNodeIds.map((nodeId) => `"${nodeId}"`).join(', ')} will run`
      );
    }
    case 'unchanged': {
      return 'nothing it depends on changed';
    }
  }
}

/**
 * Explains, per node in execution order, whether the node will run or
 * be reused from the cache and why: forced nodes, non-deterministic
 * kinds, missing previous results, changed kind versions, changed
 * params (by key), changed input hashes (by port), changed tool
 * versions, and will-run ancestors whose outputs are not known yet.
 * This is a pure comparison of snapshots: it reads no store and runs
 * no node, so `cutroom plan --explain` can answer before heavy work.
 *
 * @param plan - Plan to explain, in any node order.
 * @param options - Registry, previous snapshots and current hashes.
 * @returns One explanation per node, in topological order.
 * @throws {CutroomError} CR-E4202 on a cyclic plan; CR-E4203 on a
 *   malformed plan; CR-E4204 on a forced node outside the plan;
 *   CR-E4401 on a node whose kind is not registered; CR-E4501 when a
 *   node's params are not plain JSON data; CR-E4504 on an invalid
 *   compared frame rate.
 */
export function explainPlan(plan: Plan, options: ExplainPlanOptions): PlanNodeExplanation[] {
  const orderedNodeIds = topologicalOrder(plan);
  const nodeById = new Map(plan.nodes.map((node) => [node.id, node]));
  const forcedNodeIds = new Set<string>();
  for (const forcedNodeId of options.forcedNodeIds ?? []) {
    if (!nodeById.has(forcedNodeId)) {
      throw unknownNodeError(forcedNodeId, orderedNodeIds, 'forcedNodeIds');
    }
    forcedNodeIds.add(forcedNodeId);
  }
  const { predecessorsByNode } = planAdjacency(plan);
  const knownKindNames = options.registry.list().map((kind) => kind.kind);
  const decisionByNodeId = new Map<string, PlanNodeExplanation['decision']>();
  const explanations: PlanNodeExplanation[] = [];

  for (const nodeId of orderedNodeIds) {
    const spec = requiredMapValue(nodeById, nodeId);
    const kindDefinition = options.registry.get(spec.kind);
    if (kindDefinition === undefined) {
      throw unknownNodeKindError(spec.kind, knownKindNames, nodeId);
    }
    // Same overlap guard as buildPlan: a hand-built plan over a
    // custom lookup must not let explainPlan hash a port twice.
    const overlappingPort = overlappingOptionalInputPort(kindDefinition);
    if (overlappingPort !== undefined) {
      throw graphPlanInvalidError(
        `Kind "${spec.kind}" declares input port "${overlappingPort}" as both required and optional.`,
        `Declare "${overlappingPort}" in inputs or in optionalInputs of kind "${spec.kind}", not both.`,
        { node: nodeId, kind: spec.kind, port: overlappingPort },
        nodeId,
      );
    }
    const reasons: PlanExplanationReason[] = [];
    if (forcedNodeIds.has(nodeId)) {
      reasons.push({ kind: 'forced' });
    }
    if (!kindDefinition.deterministic) {
      reasons.push({ kind: 'not-deterministic' });
    }
    const previousSnapshot = options.previous?.[nodeId];
    const currentHashes = options.currentInputHashes?.[nodeId] ?? {};
    // Param-referenced files hash in extractor order (deduped, empty
    // paths dropped, matching the executor), so an unchanged node
    // reproduces its previous key exactly.
    const paramPaths = [
      ...new Set(
        (kindDefinition.paramFilePaths?.(spec.params) ?? []).filter((entry) => entry !== ''),
      ),
    ];
    const currentParamHashes = options.currentParamFileHashes?.[nodeId] ?? {};
    // The current port set is the declared inputs plus the
    // optional ports this plan wires: exactly the ports hashed
    // into the cache key below.
    const currentPortNames = new Set<string>([
      ...Object.keys(kindDefinition.inputs),
      ...Object.keys(kindDefinition.optionalInputs ?? {}).filter(
        (portName) => portName in spec.inputs,
      ),
    ]);
    if (previousSnapshot === undefined) {
      reasons.push({ kind: 'no-previous-result' });
    } else {
      if (previousSnapshot.kindVersion !== kindDefinition.version) {
        reasons.push({
          kind: 'kind-version-changed',
          previousVersion: previousSnapshot.kindVersion,
          currentVersion: kindDefinition.version,
        });
      }
      const changedKeys = changedParamKeys(previousSnapshot.params, spec.params);
      if (changedKeys.length > 0) {
        reasons.push({ kind: 'params-changed', changedParamKeys: changedKeys });
      }
      // A previous port outside the current port set was unwired
      // (an optional matte wired last run, omitted now), which is
      // a known removal, unlike a declared port whose hash is
      // merely unknown until its producer runs. Flagging only hash
      // differences would report such a node cached under a newly
      // computed key while the executor, hashing only the unwired
      // inputs, misses (review P4.05 finding 3).
      const changedPorts = new Set<string>();
      for (const [portName, previousHash] of Object.entries(previousSnapshot.inputHashes)) {
        const currentHash = currentHashes[portName];
        if (!currentPortNames.has(portName)) {
          changedPorts.add(portName);
        } else if (currentHash !== undefined && currentHash !== previousHash) {
          changedPorts.add(portName);
        }
      }
      for (const portName of Object.keys(currentHashes)) {
        if (!(portName in previousSnapshot.inputHashes)) {
          changedPorts.add(portName);
        }
      }
      // A port in the current port set that the previous run never
      // hashed was newly wired (an optional matte added to the plan):
      // the wiring itself is known even when the new hash is not yet
      // (its producer will run first), so it must read as changed
      // instead of silently keeping the unwired node's cached verdict.
      for (const portName of currentPortNames) {
        if (!(portName in previousSnapshot.inputHashes)) {
          changedPorts.add(portName);
        }
      }
      if (changedPorts.size > 0) {
        reasons.push({
          kind: 'inputs-changed',
          changedInputPorts: [...changedPorts].sort(compareStrings),
        });
      }
      // Extra hashes cover files named in params (finding 5): only a
      // change against recorded extras counts, so a snapshot recorded
      // before extras existed never reports a spurious change.
      const currentExtraHashes = options.extraCacheInputHashes?.[nodeId];
      if (
        currentExtraHashes !== undefined &&
        previousSnapshot.extraInputHashes !== undefined &&
        canonicalJson([...currentExtraHashes]) !==
          canonicalJson([...previousSnapshot.extraInputHashes])
      ) {
        reasons.push({ kind: 'extra-inputs-changed' });
      }
      if (options.tools !== undefined) {
        const changedTools = new Set<string>();
        for (const toolName of new Set([
          ...Object.keys(previousSnapshot.tools),
          ...Object.keys(options.tools),
        ])) {
          if (previousSnapshot.tools[toolName] !== options.tools[toolName]) {
            changedTools.add(toolName);
          }
        }
        if (changedTools.size > 0) {
          reasons.push({
            kind: 'tools-changed',
            changedToolNames: [...changedTools].sort(compareStrings),
          });
        }
      }
      // A node reading ctx.rate at another rate cannot reuse the
      // previous result, however equal its params and hashes look;
      // ratios compare normalized, so 60/2 still matches 30/1.
      if (options.rate !== undefined && previousSnapshot.rate !== undefined) {
        const previousRate = normalizeRate(previousSnapshot.rate);
        const currentRate = normalizeRate(options.rate);
        if (previousRate.num !== currentRate.num || previousRate.den !== currentRate.den) {
          reasons.push({ kind: 'rate-changed', previousRate, currentRate });
        }
      }
      const previousParamHashes = previousSnapshot.paramFileHashes ?? {};
      const changedParamPaths = paramPaths.filter(
        (paramPath) =>
          currentParamHashes[paramPath] !== undefined &&
          currentParamHashes[paramPath] !== previousParamHashes[paramPath],
      );
      if (changedParamPaths.length > 0) {
        reasons.push({ kind: 'param-files-changed', paramPaths: changedParamPaths });
      }
    }
    const willRunAncestorIds = requiredAdjacencyList(predecessorsByNode, nodeId).filter(
      (predecessorNodeId) => decisionByNodeId.get(predecessorNodeId) === 'will-run',
    );
    if (willRunAncestorIds.length > 0) {
      reasons.push({ kind: 'ancestor-will-run', ancestorNodeIds: willRunAncestorIds });
    }

    // Input hashes hash in alphabetical port order, matching how a
    // snapshot key is rebuilt, so an unchanged node reproduces its
    // previous key exactly. A missing hash means an ancestor will
    // produce it, and the honest key is then the previous one.
    // Wired optional ports hash too: adding a matte input must
    // change the grade node's key, omitting it must not.
    const sortedPortNames = [...currentPortNames].sort(compareStrings);
    const currentInputHashList: PortInputHash[] = [];
    let allInputHashesKnown = true;
    for (const portName of sortedPortNames) {
      const portHash = currentHashes[portName];
      if (portHash === undefined) {
        allInputHashesKnown = false;
      } else {
        currentInputHashList.push({ portName, sha256: portHash });
      }
    }
    // Extra hashes join after the port hashes, matching the executor.
    const extraInputHashList = options.extraCacheInputHashes?.[nodeId] ?? [];
    const keyRate = options.rate ?? previousSnapshot?.rate;
    const allParamFileHashesKnown = paramPaths.every(
      (paramPath) => currentParamHashes[paramPath] !== undefined,
    );
    const computedCacheKey =
      allInputHashesKnown && (paramPaths.length === 0 || allParamFileHashesKnown)
        ? cacheKey({
            kind: spec.kind,
            kindVersion: kindDefinition.version,
            params: spec.params,
            inputs: currentInputHashList,
            ...(extraInputHashList.length === 0 ? {} : { extraInputs: [...extraInputHashList] }),
            tools: options.tools ?? previousSnapshot?.tools ?? {},
            ...(keyRate === undefined ? {} : { rate: keyRate }),
            ...(paramPaths.length === 0
              ? {}
              : {
                  paramFiles: paramPaths.map((paramPath) => ({
                    path: paramPath,
                    sha256: currentParamHashes[paramPath] ?? '',
                  })),
                }),
          })
        : undefined;

    const decision: PlanNodeExplanation['decision'] = reasons.length > 0 ? 'will-run' : 'cached';
    let nodeCacheKey: string;
    if (decision === 'cached') {
      nodeCacheKey = computedCacheKey ?? previousSnapshot?.cacheKey ?? '';
      reasons.push({ kind: 'unchanged', cacheKey: nodeCacheKey });
    } else {
      nodeCacheKey = computedCacheKey ?? previousSnapshot?.cacheKey ?? '';
    }
    const message =
      decision === 'cached'
        ? `Node "${nodeId}" is cached because nothing it depends on changed.`
        : `Node "${nodeId}" will run because ${reasons.map(reasonClause).join('; ')}.`;
    decisionByNodeId.set(nodeId, decision);
    explanations.push({
      nodeId,
      kind: spec.kind,
      decision,
      cacheKey: nodeCacheKey,
      reasons,
      message,
    });
  }
  return explanations;
}
