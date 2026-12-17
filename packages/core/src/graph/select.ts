import {
  compareEdges,
  compareStrings,
  graphTargetInvalidError,
  requiredAdjacencyList,
  requiredMapValue,
  unknownNodeError,
} from './errors.js';
import type { Plan, PlanSelection, PlanSelectionOptions } from './types.js';

import { topologicalOrder } from './build.js';

/**
 * Collects every node reachable from a start node along one adjacency
 * direction (predecessors for ancestors, successors for descendants).
 *
 * @param startNodeId - Node to start from; not included in the result.
 * @param adjacencyByNode - Adjacency lists keyed by node id.
 * @returns The reachable node ids, without the start node.
 */
export function reachableNodeIds(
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
export function planAdjacency(plan: Plan): {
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
 * @throws {CutwrightError} CR-E4202 on a cyclic plan; CR-E4203 on a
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
