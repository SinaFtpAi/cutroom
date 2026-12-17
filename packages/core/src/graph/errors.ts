import { suggest } from '@cutwright/schema';

import { CutwrightError, finding } from '../findings.js';

import {
  GRAPH_CYCLE_CODE,
  GRAPH_KIND_NOT_IMPLEMENTED_CODE,
  GRAPH_PLAN_INVALID_CODE,
  GRAPH_PORT_MISMATCH_CODE,
  GRAPH_TARGET_INVALID_CODE,
} from './types.js';
import type { AnyNodeKind, PortType } from './types.js';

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
export function compareStrings(first: string, second: string): number {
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
export function compareEdges(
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
export function requiredAdjacencyList<AdjacencyList extends readonly string[]>(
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
export function requiredMapValue<T>(valuesByKey: ReadonlyMap<string, T>, key: string): T {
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
export function graphPlanInvalidError(
  message: string,
  hint: string,
  data: Record<string, unknown>,
  nodeId?: string,
): CutwrightError {
  return new CutwrightError(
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
export function graphTargetInvalidError(
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(finding(GRAPH_TARGET_INVALID_CODE, { message, hint, data }));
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
): CutwrightError {
  const suggestions = suggest(kindName, knownKinds);
  const suggestion = suggestions[0];
  return new CutwrightError(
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
export function unknownNodeError(
  nodeId: string,
  knownNodeIds: readonly string[],
  origin: string,
): CutwrightError {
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
export function portMismatchError(
  nodeId: string,
  portName: string,
  expectedType: PortType,
  gotType: PortType,
  assetKey: string,
): CutwrightError {
  return new CutwrightError(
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
export function graphCycleError(cyclePath: readonly string[]): CutwrightError {
  return new CutwrightError(
    finding(GRAPH_CYCLE_CODE, {
      message: `Graph dependency cycle: ${cyclePath.join(' -> ')}.`,
      data: { cycle: [...cyclePath] },
    }),
  );
}
