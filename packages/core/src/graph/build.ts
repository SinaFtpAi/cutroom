import {
  compareEdges,
  compareStrings,
  graphCycleError,
  graphPlanInvalidError,
  outputAssetKey,
  overlappingOptionalInputPort,
  portMismatchError,
  requiredAdjacencyList,
  requiredMapValue,
  unknownNodeError,
  unknownNodeKindError,
} from './errors.js';
import type {
  AnyNodeKind,
  BuildPlanOptions,
  ExternalAsset,
  NodeKindLookup,
  NodeSpec,
  Plan,
  PortType,
} from './types.js';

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
export function findCycle(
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
 * @throws {CutwrightError} CR-E4203 when a node id repeats or an edge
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
 * @throws {CutwrightError} CR-E4201 on a port type mismatch, naming the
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
