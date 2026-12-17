import { cacheKey, normalizeRate } from '../cache.js';
import { canonicalJson } from '../canonical.js';

import {
  compareStrings,
  graphPlanInvalidError,
  overlappingOptionalInputPort,
  requiredAdjacencyList,
  requiredMapValue,
  unknownNodeError,
  unknownNodeKindError,
} from './errors.js';
import type {
  ExplainPlanOptions,
  Plan,
  PlanExplanationReason,
  PlanNodeExplanation,
  PortInputHash,
} from './types.js';

import { topologicalOrder } from './build.js';
import { planAdjacency } from './select.js';

/**
 * Lists the top-level param keys whose canonical JSON differs between
 * the previous snapshot and the current params, sorted. A non-object
 * params value that changed as a whole reports the root key `$`,
 * because there is no key to name.
 *
 * @param previousParams - Params the previous run used.
 * @param currentParams - Params in the current spec.
 * @returns Sorted changed keys, empty when the params are equal.
 * @throws {CutwrightError} CR-E4501 when either params value is not plain
 *   JSON data, propagated from canonical JSON.
 */
export function changedParamKeys(previousParams: unknown, currentParams: unknown): string[] {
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
export function reasonClause(reason: PlanExplanationReason): string {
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
 * no node, so `cutwright plan --explain` can answer before heavy work.
 *
 * @param plan - Plan to explain, in any node order.
 * @param options - Registry, previous snapshots and current hashes.
 * @returns One explanation per node, in topological order.
 * @throws {CutwrightError} CR-E4202 on a cyclic plan; CR-E4203 on a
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
