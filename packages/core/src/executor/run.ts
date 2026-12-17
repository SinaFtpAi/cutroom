import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { IssueEvent } from '@cutwright/schema';

import { ContentStore, normalizeRate } from '../cache.js';
import { CutwrightError, finding } from '../findings.js';
import type { Finding } from '../findings.js';
import {
  outputAssetKey,
  safeFilesystemName,
  topologicalOrder,
  unknownNodeKindError,
} from '../graph.js';
import type { AnyNodeKind, Asset, Logger, NodeSpec, Plan } from '../graph.js';
import { issueEventInputForFinding, makeIssueEvent } from '../issues/events.js';
import type { IssueRecordInput } from '../issues/events.js';
import { FileLocks } from '../locks.js';
import type { LockHandle, Locks } from '../locks.js';
import { RUNSTATE_CORRUPT_CODE, loadRunState, saveRunState } from '../runstate.js';
import type { NodeRunRecord, NodeStatus, RunState } from '../runstate.js';

import {
  computeNodeCacheKey as computeNodeCacheKeyCore,
  lookupCacheForNode as lookupCacheCore,
  validateResumedOutputs,
} from './cache-support.js';
import {
  cloneNodeRunRecord,
  containedJoin,
  executorArgumentError,
  hashFile,
  interruptedError,
  isPathInsideDirectory,
  nodeFailedError,
  outputFieldsFromAssets,
  paramsInvalidError,
  pathIsFile,
  readGateChoicesText,
  requiredMapValue,
  sleep,
} from './helpers.js';
import { publishOutputs } from './publish.js';
import { RESOURCE_POLL_INTERVAL_MS, RUN_ID_PATTERN } from './types.js';
import type { ExecutePlanOptions, RunOutcome } from './types.js';

/**
 * Runs a plan's nodes respecting jobs, resource guards, the cache and
 * the persisted run state.
 *
 * Scheduling is topological: a node starts once its predecessors are
 * done, re-used from the previous state, or served from the cache, and
 * at most `jobs` nodes run at once. Inside that limit the declared
 * resources throttle further: the memory budget is summed across
 * running nodes, at most one 4K decoder runs at a time, and heavy and
 * GPU nodes take their section 9 file locks for the duration of their
 * work. Outputs are written to a per-node temporary directory, hashed
 * into the content store when one is configured, and only then renamed
 * onto their published names in the work folder, so an interrupted node
 * never leaves a partial file under a final name. Every state
 * transition is persisted atomically before the run moves on. When the
 * caller's signal fires, running nodes abort and reset to `pending`,
 * finished nodes stay `done`, and the run throws CR-E4306; the next run
 * under the same run id resumes from there. A human-gate node that
 * becomes ready stops the run instead: it is marked `waiting-human`,
 * nothing behind it starts, and the outcome exits 3.
 *
 * This function is long because the scheduler, the resource guards and
 * the per-node publish transaction share one run's counters and state;
 * splitting them across a class would hide that sharing, not remove it.
 *
 * @param plan - Plan to run, in any node order.
 * @param options - Run options.
 * @returns The run outcome: finished (exitCode 0) or waiting on a human
 *   gate (exitCode 3).
 * @throws {CutwrightError} CR-E4305 for an invalid jobs count, memory
 *   budget or run id, or an input asset nobody supplied; CR-E4301 when
 *   the edit run lock is held by a live process; CR-E4302 for a corrupt
 *   persisted state; CR-E4303 for a state or lock filesystem failure;
 *   CR-E4304 (or the node's own finding) when a node fails; CR-E4306
 *   when the run signal interrupts the run; CR-E4401 for an unregistered
 *   kind; CR-E4202 or CR-E4203 for a malformed plan.
 */
export async function executePlan(plan: Plan, options: ExecutePlanOptions): Promise<RunOutcome> {
  // Validate arguments before touching any lock or state file, so a bad
  // call fails at once and never holds the edit lock while failing.
  if (!Number.isInteger(options.jobs) || options.jobs < 1) {
    throw executorArgumentError(
      `Jobs must be a whole number of at least 1; got ${String(options.jobs)}.`,
      { jobs: options.jobs },
    );
  }
  if (!Number.isFinite(options.memoryBudgetMb) || options.memoryBudgetMb <= 0) {
    throw executorArgumentError(
      `Memory budget must be a positive number of megabytes; got ${String(options.memoryBudgetMb)}.`,
      { memoryBudgetMb: options.memoryBudgetMb },
    );
  }
  const runId = options.runId ?? `run-${randomUUID()}`;
  if (!RUN_ID_PATTERN.test(runId)) {
    throw executorArgumentError(`Run id "${runId}" is not a safe directory name.`, { runId });
  }
  // The rate joins every cache key in normalized form; a malformed
  // one fails here, before any lock, instead of mid-run.
  const normalizedRate = normalizeRate(options.rate);
  const knownKindNames = options.registry.list().map((kind) => kind.kind);
  const specById = new Map<string, NodeSpec<unknown>>();
  const kindById = new Map<string, AnyNodeKind>();
  const parsedParamsById = new Map<string, unknown>();
  for (const spec of plan.nodes) {
    const kindDefinition = options.registry.get(spec.kind);
    if (kindDefinition === undefined) {
      throw unknownNodeKindError(spec.kind, knownKindNames, spec.id);
    }
    // Parse every selected node's params against its kind's registered
    // schema before any lock or work (R5b P1 major 5): the parsed
    // values (defaults applied) are what hashing and execution share.
    const parsedParams = kindDefinition.params.safeParse(spec.params);
    if (!parsedParams.success) {
      throw paramsInvalidError(
        spec.id,
        parsedParams.error.issues.map(
          (issue) => `${issue.path.join('.') === '' ? '$' : issue.path.join('.')} (${issue.code})`,
        ),
      );
    }
    parsedParamsById.set(spec.id, parsedParams.data);
    if (kindDefinition.resources.memoryMb > options.memoryBudgetMb) {
      throw executorArgumentError(
        `Node "${spec.id}" declares ${String(kindDefinition.resources.memoryMb)} MB ` +
          `but the memory budget is ${String(options.memoryBudgetMb)} MB.`,
        {
          node: spec.id,
          memoryMb: kindDefinition.resources.memoryMb,
          memoryBudgetMb: options.memoryBudgetMb,
        },
      );
    }
    specById.set(spec.id, spec);
    kindById.set(spec.id, kindDefinition);
  }
  const orderedNodeIds = topologicalOrder(plan);
  const predecessorsById = new Map<string, string[]>();
  for (const nodeId of orderedNodeIds) {
    predecessorsById.set(nodeId, []);
  }
  for (const [fromNodeId, toNodeId] of plan.edges) {
    requiredMapValue(predecessorsById, toNodeId).push(fromNodeId);
  }

  // One controller couples the caller's signal with a sibling failure:
  // nodes always see this signal, so either cause stops the run the
  // same way, and the listeners and state handling below stay singular.
  const controller = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = (): void => {
    controller.abort(externalSignal?.reason);
  };
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  if (controller.signal.aborted && externalSignal !== undefined) {
    externalSignal.removeEventListener('abort', onExternalAbort);
    throw interruptedError(externalSignal);
  }

  const collectedFindings: Finding[] = [];

  /**
   * Records one issue event through the caller's sink, when one was
   * supplied. Issue capture is best-effort telemetry about the run:
   * a sink that cannot write (a full disk, a lock it cannot take)
   * must never mask the run's own outcome, so a failed record is
   * dropped here instead of failing the run that already decided it.
   *
   * @param input - Event fields for this failure.
   */
  const recordIssueEvent = async (input: IssueRecordInput): Promise<void> => {
    if (options.issueSink === undefined) {
      return;
    }
    try {
      const issueEvent: IssueEvent = makeIssueEvent(input);
      await options.issueSink.record(issueEvent);
    } catch {
      // Dropped on purpose, for the reason above: the run outcome
      // (success, gate, or the node's own failure) already carries
      // everything the user acts on.
    }
  };
  const locks: Locks =
    options.locks ??
    new FileLocks({
      onStaleLock: (staleFinding) => {
        collectedFindings.push(staleFinding);
      },
    });
  const contentStore =
    options.cacheRootDir === undefined ? undefined : new ContentStore(options.cacheRootDir);
  const forcedNodeIds = new Set<string>(options.forcedNodeIds ?? []);
  const now = options.now ?? ((): string => new Date().toISOString());

  let runLockHandle: LockHandle | undefined;
  try {
    runLockHandle = await locks.acquireRunLock(options.editDir, controller.signal);

    const loadedState = options.previousState ?? (await loadRunState(options.editDir, runId));
    // An explicitly passed previous state naming a node outside the
    // plan is corrupt (the caller handed us the wrong run's state).
    // Records loaded from disk for nodes outside this (possibly
    // selected) plan are instead dropped: `--until`/`--from`
    // selections legitimately run a slice of a plan a previous run
    // recorded whole, and the cache-key comparison below is what
    // protects reuse correctness there.
    if (
      options.previousState !== undefined &&
      loadedState !== null &&
      options.preservePreviousRecords !== true
    ) {
      for (const loadedNodeId of Object.keys(loadedState.nodes)) {
        if (!specById.has(loadedNodeId)) {
          throw new CutwrightError(
            finding(RUNSTATE_CORRUPT_CODE, {
              message: `The run state names node "${loadedNodeId}", which the plan does not contain.`,
              data: { node: loadedNodeId },
              location: { node: loadedNodeId },
            }),
          );
        }
      }
    }

    const state: RunState = { nodes: {} };
    // Preserved records for nodes outside this plan ride along in the
    // persisted state, so a slice run never erases ancestors a later
    // resume still needs (the scheduler below only walks plan nodes).
    if (options.preservePreviousRecords === true && loadedState !== null) {
      for (const [preservedNodeId, preservedRecord] of Object.entries(loadedState.nodes)) {
        if (!specById.has(preservedNodeId)) {
          state.nodes[preservedNodeId] = cloneNodeRunRecord(preservedRecord);
        }
      }
    }
    const assetsByKey = new Map<string, Asset>();
    for (const suppliedAsset of Object.values(options.inputAssets ?? {})) {
      assetsByKey.set(suppliedAsset.key, suppliedAsset);
    }
    const completedNodeIds = new Set<string>();

    // Every node starts pending here. Nodes recorded done by an
    // earlier run are validated against current inputs below, in
    // dependency order, and only then marked complete (R5b P1
    // blocker 1): a done record alone never reuses stale bytes.
    for (const nodeId of orderedNodeIds) {
      state.nodes[nodeId] = { status: 'pending' };
    }

    // State saves are serialized through one chain: parallel node
    // completions enqueue whole-state writes one at a time, so the fixed
    // `state.json.tmp` name never collides between two transitions.
    let saveChain: Promise<void> = Promise.resolve();
    const persistState = (): Promise<void> => {
      const operation = saveChain.then(async (): Promise<void> => {
        await saveRunState(options.editDir, runId, state);
      });
      saveChain = operation.catch((): void => undefined);
      return operation;
    };

    /**
     * Records one node's transition and persists it before returning, so
     * the file on disk always trails the in-memory state by at most the
     * transition in flight.
     */
    const transition = async (
      nodeId: string,
      status: NodeStatus,
      fields: {
        cacheKey?: string;
        outputHashes?: Record<string, string>;
        outputPaths?: Record<string, string>;
        outputBytes?: Record<string, number>;
        findings?: readonly Finding[];
      } = {},
    ): Promise<void> => {
      const record: NodeRunRecord = { status, updatedAt: now() };
      if (fields.cacheKey !== undefined) {
        record.cacheKey = fields.cacheKey;
      }
      if (fields.outputHashes !== undefined) {
        record.outputHashes = { ...fields.outputHashes };
      }
      if (fields.outputPaths !== undefined) {
        record.outputPaths = { ...fields.outputPaths };
      }
      if (fields.outputBytes !== undefined) {
        record.outputBytes = { ...fields.outputBytes };
      }
      if (fields.findings !== undefined && fields.findings.length > 0) {
        record.findings = fields.findings.map((item) => ({ ...item }));
      }
      state.nodes[nodeId] = record;
      await persistState();
    };

    // Resource semaphores. Acquisition order is fixed (memory, then the
    // 4K decoder slot, then heavy, then GPU) for every node, so waiters
    // can never form a cycle: whoever holds a later resource is already
    // executing and will release everything in turn.
    let memoryUsedMb = 0;
    let decoderActive = false;
    const acquireMemory = async (memoryMb: number): Promise<void> => {
      while (memoryUsedMb + memoryMb > options.memoryBudgetMb) {
        if (controller.signal.aborted) {
          throw new Error('run aborted while waiting for the memory budget');
        }
        await sleep(RESOURCE_POLL_INTERVAL_MS);
      }
      memoryUsedMb += memoryMb;
    };
    const acquireDecoder = async (): Promise<void> => {
      while (decoderActive) {
        if (controller.signal.aborted) {
          throw new Error('run aborted while waiting for a 4K decoder');
        }
        await sleep(RESOURCE_POLL_INTERVAL_MS);
      }
      decoderActive = true;
    };

    /**
     * Resolves one node's input assets by port name, failing the node
     * when the plan wires a port to an asset neither an earlier node
     * produced nor the caller supplied.
     */
    const resolveInputs = (
      spec: NodeSpec<unknown>,
      kindDefinition: AnyNodeKind,
    ): Record<string, Asset> => {
      const inputs: Record<string, Asset> = {};
      // Required ports first; optional ports (the grade node's
      // matte) resolve only when the plan wires them, so an unwired
      // optional input is absent from the context, not an error.
      const requiredPorts = Object.keys(kindDefinition.inputs);
      const wiredOptionalPorts = Object.keys(kindDefinition.optionalInputs ?? {}).filter(
        (portName) => portName in spec.inputs,
      );
      for (const portName of [...requiredPorts, ...wiredOptionalPorts]) {
        const assetKey = spec.inputs[portName];
        if (assetKey === undefined) {
          throw executorArgumentError(`Node "${spec.id}" does not wire its input "${portName}".`, {
            node: spec.id,
            port: portName,
          });
        }
        const asset = assetsByKey.get(assetKey);
        if (asset === undefined) {
          throw executorArgumentError(
            `No asset was supplied for input "${portName}" (${assetKey}) of node "${spec.id}".`,
            { node: spec.id, port: portName, assetKey },
          );
        }
        inputs[portName] = asset;
      }
      return inputs;
    };

    /**
     * Computes one node's current cache key from its parsed params,
     * inputs and the shared execution options.
     */
    const computeNodeCacheKey = async (
      spec: NodeSpec<unknown>,
      kindDefinition: AnyNodeKind,
      inputs: Record<string, Asset>,
    ): Promise<string> =>
      computeNodeCacheKeyCore(
        spec,
        kindDefinition,
        inputs,
        requiredMapValue(parsedParamsById, spec.id),
        {
          tools: options.tools ?? {},
          normalizedRate,
          signal: controller.signal,
        },
      );

    /**
     * Validates nodes an earlier run recorded done, reusing a record
     * only when its cache key and outputs still match current inputs.
     */
    const tryReuseResumedNode = async (nodeId: string): Promise<boolean> => {
      const spec = requiredMapValue(specById, nodeId);
      const kindDefinition = requiredMapValue(kindById, nodeId);
      const previousRecord = loadedState?.nodes[nodeId];
      const reused = await validateResumedOutputs(nodeId, spec, kindDefinition, previousRecord, {
        forcedNodeIds,
        noCache: options.noCache === true,
        workDir: options.workDir,
        contentStore,
        signal: controller.signal,
        resolveInputs,
        computeCacheKey: computeNodeCacheKey,
      });
      if (reused === null) {
        return false;
      }
      state.nodes[nodeId] = cloneNodeRunRecord(reused.previousRecord);
      for (const replayedFinding of reused.previousRecord.findings ?? []) {
        collectedFindings.push({ ...replayedFinding });
      }
      for (const asset of Object.values(reused.verifiedAssets)) {
        assetsByKey.set(asset.key, asset);
      }
      completedNodeIds.add(nodeId);
      return true;
    };

    /**
     * Validates every resumable node up front in dependency order.
     * A node whose predecessor is itself awaiting a rerun cannot be
     * judged yet, so the scheduler retries it through
     * {@link tryReuseResumedNode} once its predecessors complete: a
     * rerun that reproduces the same bytes leaves the downstream
     * record valid, a changed output invalidates it for real.
     */
    const validateResumedNodes = async (): Promise<void> => {
      for (const nodeId of orderedNodeIds) {
        await tryReuseResumedNode(nodeId);
      }
    };
    await validateResumedNodes();
    await persistState();

    /**
     * Serves one node from the content store when its cache key has a
     * stored action, materializing each blob onto the node's published
     * path so consumers read the same file an executed run would leave.
     */
    const lookupCache = async (
      spec: NodeSpec<unknown>,
      kindDefinition: AnyNodeKind,
      nodeCacheKey: string,
    ): Promise<{ assets: Record<string, Asset>; findings: Finding[] } | null> =>
      lookupCacheCore(spec, kindDefinition, nodeCacheKey, {
        contentStore,
        noCache: options.noCache === true,
        forcedNodeIds,
        workDir: options.workDir,
        signal: controller.signal,
      });

    // The first failure lives in a holder object because node tasks
    // (closures) are the ones that set it: a plain let would keep its
    // initial null type in the scheduler's flow analysis.
    const firstFailureHolder: { value: CutwrightError | null } = { value: null };
    const settledNodeIds = new Set<string>();

    /**
     * Executes one node as a transaction: cache lookup, resource
     * acquisition, execution into a private temporary folder, publish,
     * state transition. The catch classifies by signal state first (an
     * interrupted node resets to pending for the resume), then records
     * the first real failure and aborts siblings through the shared
     * controller; resources release in reverse acquisition order either
     * way. This is one long function because the acquisition flags, the
     * temporary folder and the state record are one node's transaction.
     */
    const executeNode = async (nodeId: string): Promise<void> => {
      const spec = requiredMapValue(specById, nodeId);
      const kindDefinition = requiredMapValue(kindById, nodeId);
      let nodeCacheKey = '';
      let temporaryDir: string | undefined;
      let lastFrameProgress: { framesDone: number; framesTotal: number } | undefined;
      let memoryAcquired = false;
      let decoderAcquired = false;
      let heavyHandle: LockHandle | undefined;
      let gpuHandle: LockHandle | undefined;
      try {
        const inputs = resolveInputs(spec, kindDefinition);
        // The shared key calculation hashes the parsed params, input
        // and extra hashes, any gate file, param-referenced file
        // hashes, and the normalized rate, matching resume validation
        // and explainPlan, so a node an explanation called cached
        // computes the same key here.
        nodeCacheKey = await computeNodeCacheKey(spec, kindDefinition, inputs);

        const cachedResult = await lookupCache(spec, kindDefinition, nodeCacheKey);
        if (cachedResult !== null) {
          const cachedAssets = cachedResult.assets;
          // Replay the cached execution's findings into this run and
          // persist them on the record, so a cache hit fails exactly
          // like the execution it replaces (fix round, finding 1).
          for (const cachedFinding of cachedResult.findings) {
            collectedFindings.push(cachedFinding);
          }
          await transition(nodeId, 'done', {
            cacheKey: nodeCacheKey,
            findings: cachedResult.findings,
            ...outputFieldsFromAssets(cachedAssets),
          });
          for (const asset of Object.values(cachedAssets)) {
            assetsByKey.set(asset.key, asset);
          }
          completedNodeIds.add(nodeId);
          return;
        }

        await acquireMemory(kindDefinition.resources.memoryMb);
        memoryAcquired = true;
        if ((kindDefinition.resources.decoders4k ?? 0) > 0) {
          await acquireDecoder();
          decoderAcquired = true;
        }
        if (kindDefinition.resources.heavy === true) {
          heavyHandle = await locks.acquireHeavy(controller.signal);
        }
        if (kindDefinition.resources.gpu !== undefined) {
          gpuHandle = await locks.acquireGpu(controller.signal);
        }

        await transition(nodeId, 'running', { cacheKey: nodeCacheKey });
        options.progress?.emit({ type: 'node-start', nodeId });

        const observeFrameProgress = (meta: Record<string, unknown> | undefined): void => {
          if (typeof meta?.framesDone === 'number' && typeof meta.framesTotal === 'number') {
            lastFrameProgress = { framesDone: meta.framesDone, framesTotal: meta.framesTotal };
            options.progress?.emit({
              type: 'node-progress',
              nodeId,
              framesDone: meta.framesDone,
              framesTotal: meta.framesTotal,
            });
          }
        };
        const nodeLogger: Logger = {
          debug: (message, meta) => {
            observeFrameProgress(meta);
            options.log.debug(message, meta);
          },
          info: (message, meta) => {
            observeFrameProgress(meta);
            options.log.info(message, meta);
          },
          warn: (message, meta) => {
            observeFrameProgress(meta);
            options.log.warn(message, meta);
          },
          error: (message, meta) => {
            observeFrameProgress(meta);
            options.log.error(message, meta);
          },
        };

        // A generated temporary directory, never one named from the
        // node id: recursive cleanup of this folder can then never
        // escape the work folder, whatever the node id contains
        // (R5b P1 blocker 3).
        await mkdir(join(options.workDir, '.tmp'), { recursive: true });
        temporaryDir = await mkdtemp(join(options.workDir, '.tmp', 'node-'));
        if (!isPathInsideDirectory(temporaryDir, options.workDir)) {
          throw nodeFailedError(
            nodeId,
            new Error(`temporary directory for node "${nodeId}" escaped the work folder`),
          );
        }
        // Findings raised by this execution collect in their own list
        // (and in the run-wide list), so they persist on this node's
        // record and cache entry even when sibling nodes run in
        // parallel (fix round, finding 1).
        const nodeFindings: Finding[] = [];
        // A human gate with a valid saved choices document produces
        // its approved words here, through the same staging and
        // publish transaction as any executed node; the kind's own
        // execute never runs for a gate whose choices validate (the
        // planned picks kind refuses, and a real picks implementation
        // lands in P4). A gate satisfied through a hook file instead
        // of a choices document falls through to its own execute.
        const gateChoicesText =
          kindDefinition.humanGate === true ? await readGateChoicesText(spec) : undefined;
        const result =
          gateChoicesText !== undefined
            ? await (async (): Promise<Record<string, Asset>> => {
                const gateAssets: Record<string, Asset> = {};
                for (const [portName, portType] of Object.entries(kindDefinition.outputs)) {
                  const gateOutputPath = containedJoin(
                    temporaryDir,
                    `${safeFilesystemName(portName)}.json`,
                  );
                  await writeFile(gateOutputPath, gateChoicesText, 'utf8');
                  const hashedGateOutput = await hashFile(gateOutputPath, controller.signal);
                  gateAssets[portName] = {
                    key: outputAssetKey(nodeId, portName),
                    type: portType,
                    path: gateOutputPath,
                    sha256: hashedGateOutput.sha256,
                    bytes: hashedGateOutput.bytes,
                    producedBy: {
                      node: nodeId,
                      kind: spec.kind,
                      kindVersion: kindDefinition.version,
                      inputs: [...Object.values(spec.inputs)],
                    },
                  };
                }
                return gateAssets;
              })()
            : await kindDefinition.execute({
                params: requiredMapValue(parsedParamsById, nodeId),
                inputs,
                tmpDir: temporaryDir,
                outDir: options.workDir,
                rate: options.rate,
                log: nodeLogger,
                signal: controller.signal,
                findings: {
                  add: (nodeFinding: Finding): void => {
                    nodeFindings.push(nodeFinding);
                    collectedFindings.push(nodeFinding);
                  },
                },
                locks,
              });
        const publishedAssets = await publishOutputs(
          spec,
          kindDefinition,
          result,
          temporaryDir,
          nodeCacheKey,
          nodeFindings,
          {
            workDir: options.workDir,
            contentStore,
            signal: controller.signal,
          },
        );
        await rm(temporaryDir, { recursive: true, force: true });
        await transition(nodeId, 'done', {
          cacheKey: nodeCacheKey,
          findings: nodeFindings,
          ...outputFieldsFromAssets(publishedAssets),
        });
        for (const asset of Object.values(publishedAssets)) {
          assetsByKey.set(asset.key, asset);
        }
        completedNodeIds.add(nodeId);
        options.progress?.emit({
          type: 'node-end',
          nodeId,
          ...(lastFrameProgress === undefined
            ? {}
            : {
                framesDone: lastFrameProgress.framesDone,
                framesTotal: lastFrameProgress.framesTotal,
              }),
        });
      } catch (error) {
        if (temporaryDir !== undefined) {
          await rm(temporaryDir, { recursive: true, force: true }).catch(() => undefined);
        }
        const recordedCacheKey = nodeCacheKey === '' ? {} : { cacheKey: nodeCacheKey };
        if (controller.signal.aborted) {
          // Interrupted (by the caller or by a sibling's failure): the
          // node never finished, so it resets to pending for the resume
          // and its temporary outputs are already removed above.
          try {
            await transition(nodeId, 'pending', recordedCacheKey);
          } catch {
            // The outcome (interruption or the sibling failure) is
            // already decided; a failed save leaves the last persisted
            // state for the next run to reload and re-derive from.
          }
        } else {
          const failure = error instanceof CutwrightError ? error : nodeFailedError(nodeId, error);
          firstFailureHolder.value ??= failure;
          controller.abort(failure);
          try {
            await transition(nodeId, 'failed', recordedCacheKey);
          } catch {
            // As above: the failure being reported matters more than
            // persisting its record when the disk itself is failing.
          }
          // One issue event per failed node (task P7.09 step 4): the
          // failure finding carries the code, and the spec and kind
          // known here supply the fingerprint's node identity.
          await recordIssueEvent(
            issueEventInputForFinding(failure.finding, {
              source: 'run',
              kind: 'crash',
              nodeKind: spec.kind,
              nodeVersion: kindDefinition.version,
              ...(options.presetFamily === undefined ? {} : { presetFamily: options.presetFamily }),
              edit: options.editDir,
              run: runId,
            }),
          );
        }
      } finally {
        if (gpuHandle !== undefined) {
          await gpuHandle.release().catch(() => undefined);
        }
        if (heavyHandle !== undefined) {
          await heavyHandle.release().catch(() => undefined);
        }
        if (decoderAcquired) {
          decoderActive = false;
        }
        if (memoryAcquired) {
          memoryUsedMb -= kindDefinition.resources.memoryMb;
        }
        settledNodeIds.add(nodeId);
      }
    };

    const buildOutcome = (exitCode: 0 | 3, waitingNodeId?: string): RunOutcome => {
      const clonedNodes: Record<string, NodeRunRecord> = {};
      for (const [nodeId, record] of Object.entries(state.nodes)) {
        clonedNodes[nodeId] = cloneNodeRunRecord(record);
      }
      return {
        exitCode,
        ...(waitingNodeId === undefined ? {} : { waitingNodeId }),
        state: { nodes: clonedNodes },
        assets: Object.fromEntries(assetsByKey),
        findings: [...collectedFindings],
      };
    };

    const runningNodeTasks = new Map<string, Promise<void>>();
    let waitingNodeId: string | null = null;
    let stopStarting = false;
    for (;;) {
      if (!stopStarting && firstFailureHolder.value === null && !controller.signal.aborted) {
        for (const nodeId of orderedNodeIds) {
          if (completedNodeIds.has(nodeId) || runningNodeTasks.has(nodeId)) {
            continue;
          }
          const predecessorIds = requiredMapValue(predecessorsById, nodeId);
          if (!predecessorIds.every((predecessorId) => completedNodeIds.has(predecessorId))) {
            continue;
          }
          const kindDefinition = requiredMapValue(kindById, nodeId);
          // A node left pending only because a predecessor had to
          // rerun gets its resumed record rejudged now that the
          // predecessor's outputs exist: unchanged bytes reuse the
          // record, changed bytes fall through to execution.
          if (await tryReuseResumedNode(nodeId)) {
            continue;
          }
          if (kindDefinition.humanGate === true) {
            // The gate stops the run only while unsatisfied: a hook
            // file appearing (R5b P1 major 6), or a saved choices
            // document that exists and validates as approved words
            // (the picks gate). Once satisfied the gate node executes
            // and its dependents follow; until then the run waits
            // here (exit 3) and nothing downstream starts.
            const gateSpec = requiredMapValue(specById, nodeId);
            const parsedGateParams = requiredMapValue(parsedParamsById, nodeId);
            const hookedGatePath =
              kindDefinition.humanGateFile === undefined
                ? undefined
                : kindDefinition.humanGateFile(parsedGateParams);
            const gateSatisfied =
              (typeof hookedGatePath === 'string' &&
                hookedGatePath !== '' &&
                (await pathIsFile(hookedGatePath))) ||
              (await readGateChoicesText(gateSpec)) !== undefined;
            if (!gateSatisfied) {
              await transition(nodeId, 'waiting-human');
              waitingNodeId = nodeId;
              stopStarting = true;
              break;
            }
          }
          if (runningNodeTasks.size >= options.jobs) {
            break;
          }
          runningNodeTasks.set(nodeId, executeNode(nodeId));
        }
      }
      if (runningNodeTasks.size === 0) {
        if (
          waitingNodeId !== null ||
          firstFailureHolder.value !== null ||
          controller.signal.aborted ||
          completedNodeIds.size === orderedNodeIds.length
        ) {
          break;
        }
        // Unreachable behind a validated topological order (an incomplete
        // predecessor is running, failed, or the gate above), but the
        // scheduler must fail loudly instead of spinning if that changes.
        const incompleteNodeId = orderedNodeIds.find(
          (candidateNodeId) => !completedNodeIds.has(candidateNodeId),
        );
        throw nodeFailedError(incompleteNodeId ?? orderedNodeIds[0] ?? 'unknown');
      }
      await Promise.race(runningNodeTasks.values());
      for (const runningNodeId of [...runningNodeTasks.keys()]) {
        if (settledNodeIds.has(runningNodeId)) {
          runningNodeTasks.delete(runningNodeId);
        }
      }
    }

    if (firstFailureHolder.value !== null) {
      throw firstFailureHolder.value;
    }
    if (externalSignal?.aborted === true) {
      throw interruptedError(externalSignal);
    }
    if (waitingNodeId === null) {
      // A finished run that collected error findings (a QA node that
      // shipped its report, for example) records one issue event per
      // finding code (task P7.09 step 4). A thrown node failure
      // already recorded its crash event above, and an interrupted
      // or gate-stopped run recorded nothing: neither ended with
      // findings to group. The node kind for a finding comes from
      // the node its location names, when the plan still knows it.
      const errorFindings = collectedFindings.filter((item) => item.severity === 'error');
      const recordedCodes = new Set<string>();
      for (const errorFinding of errorFindings) {
        if (recordedCodes.has(errorFinding.code)) {
          continue;
        }
        recordedCodes.add(errorFinding.code);
        const originNodeId = errorFinding.location?.node;
        const originSpec = originNodeId === undefined ? undefined : specById.get(originNodeId);
        const originKind = originSpec === undefined ? undefined : kindById.get(originSpec.id);
        await recordIssueEvent(
          issueEventInputForFinding(errorFinding, {
            source: 'run',
            kind: 'wrong',
            ...(originSpec === undefined || originKind === undefined
              ? {}
              : { nodeKind: originSpec.kind, nodeVersion: originKind.version }),
            ...(options.presetFamily === undefined ? {} : { presetFamily: options.presetFamily }),
            edit: options.editDir,
            run: runId,
          }),
        );
      }
    }
    if (waitingNodeId !== null) {
      return buildOutcome(3, waitingNodeId);
    }
    return buildOutcome(0);
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort);
    if (runLockHandle !== undefined) {
      await runLockHandle.release().catch(() => undefined);
    }
  }
}
