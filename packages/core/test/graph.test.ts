import { describe, expect, it } from 'vitest';

import { z } from 'zod';

import type {
  ExternalAsset,
  NodeCacheSnapshot,
  NodeKind,
  NodeKindLookup,
  NodeSpec,
  Plan,
  PlanExplanationReason,
  PlanNodeExplanation,
  PortType,
} from '../src/index.js';
import {
  CutwrightError,
  NodeKindRegistry,
  buildPlan,
  cacheKey,
  explainPlan,
  outputAssetKey,
  safeFilesystemName,
  selectTargets,
  topologicalOrder,
} from '../src/index.js';

/** External source asset every sample plan starts from. */
const externalSource: ExternalAsset = {
  key: 'source-a',
  type: 'video',
  sha256: 'a'.repeat(64),
};

/** Content hashes an unchanged run would see, per node id and input port. */
const sampleInputHashes: Record<string, Record<string, string>> = {
  'ingest-a': { source: 'a'.repeat(64) },
  'transcribe-b': { video: 'b'.repeat(64) },
  'clean-c': { audio: 'c'.repeat(64) },
  'captions-d': { words: 'd'.repeat(64) },
  'mix-e': { audio: 'e'.repeat(64), words: 'd'.repeat(64) },
};

/**
 * Builds one fake node kind for graph tests: kinds only declare ports and
 * versions here, so execution always refuses and is never called.
 *
 * @param kind - Kind name to register.
 * @param inputs - Input port names and types the kind declares.
 * @param outputs - Output port names and types the kind declares.
 * @param options - Version and determinism overrides.
 * @returns The fake kind, typed as a kind with unknown params.
 */
function fakeNodeKind(
  kind: string,
  inputs: Record<string, PortType>,
  outputs: Record<string, PortType>,
  options: {
    version?: string;
    deterministic?: boolean;
    optionalInputs?: Record<string, PortType>;
  } = {},
): NodeKind<unknown, Record<string, PortType>> {
  return {
    kind,
    version: options.version ?? '1',
    params: z.unknown(),
    inputs,
    ...(options.optionalInputs === undefined ? {} : { optionalInputs: options.optionalInputs }),
    outputs,
    resources: { memoryMb: 256 },
    deterministic: options.deterministic ?? true,
    execute: () => Promise.reject(new Error(`fake kind ${kind} does not execute in graph tests`)),
  };
}

/**
 * Builds the registry of fake kinds the sample plan is written against.
 *
 * @param overrides - Per-kind version or determinism changes by kind name.
 * @returns A registry holding the five sample kinds.
 */
function fakeRegistry(
  overrides: Record<string, { version?: string; deterministic?: boolean }> = {},
): NodeKindRegistry {
  return new NodeKindRegistry([
    fakeNodeKind(
      'ingest',
      { source: 'video' },
      { video: 'video', audio: 'audio' },
      overrides.ingest,
    ),
    fakeNodeKind('transcribe', { video: 'video' }, { words: 'words' }, overrides.transcribe),
    fakeNodeKind('voice-clean', { audio: 'audio' }, { audio: 'audio' }, overrides['voice-clean']),
    fakeNodeKind('captions', { words: 'words' }, { captions: 'captions' }, overrides.captions),
    fakeNodeKind('mix', { audio: 'audio', words: 'words' }, { master: 'audio' }, overrides.mix),
  ]);
}

/**
 * The sample specs: ingest feeds transcribe and voice-clean, transcribe
 * also feeds captions, and mix joins the cleaned audio with the words.
 * Output assets are named with {@link outputAssetKey}, the convention
 * buildPlan builds edges from.
 *
 * @returns Fresh spec objects, so tests may mutate their own copies.
 */
function sampleSpecs(): NodeSpec<unknown>[] {
  return [
    {
      id: 'ingest-a',
      kind: 'ingest',
      params: { source: 'source-a' },
      inputs: { source: 'source-a' },
    },
    {
      id: 'transcribe-b',
      kind: 'transcribe',
      params: { model: 'whisper-large', language: 'fa' },
      inputs: { video: outputAssetKey('ingest-a', 'video') },
    },
    {
      id: 'clean-c',
      kind: 'voice-clean',
      params: { gainDb: -3 },
      inputs: { audio: outputAssetKey('ingest-a', 'audio') },
    },
    {
      id: 'captions-d',
      kind: 'captions',
      params: { style: 'band' },
      inputs: { words: outputAssetKey('transcribe-b', 'words') },
    },
    {
      id: 'mix-e',
      kind: 'mix',
      params: { loudnessLufs: -14 },
      inputs: {
        audio: outputAssetKey('clean-c', 'audio'),
        words: outputAssetKey('transcribe-b', 'words'),
      },
    },
  ];
}

/**
 * Builds the sample plan from fresh specs and the sample registry.
 *
 * @param specs - Specs to build from; defaults to the sample specs.
 * @param registry - Registry to build against; defaults to the fake one.
 * @returns The built plan.
 */
function samplePlan(
  specs: NodeSpec<unknown>[] = sampleSpecs(),
  registry: NodeKindRegistry = fakeRegistry(),
): Plan {
  return buildPlan(specs, registry, { externalAssets: [externalSource] });
}

/**
 * Runs a call expected to fail and returns the thrown {@link CutwrightError}.
 *
 * @param run - The call expected to throw.
 * @returns The caught error, typed for assertions on its finding.
 */
function catchCutwrightError(run: () => unknown): CutwrightError {
  let caughtError: unknown = null;
  try {
    run();
  } catch (error) {
    caughtError = error;
  }
  expect(caughtError).toBeInstanceOf(CutwrightError);
  if (!(caughtError instanceof CutwrightError)) {
    throw new Error('expected a CutwrightError');
  }
  return caughtError;
}

/**
 * Finds one node's explanation, failing the test when it is absent.
 *
 * @param explanations - Explanations returned by explainPlan.
 * @param nodeId - Node id to look up.
 * @returns The node's explanation.
 */
function explanationFor(explanations: PlanNodeExplanation[], nodeId: string): PlanNodeExplanation {
  const explanation = explanations.find((candidate) => candidate.nodeId === nodeId);
  expect(explanation, nodeId).toBeDefined();
  if (explanation === undefined) {
    throw new Error(`no explanation for ${nodeId}`);
  }
  return explanation;
}

/**
 * Builds the previous-run cache snapshots matching the sample specs and
 * the sample input hashes, as a finished run would have recorded them.
 *
 * @param specs - Specs the previous run used.
 * @param inputHashes - Input hashes the previous run used, per node.
 * @param kindVersions - Kind version per kind name the previous run used.
 * @param tools - Tool versions the previous run used.
 * @returns Snapshots keyed by node id.
 */
function previousSnapshots(
  specs: NodeSpec<unknown>[],
  inputHashes: Record<string, Record<string, string>>,
  kindVersions: Record<string, string> = {},
  tools: Record<string, string> = { ffmpeg: '7.0' },
): Record<string, NodeCacheSnapshot> {
  const snapshots: Record<string, NodeCacheSnapshot> = {};
  for (const spec of specs) {
    const nodeInputHashes = inputHashes[spec.id] ?? {};
    snapshots[spec.id] = {
      cacheKey: cacheKey({
        kind: spec.kind,
        kindVersion: kindVersions[spec.kind] ?? '1',
        params: spec.params,
        inputs: Object.keys(nodeInputHashes)
          .sort()
          .flatMap((portName) => {
            const portHash = nodeInputHashes[portName];
            return portHash === undefined ? [] : [{ portName, sha256: portHash }];
          }),
        tools,
      }),
      kindVersion: kindVersions[spec.kind] ?? '1',
      params: spec.params,
      inputHashes: { ...nodeInputHashes },
      tools: { ...tools },
    };
  }
  return snapshots;
}

/**
 * Copies the sample input hashes so a test can change one hash.
 *
 * @returns A fresh per-node hash map.
 */
function copySampleInputHashes(): Record<string, Record<string, string>> {
  const copy: Record<string, Record<string, string>> = {};
  for (const [nodeId, ports] of Object.entries(sampleInputHashes)) {
    copy[nodeId] = { ...ports };
  }
  return copy;
}

describe('buildPlan (P1.09)', () => {
  it('builds nodes in topological order, sorted edges and sink targets', () => {
    const plan = samplePlan();
    expect(plan.nodes.map((node) => node.id)).toEqual([
      'ingest-a',
      'clean-c',
      'transcribe-b',
      'captions-d',
      'mix-e',
    ]);
    expect(plan.edges).toEqual([
      ['clean-c', 'mix-e'],
      ['ingest-a', 'clean-c'],
      ['ingest-a', 'transcribe-b'],
      ['transcribe-b', 'captions-d'],
      ['transcribe-b', 'mix-e'],
    ]);
    expect(plan.targets).toEqual(['captions-d', 'mix-e']);
  });

  it('produces the same plan whatever order the specs arrive in', () => {
    const forward = samplePlan();
    const reversed = samplePlan(sampleSpecs().reverse());
    expect(reversed).toEqual(forward);
  });

  it('names output assets as node id, colon, output port', () => {
    expect(outputAssetKey('ingest-a', 'video')).toBe('ingest-a:video');
  });

  it('keeps explicit targets in the order given', () => {
    const plan = buildPlan(sampleSpecs(), fakeRegistry(), {
      externalAssets: [externalSource],
      targets: ['mix-e', 'ingest-a'],
    });
    expect(plan.targets).toEqual(['mix-e', 'ingest-a']);
  });

  it('reports a port type mismatch as CR-E4201 with expected and got', () => {
    const specs = sampleSpecs();
    const captionsSpec = specs.find((spec) => spec.id === 'captions-d');
    expect(captionsSpec).toBeDefined();
    if (captionsSpec !== undefined) {
      captionsSpec.inputs = { words: outputAssetKey('ingest-a', 'video') };
    }
    const error = catchCutwrightError(() => samplePlan(specs));
    expect(error.finding.code).toBe('CR-E4201');
    expect(error.finding.message).toContain('"captions-d"');
    expect(error.finding.message).toContain('expects words but got video');
    expect(error.finding.data).toMatchObject({
      node: 'captions-d',
      port: 'words',
      expected: 'words',
      got: 'video',
      assetKey: 'ingest-a:video',
    });
    expect(error.finding.location).toEqual({ node: 'captions-d' });
  });

  it('reports an external asset of the wrong type as CR-E4201 too', () => {
    const plan = () =>
      buildPlan(sampleSpecs(), fakeRegistry(), {
        externalAssets: [{ key: 'source-a', type: 'audio', sha256: 'a'.repeat(64) }],
      });
    const error = catchCutwrightError(plan);
    expect(error.finding.code).toBe('CR-E4201');
    expect(error.finding.data).toMatchObject({
      node: 'ingest-a',
      port: 'source',
      expected: 'video',
      got: 'audio',
      assetKey: 'source-a',
    });
  });

  it('reports a dependency cycle as CR-E4202 naming the cycle', () => {
    const registry = new NodeKindRegistry([
      fakeNodeKind('ping', { value: 'json' }, { value: 'json' }),
      fakeNodeKind('pong', { value: 'json' }, { value: 'json' }),
    ]);
    const specs: NodeSpec<unknown>[] = [
      { id: 'a-node', kind: 'ping', params: {}, inputs: { value: 'b-node:value' } },
      { id: 'b-node', kind: 'pong', params: {}, inputs: { value: 'a-node:value' } },
    ];
    const error = catchCutwrightError(() => buildPlan(specs, registry));
    expect(error.finding.code).toBe('CR-E4202');
    expect(error.finding.message).toContain('a-node -> b-node -> a-node');
    expect(error.finding.data).toEqual({ cycle: ['a-node', 'b-node', 'a-node'] });
  });

  it('rejects a duplicate node id as CR-E4203', () => {
    const specs = sampleSpecs();
    const firstSpec = specs[0];
    expect(firstSpec).toBeDefined();
    if (firstSpec !== undefined) {
      specs.push({ ...firstSpec });
    }
    const error = catchCutwrightError(() => samplePlan(specs));
    expect(error.finding.code).toBe('CR-E4203');
    expect(error.finding.message).toContain('"ingest-a"');
  });

  it('rejects an unknown node kind as CR-E4401 naming the kind', () => {
    const specs = sampleSpecs();
    const firstSpec = specs[0];
    expect(firstSpec).toBeDefined();
    if (firstSpec !== undefined) {
      firstSpec.kind = 'no-such-kind';
    }
    const error = catchCutwrightError(() => samplePlan(specs));
    expect(error.finding.code).toBe('CR-E4401');
    expect(error.finding.message).toContain('no-such-kind');
    expect(error.finding.data).toMatchObject({ kind: 'no-such-kind', node: 'ingest-a' });
  });

  it('rejects an input asset nobody produces as CR-E4203', () => {
    const specs = sampleSpecs();
    const transcribeSpec = specs.find((spec) => spec.id === 'transcribe-b');
    expect(transcribeSpec).toBeDefined();
    if (transcribeSpec !== undefined) {
      transcribeSpec.inputs = { video: 'missing-asset' };
    }
    const error = catchCutwrightError(() => samplePlan(specs));
    expect(error.finding.code).toBe('CR-E4203');
    expect(error.finding.message).toContain('missing-asset');
  });

  it('rejects a missing required input port as CR-E4203', () => {
    const specs = sampleSpecs();
    const mixSpec = specs.find((spec) => spec.id === 'mix-e');
    expect(mixSpec).toBeDefined();
    if (mixSpec !== undefined) {
      mixSpec.inputs = { audio: outputAssetKey('clean-c', 'audio') };
    }
    const error = catchCutwrightError(() => samplePlan(specs));
    expect(error.finding.code).toBe('CR-E4203');
    expect(error.finding.message).toContain('"mix-e"');
    expect(error.finding.message).toContain('"words"');
  });

  it('rejects an unknown extra input port as CR-E4203', () => {
    const specs = sampleSpecs();
    const captionsSpec = specs.find((spec) => spec.id === 'captions-d');
    expect(captionsSpec).toBeDefined();
    if (captionsSpec !== undefined) {
      captionsSpec.inputs = {
        words: outputAssetKey('transcribe-b', 'words'),
        bonus: outputAssetKey('transcribe-b', 'words'),
      };
    }
    const error = catchCutwrightError(() => samplePlan(specs));
    expect(error.finding.code).toBe('CR-E4203');
    expect(error.finding.message).toContain('"bonus"');
  });

  it('accepts a plan that omits a declared optional input port', () => {
    // The grade node's optional matte port: a plan wiring only the
    // required video input must build, with no matte edge.
    const registry = new NodeKindRegistry([
      fakeNodeKind(
        'grade',
        { video: 'video' },
        { graded: 'video' },
        {
          optionalInputs: { matte: 'matte' },
        },
      ),
    ]);
    const externalVideo = { key: 'source-a', type: 'video', sha256: 'a'.repeat(64) } as const;
    const plan = buildPlan(
      [{ id: 'grade-a', kind: 'grade', params: {}, inputs: { video: 'source-a' } }],
      registry,
      { externalAssets: [externalVideo] },
    );
    expect(plan.edges).toEqual([]);
    expect(plan.targets).toEqual(['grade-a']);
  });

  it('type-checks a wired optional input and rejects a wrong type', () => {
    // The matte port is typed 'matte': an ordinary video asset wired
    // there is a mismatch, not a skin region.
    const registry = new NodeKindRegistry([
      fakeNodeKind(
        'grade',
        { video: 'video' },
        { graded: 'video' },
        {
          optionalInputs: { matte: 'matte' },
        },
      ),
    ]);
    const plan = buildPlan(
      [
        {
          id: 'grade-a',
          kind: 'grade',
          params: {},
          inputs: { video: 'source-a', matte: 'matte-a' },
        },
      ],
      registry,
      {
        externalAssets: [
          { key: 'source-a', type: 'video', sha256: 'a'.repeat(64) },
          { key: 'matte-a', type: 'matte', sha256: 'b'.repeat(64) },
        ],
      },
    );
    expect(plan.nodes[0]?.inputs).toEqual({ video: 'source-a', matte: 'matte-a' });
    const error = catchCutwrightError(() =>
      buildPlan(
        [
          {
            id: 'grade-a',
            kind: 'grade',
            params: {},
            inputs: { video: 'source-a', matte: 'matte-a' },
          },
        ],
        registry,
        {
          externalAssets: [
            { key: 'source-a', type: 'video', sha256: 'a'.repeat(64) },
            { key: 'matte-a', type: 'video', sha256: 'b'.repeat(64) },
          ],
        },
      ),
    );
    expect(error.finding.code).toBe('CR-E4201');
    expect(error.finding.data).toMatchObject({ node: 'grade-a', port: 'matte' });
  });

  it('refuses a kind that declares one port as both required and optional', () => {
    // Such a kind would hash the port twice in explainPlan but once
    // in the executor, so the two cache keys would desync. The
    // registry refuses it at registration (CR-E4203)...
    const overlappingKind = fakeNodeKind(
      'grade',
      { video: 'video', matte: 'matte' },
      { graded: 'video' },
      { optionalInputs: { matte: 'matte' } },
    );
    const registrationError = catchCutwrightError(() => new NodeKindRegistry([overlappingKind]));
    expect(registrationError.finding.code).toBe('CR-E4203');
    expect(registrationError.finding.message).toContain('"matte"');
    // ...and buildPlan repeats the guard for a custom lookup that
    // never went through the registry.
    const customLookup: NodeKindLookup = {
      get: (kindName: string) => (kindName === 'grade' ? overlappingKind : undefined),
      list: () => [overlappingKind],
    };
    const planError = catchCutwrightError(() =>
      buildPlan(
        [{ id: 'grade-a', kind: 'grade', params: {}, inputs: { video: 'source-a' } }],
        customLookup,
        { externalAssets: [{ key: 'source-a', type: 'video', sha256: 'a'.repeat(64) }] },
      ),
    );
    expect(planError.finding.code).toBe('CR-E4203');
    expect(planError.finding.message).toContain('"matte"');
  });

  it('rejects the same external asset key twice as CR-E4203', () => {
    const error = catchCutwrightError(() =>
      buildPlan(sampleSpecs(), fakeRegistry(), {
        externalAssets: [externalSource, { ...externalSource }],
      }),
    );
    expect(error.finding.code).toBe('CR-E4203');
    expect(error.finding.message).toContain('source-a');
  });

  it('rejects an unknown explicit target as CR-E4204', () => {
    const error = catchCutwrightError(() =>
      buildPlan(sampleSpecs(), fakeRegistry(), {
        externalAssets: [externalSource],
        targets: ['no-such-node'],
      }),
    );
    expect(error.finding.code).toBe('CR-E4204');
    expect(error.finding.message).toContain('no-such-node');
  });

  it('rejects a spec with an empty id as CR-E4203', () => {
    const specs = sampleSpecs();
    const firstSpec = specs[0];
    expect(firstSpec).toBeDefined();
    if (firstSpec !== undefined) {
      firstSpec.id = '';
    }
    const error = catchCutwrightError(() => samplePlan(specs));
    expect(error.finding.code).toBe('CR-E4203');
    expect(error.finding.message).toContain('empty id');
  });

  it('rejects an external asset that collides with a produced asset as CR-E4203', () => {
    const error = catchCutwrightError(() =>
      buildPlan(sampleSpecs(), fakeRegistry(), {
        externalAssets: [
          { key: outputAssetKey('ingest-a', 'video'), type: 'video', sha256: 'b'.repeat(64) },
        ],
      }),
    );
    expect(error.finding.code).toBe('CR-E4203');
    expect(error.finding.message).toContain('ingest-a:video');
  });

  it('deduplicates repeated explicit targets', () => {
    const plan = buildPlan(sampleSpecs(), fakeRegistry(), {
      externalAssets: [externalSource],
      targets: ['mix-e', 'mix-e'],
    });
    expect(plan.targets).toEqual(['mix-e']);
  });
});

describe('topologicalOrder (P1.09)', () => {
  it('is stable by node id even when edges arrive shuffled or repeated', () => {
    const specsById = new Map(sampleSpecs().map((spec) => [spec.id, spec]));
    const node = (nodeId: string): NodeSpec<unknown> => {
      const spec = specsById.get(nodeId);
      if (spec === undefined) {
        throw new Error(`unknown sample node ${nodeId}`);
      }
      return spec;
    };
    const plan: Plan = {
      nodes: [
        node('mix-e'),
        node('captions-d'),
        node('transcribe-b'),
        node('clean-c'),
        node('ingest-a'),
      ],
      edges: [
        ['transcribe-b', 'mix-e'],
        ['ingest-a', 'transcribe-b'],
        ['transcribe-b', 'mix-e'],
        ['clean-c', 'mix-e'],
        ['ingest-a', 'clean-c'],
        ['transcribe-b', 'captions-d'],
      ],
      targets: [],
    };
    expect(topologicalOrder(plan)).toEqual([
      'ingest-a',
      'clean-c',
      'transcribe-b',
      'captions-d',
      'mix-e',
    ]);
  });

  it('reports a self-loop as CR-E4202', () => {
    const plan: Plan = {
      nodes: [{ id: 'a-node', kind: 'ping', params: {}, inputs: {} }],
      edges: [['a-node', 'a-node']],
      targets: [],
    };
    const error = catchCutwrightError(() => topologicalOrder(plan));
    expect(error.finding.code).toBe('CR-E4202');
    expect(error.finding.message).toContain('a-node -> a-node');
  });

  it('rejects an edge to an unknown node as CR-E4203', () => {
    const plan: Plan = {
      nodes: [{ id: 'a-node', kind: 'ping', params: {}, inputs: {} }],
      edges: [['a-node', 'ghost']],
      targets: [],
    };
    const error = catchCutwrightError(() => topologicalOrder(plan));
    expect(error.finding.code).toBe('CR-E4203');
    expect(error.finding.message).toContain('ghost');
  });

  it('rejects a repeated node id in a hand-built plan as CR-E4203', () => {
    const node = { id: 'a-node', kind: 'ping', params: {}, inputs: {} };
    const plan: Plan = { nodes: [node, { ...node }], edges: [], targets: [] };
    const error = catchCutwrightError(() => topologicalOrder(plan));
    expect(error.finding.code).toBe('CR-E4203');
    expect(error.finding.message).toContain('"a-node"');
  });

  it('names the cycle in the second component when a tail cannot be ordered', () => {
    // a-root feeds a dead-end tail through b-visited and m-mid, while
    // c-one and d-two cycle in their own component: the report must
    // name that cycle, not the tail.
    const node = (id: string) => ({ id, kind: 'ping', params: {}, inputs: {} });
    const plan: Plan = {
      nodes: [
        node('a-root'),
        node('b-visited'),
        node('c-one'),
        node('d-two'),
        node('m-mid'),
        node('q-pred'),
      ],
      edges: [
        ['q-pred', 'a-root'],
        ['a-root', 'b-visited'],
        ['b-visited', 'm-mid'],
        ['c-one', 'd-two'],
        ['d-two', 'c-one'],
        ['c-one', 'q-pred'],
      ],
      targets: [],
    };
    const error = catchCutwrightError(() => topologicalOrder(plan));
    expect(error.finding.code).toBe('CR-E4202');
    expect(error.finding.message).toContain('c-one -> d-two -> c-one');
  });
});

describe('selectTargets (P1.09)', () => {
  it('returns the whole plan with nothing forced when no selector is given', () => {
    const selection = selectTargets(samplePlan());
    expect(selection.plan.nodes.map((node) => node.id)).toEqual([
      'ingest-a',
      'clean-c',
      'transcribe-b',
      'captions-d',
      'mix-e',
    ]);
    expect(selection.plan.targets).toEqual(['captions-d', 'mix-e']);
    expect(selection.forcedNodeIds).toEqual([]);
  });

  it('--until X keeps X and its ancestors only', () => {
    const selection = selectTargets(samplePlan(), { until: 'captions-d' });
    expect(selection.plan.nodes.map((node) => node.id)).toEqual([
      'ingest-a',
      'transcribe-b',
      'captions-d',
    ]);
    expect(selection.plan.edges).toEqual([
      ['ingest-a', 'transcribe-b'],
      ['transcribe-b', 'captions-d'],
    ]);
    expect(selection.plan.targets).toEqual(['captions-d']);
  });

  it('--until a join node keeps every branch it needs', () => {
    const selection = selectTargets(samplePlan(), { until: 'mix-e' });
    expect(selection.plan.nodes.map((node) => node.id)).toEqual([
      'ingest-a',
      'clean-c',
      'transcribe-b',
      'mix-e',
    ]);
    expect(selection.plan.targets).toEqual(['mix-e']);
  });

  it('--from X keeps X and its descendants when ancestors are satisfied', () => {
    const selection = selectTargets(samplePlan(), {
      from: 'transcribe-b',
      satisfiedNodeIds: ['ingest-a', 'clean-c'],
    });
    expect(selection.plan.nodes.map((node) => node.id)).toEqual([
      'transcribe-b',
      'captions-d',
      'mix-e',
    ]);
    expect(selection.plan.targets).toEqual(['captions-d', 'mix-e']);
  });

  it('--from X fails while an ancestor outside the selection is not satisfied', () => {
    const error = catchCutwrightError(() =>
      selectTargets(samplePlan(), { from: 'transcribe-b', satisfiedNodeIds: ['ingest-a'] }),
    );
    expect(error.finding.code).toBe('CR-E4204');
    expect(error.finding.message).toContain('clean-c');
    expect(error.finding.data).toMatchObject({
      fromNode: 'transcribe-b',
      missingAncestorNodeIds: ['clean-c'],
    });
  });

  it('--from the root needs no satisfied ancestors', () => {
    const selection = selectTargets(samplePlan(), { from: 'ingest-a' });
    expect(selection.plan.nodes).toHaveLength(5);
    expect(selection.plan.targets).toEqual(['captions-d', 'mix-e']);
  });

  it('--from and --until together slice the range between them', () => {
    const selection = selectTargets(samplePlan(), {
      from: 'transcribe-b',
      until: 'mix-e',
      satisfiedNodeIds: ['ingest-a', 'clean-c'],
    });
    expect(selection.plan.nodes.map((node) => node.id)).toEqual(['transcribe-b', 'mix-e']);
    expect(selection.plan.edges).toEqual([['transcribe-b', 'mix-e']]);
    expect(selection.plan.targets).toEqual(['mix-e']);
  });

  it('--from past --until is refused as CR-E4204', () => {
    const error = catchCutwrightError(() =>
      selectTargets(samplePlan(), {
        from: 'mix-e',
        until: 'transcribe-b',
        satisfiedNodeIds: ['ingest-a', 'clean-c'],
      }),
    );
    expect(error.finding.code).toBe('CR-E4204');
    expect(error.finding.message).toContain('mix-e');
    expect(error.finding.message).toContain('transcribe-b');
  });

  it('--force X alone keeps every node and marks X forced', () => {
    const selection = selectTargets(samplePlan(), { force: 'clean-c' });
    expect(selection.plan.nodes).toHaveLength(5);
    expect(selection.forcedNodeIds).toEqual(['clean-c']);
  });

  it('--force outside an --until selection is refused as CR-E4204', () => {
    const error = catchCutwrightError(() =>
      selectTargets(samplePlan(), { until: 'transcribe-b', force: 'mix-e' }),
    );
    expect(error.finding.code).toBe('CR-E4204');
    expect(error.finding.message).toContain('mix-e');
  });

  it('an unknown --until node is CR-E4204 with a did-you-mean suggestion', () => {
    const error = catchCutwrightError(() => selectTargets(samplePlan(), { until: 'transcribe-x' }));
    expect(error.finding.code).toBe('CR-E4204');
    expect(error.finding.message).toContain('transcribe-x');
    expect(error.finding.data).toMatchObject({
      node: 'transcribe-x',
      suggestions: ['transcribe-b'],
    });
  });

  it('an unknown --force node is CR-E4204 as well', () => {
    const error = catchCutwrightError(() => selectTargets(samplePlan(), { force: 'ghost' }));
    expect(error.finding.code).toBe('CR-E4204');
    expect(error.finding.message).toContain('ghost');
  });

  it('an unknown satisfied node id is CR-E4204', () => {
    const error = catchCutwrightError(() =>
      selectTargets(samplePlan(), {
        from: 'transcribe-b',
        satisfiedNodeIds: ['ghost', 'ingest-a', 'clean-c'],
      }),
    );
    expect(error.finding.code).toBe('CR-E4204');
    expect(error.finding.message).toContain('ghost');
  });

  it('ignores duplicate edges in a hand-built plan', () => {
    const plan = samplePlan();
    const withDuplicate: Plan = {
      ...plan,
      edges: [...plan.edges, ['transcribe-b', 'mix-e']],
    };
    const selection = selectTargets(withDuplicate, {
      from: 'transcribe-b',
      satisfiedNodeIds: ['ingest-a', 'clean-c'],
    });
    expect(selection.plan.edges).toEqual([
      ['transcribe-b', 'captions-d'],
      ['transcribe-b', 'mix-e'],
    ]);
  });

  it('falls back to sink targets when no plan target survives --from', () => {
    const plan: Plan = { ...samplePlan(), targets: ['ingest-a'] };
    const selection = selectTargets(plan, {
      from: 'transcribe-b',
      satisfiedNodeIds: ['ingest-a', 'clean-c'],
    });
    expect(selection.plan.targets).toEqual(['captions-d', 'mix-e']);
  });
});

describe('explainPlan (P1.09)', () => {
  it('reports every node cached when nothing changed', () => {
    const specs = sampleSpecs();
    const explanations = explainPlan(samplePlan(specs), {
      registry: fakeRegistry(),
      previous: previousSnapshots(specs, sampleInputHashes),
      currentInputHashes: copySampleInputHashes(),
      tools: { ffmpeg: '7.0' },
    });
    expect(explanations.map((entry) => entry.nodeId)).toEqual([
      'ingest-a',
      'clean-c',
      'transcribe-b',
      'captions-d',
      'mix-e',
    ]);
    for (const explanation of explanations) {
      expect(explanation.decision, explanation.nodeId).toBe('cached');
      expect(explanation.reasons).toEqual([{ kind: 'unchanged', cacheKey: explanation.cacheKey }]);
      expect(explanation.cacheKey).toMatch(/^[0-9a-f]{64}$/);
      expect(explanation.message).toContain('cached');
    }
  });

  it('tracks extra cache-input hashes: unchanged stays cached with the same key, changed reruns (finding 5)', () => {
    const specs = sampleSpecs();
    const previous = previousSnapshots(specs, sampleInputHashes);
    const ingestSpec = specs.find((spec) => spec.id === 'ingest-a');
    const ingestSnapshot = previous['ingest-a'];
    expect(ingestSpec).toBeDefined();
    expect(ingestSnapshot).toBeDefined();
    if (ingestSpec === undefined || ingestSnapshot === undefined) {
      return;
    }
    const recordedExtras = ['e'.repeat(64)];
    ingestSnapshot.extraInputHashes = recordedExtras;
    // Record the key a run with those extras would have stored:
    // (port, hash) pairs in alphabetical port order, then the extras.
    ingestSnapshot.cacheKey = cacheKey({
      kind: 'ingest',
      kindVersion: '1',
      params: ingestSpec.params,
      inputs: [{ portName: 'source', sha256: sampleInputHashes['ingest-a']?.source ?? '' }],
      extraInputs: recordedExtras,
      tools: { ffmpeg: '7.0' },
    });

    const unchanged = explainPlan(samplePlan(specs), {
      registry: fakeRegistry(),
      previous,
      currentInputHashes: copySampleInputHashes(),
      tools: { ffmpeg: '7.0' },
      extraCacheInputHashes: { 'ingest-a': recordedExtras },
    });
    const cachedIngest = explanationFor(unchanged, 'ingest-a');
    expect(cachedIngest.decision).toBe('cached');
    expect(cachedIngest.cacheKey).toBe(ingestSnapshot.cacheKey);

    const changed = explainPlan(samplePlan(specs), {
      registry: fakeRegistry(),
      previous,
      currentInputHashes: copySampleInputHashes(),
      tools: { ffmpeg: '7.0' },
      extraCacheInputHashes: { 'ingest-a': ['f'.repeat(64)] },
    });
    const rerunIngest = explanationFor(changed, 'ingest-a');
    expect(rerunIngest.decision).toBe('will-run');
    expect(rerunIngest.reasons).toContainEqual({ kind: 'extra-inputs-changed' });
    expect(rerunIngest.message).toContain('extra input hashes changed');
    expect(rerunIngest.cacheKey).not.toBe(ingestSnapshot.cacheKey);
  });

  it('treats a changed execution rate as a rerun reason and normalizes equal ratios', () => {
    const specs = sampleSpecs();
    const previous = previousSnapshots(specs, sampleInputHashes);
    for (const spec of specs) {
      const snapshot = previous[spec.id];
      const nodeInputHashes = sampleInputHashes[spec.id] ?? {};
      if (snapshot === undefined) {
        throw new Error(`no snapshot for ${spec.id}`);
      }
      snapshot.rate = { num: 30, den: 1 };
      snapshot.cacheKey = cacheKey({
        kind: spec.kind,
        kindVersion: '1',
        params: spec.params,
        inputs: Object.keys(nodeInputHashes)
          .sort()
          .map((portName) => ({ portName, sha256: nodeInputHashes[portName] ?? '' })),
        tools: { ffmpeg: '7.0' },
        rate: { num: 30, den: 1 },
      });
    }
    const unchanged = explainPlan(samplePlan(specs), {
      registry: fakeRegistry(),
      previous,
      currentInputHashes: copySampleInputHashes(),
      tools: { ffmpeg: '7.0' },
      rate: { num: 60, den: 2 },
    });
    const cachedIngest = explanationFor(unchanged, 'ingest-a');
    expect(cachedIngest.decision).toBe('cached');
    expect(cachedIngest.cacheKey).toBe(previous['ingest-a']?.cacheKey);

    const changed = explainPlan(samplePlan(specs), {
      registry: fakeRegistry(),
      previous,
      currentInputHashes: copySampleInputHashes(),
      tools: { ffmpeg: '7.0' },
      rate: { num: 30000, den: 1001 },
    });
    const rerunIngest = explanationFor(changed, 'ingest-a');
    expect(rerunIngest.decision).toBe('will-run');
    expect(rerunIngest.reasons).toContainEqual({
      kind: 'rate-changed',
      previousRate: { num: 30, den: 1 },
      currentRate: { num: 30000, den: 1001 },
    });
    expect(rerunIngest.message).toContain('frame rate changed');
    expect(rerunIngest.cacheKey).not.toBe(previous['ingest-a']?.cacheKey);
  });

  it('names a changed param-file hash and keeps the key when unchanged (finding 1)', () => {
    const measuredKind = {
      ...fakeNodeKind('measured', { source: 'video' }, { video: 'video' }),
      paramFilePaths: (params: unknown): string[] => {
        const files = (params as { files?: unknown }).files;
        return Array.isArray(files)
          ? files.filter((entry): entry is string => typeof entry === 'string')
          : [];
      },
    };
    const registry = new NodeKindRegistry([measuredKind]);
    const specs: NodeSpec<unknown>[] = [
      {
        id: 'm1',
        kind: 'measured',
        params: { files: ['/media/a.wav', '/media/b.wav'] },
        inputs: { source: 'source-a' },
      },
    ];
    const plan = samplePlan(specs, registry);
    const paramFilesBefore = [
      { path: '/media/a.wav', sha256: 'a'.repeat(64) },
      { path: '/media/b.wav', sha256: 'b'.repeat(64) },
    ];
    const previous: Record<string, NodeCacheSnapshot> = {
      m1: {
        cacheKey: cacheKey({
          kind: 'measured',
          kindVersion: '1',
          params: specs[0]?.params,
          inputs: [{ portName: 'source', sha256: 'a'.repeat(64) }],
          tools: {},
          paramFiles: paramFilesBefore,
        }),
        kindVersion: '1',
        params: specs[0]?.params,
        inputHashes: { source: 'a'.repeat(64) },
        tools: {},
        paramFileHashes: { '/media/a.wav': 'a'.repeat(64), '/media/b.wav': 'b'.repeat(64) },
      },
    };
    const unchanged = explainPlan(plan, {
      registry,
      previous,
      currentInputHashes: { m1: { source: 'a'.repeat(64) } },
      currentParamFileHashes: {
        m1: { '/media/a.wav': 'a'.repeat(64), '/media/b.wav': 'b'.repeat(64) },
      },
    });
    expect(explanationFor(unchanged, 'm1').decision).toBe('cached');
    expect(explanationFor(unchanged, 'm1').cacheKey).toBe(previous.m1?.cacheKey);

    const changed = explainPlan(plan, {
      registry,
      previous,
      currentInputHashes: { m1: { source: 'a'.repeat(64) } },
      currentParamFileHashes: {
        m1: { '/media/a.wav': 'a'.repeat(64), '/media/b.wav': 'c'.repeat(64) },
      },
    });
    const explanation = explanationFor(changed, 'm1');
    expect(explanation.decision).toBe('will-run');
    expect(explanation.reasons).toContainEqual({
      kind: 'param-files-changed',
      paramPaths: ['/media/b.wav'],
    });
    expect(explanation.message).toContain('/media/b.wav');
    expect(explanation.cacheKey).not.toBe(previous.m1?.cacheKey);
  });

  it('reports will-run with no previous result for every node', () => {
    // No tools are passed either: with no snapshot to compare against,
    // the current key is computed with an empty tool set.
    const explanations = explainPlan(samplePlan(), {
      registry: fakeRegistry(),
      currentInputHashes: copySampleInputHashes(),
    });
    const ingest = explanationFor(explanations, 'ingest-a');
    expect(ingest.decision).toBe('will-run');
    expect(ingest.reasons).toContainEqual({ kind: 'no-previous-result' });
    const captions: PlanExplanationReason[] = explanationFor(explanations, 'captions-d').reasons;
    expect(captions).toContainEqual({ kind: 'no-previous-result' });
    expect(captions).toContainEqual({
      kind: 'ancestor-will-run',
      ancestorNodeIds: ['transcribe-b'],
    });
  });

  it('names the changed param and cascades to descendants', () => {
    const previous = previousSnapshots(sampleSpecs(), sampleInputHashes);
    const changedSpecs = sampleSpecs();
    const transcribeSpec = changedSpecs.find((spec) => spec.id === 'transcribe-b');
    expect(transcribeSpec).toBeDefined();
    if (transcribeSpec !== undefined) {
      transcribeSpec.params = { model: 'whisper-medium', language: 'fa' };
    }
    const explanations = explainPlan(samplePlan(changedSpecs), {
      registry: fakeRegistry(),
      previous,
      currentInputHashes: copySampleInputHashes(),
      tools: { ffmpeg: '7.0' },
    });
    const transcribe = explanationFor(explanations, 'transcribe-b');
    expect(transcribe.decision).toBe('will-run');
    expect(transcribe.reasons).toContainEqual({
      kind: 'params-changed',
      changedParamKeys: ['model'],
    });
    expect(transcribe.message).toContain('model');
    expect(explanationFor(explanations, 'ingest-a').decision).toBe('cached');
    expect(explanationFor(explanations, 'clean-c').decision).toBe('cached');
    const captions = explanationFor(explanations, 'captions-d');
    expect(captions.decision).toBe('will-run');
    expect(captions.reasons).toContainEqual({
      kind: 'ancestor-will-run',
      ancestorNodeIds: ['transcribe-b'],
    });
    const mix = explanationFor(explanations, 'mix-e');
    expect(mix.decision).toBe('will-run');
    expect(mix.reasons).toContainEqual({
      kind: 'ancestor-will-run',
      ancestorNodeIds: ['transcribe-b'],
    });
  });

  it('names the input port whose hash changed, at the root of the cascade', () => {
    const specs = sampleSpecs();
    const changedHashes = copySampleInputHashes();
    const ingestHashes = changedHashes['ingest-a'];
    expect(ingestHashes).toBeDefined();
    if (ingestHashes !== undefined) {
      ingestHashes.source = 'f'.repeat(64);
    }
    const explanations = explainPlan(samplePlan(specs), {
      registry: fakeRegistry(),
      previous: previousSnapshots(specs, sampleInputHashes),
      currentInputHashes: changedHashes,
      tools: { ffmpeg: '7.0' },
    });
    const ingest = explanationFor(explanations, 'ingest-a');
    expect(ingest.decision).toBe('will-run');
    expect(ingest.reasons).toContainEqual({
      kind: 'inputs-changed',
      changedInputPorts: ['source'],
    });
    expect(ingest.message).toContain('source');
    expect(explanationFor(explanations, 'mix-e').decision).toBe('will-run');
  });

  it('reports a kind version change against the previous snapshot', () => {
    const specs = sampleSpecs();
    const explanations = explainPlan(
      samplePlan(specs, fakeRegistry({ transcribe: { version: '2' } })),
      {
        registry: fakeRegistry({ transcribe: { version: '2' } }),
        previous: previousSnapshots(specs, sampleInputHashes, { transcribe: '1' }),
        currentInputHashes: copySampleInputHashes(),
        tools: { ffmpeg: '7.0' },
      },
    );
    const transcribe = explanationFor(explanations, 'transcribe-b');
    expect(transcribe.decision).toBe('will-run');
    expect(transcribe.reasons).toContainEqual({
      kind: 'kind-version-changed',
      previousVersion: '1',
      currentVersion: '2',
    });
  });

  it('reports a tool version change against the previous snapshot', () => {
    const specs = sampleSpecs();
    const explanations = explainPlan(samplePlan(specs), {
      registry: fakeRegistry(),
      previous: previousSnapshots(specs, sampleInputHashes),
      currentInputHashes: copySampleInputHashes(),
      tools: { ffmpeg: '7.1' },
    });
    const ingest = explanationFor(explanations, 'ingest-a');
    expect(ingest.decision).toBe('will-run');
    expect(ingest.reasons).toContainEqual({
      kind: 'tools-changed',
      changedToolNames: ['ffmpeg'],
    });
  });

  it('always re-runs a non-deterministic kind even when nothing changed', () => {
    const specs = sampleSpecs();
    const registry = fakeRegistry({ mix: { deterministic: false } });
    const explanations = explainPlan(samplePlan(specs, registry), {
      registry,
      previous: previousSnapshots(specs, sampleInputHashes),
      currentInputHashes: copySampleInputHashes(),
      tools: { ffmpeg: '7.0' },
    });
    const mix = explanationFor(explanations, 'mix-e');
    expect(mix.decision).toBe('will-run');
    expect(mix.reasons).toContainEqual({ kind: 'not-deterministic' });
    expect(explanationFor(explanations, 'captions-d').decision).toBe('cached');
  });

  it('honours --force from a selection: forced node and its descendants run', () => {
    const specs = sampleSpecs();
    const selection = selectTargets(samplePlan(specs), { force: 'clean-c' });
    const explanations = explainPlan(selection.plan, {
      registry: fakeRegistry(),
      previous: previousSnapshots(specs, sampleInputHashes),
      currentInputHashes: copySampleInputHashes(),
      tools: { ffmpeg: '7.0' },
      forcedNodeIds: selection.forcedNodeIds,
    });
    const clean = explanationFor(explanations, 'clean-c');
    expect(clean.decision).toBe('will-run');
    expect(clean.reasons).toContainEqual({ kind: 'forced' });
    expect(clean.message).toContain('forced');
    const mix = explanationFor(explanations, 'mix-e');
    expect(mix.decision).toBe('will-run');
    expect(mix.reasons).toContainEqual({
      kind: 'ancestor-will-run',
      ancestorNodeIds: ['clean-c'],
    });
    expect(explanationFor(explanations, 'transcribe-b').decision).toBe('cached');
    expect(explanationFor(explanations, 'captions-d').decision).toBe('cached');
  });

  it('hashes a wired optional input into the cache key, and stays stable across repeats', () => {
    // The grade node's matte port: wiring it must change the cache
    // key (the executor agrees, hashing its resolved inputs), and
    // the same wiring must reproduce the same key every time. This
    // pins the optional-port hash in explainPlan: reverting it
    // keeps every other test green but fails here.
    const registry = new NodeKindRegistry([
      fakeNodeKind(
        'grade',
        { video: 'video' },
        { graded: 'video' },
        { optionalInputs: { matte: 'matte' } },
      ),
    ]);
    const externalVideo: ExternalAsset = {
      key: 'source-a',
      type: 'video',
      sha256: 'a'.repeat(64),
    };
    const externalMatte: ExternalAsset = {
      key: 'matte-a',
      type: 'matte',
      sha256: 'b'.repeat(64),
    };
    const unwiredSpec: NodeSpec<unknown> = {
      id: 'grade-a',
      kind: 'grade',
      params: {},
      inputs: { video: 'source-a' },
    };
    const wiredSpec: NodeSpec<unknown> = {
      id: 'grade-a',
      kind: 'grade',
      params: {},
      inputs: { video: 'source-a', matte: 'matte-a' },
    };
    const unwiredPlan = buildPlan([unwiredSpec], registry, { externalAssets: [externalVideo] });
    const wiredPlan = buildPlan([wiredSpec], registry, {
      externalAssets: [externalVideo, externalMatte],
    });
    const unwiredHashes = { 'grade-a': { video: 'a'.repeat(64) } };
    const wiredHashes = { 'grade-a': { video: 'a'.repeat(64), matte: 'b'.repeat(64) } };
    const unwiredPrevious = previousSnapshots([unwiredSpec], unwiredHashes);
    const unwiredKey = unwiredPrevious['grade-a']?.cacheKey;
    expect(unwiredKey).toBeDefined();

    // Unwired repeat: cached, and the key is the previous one.
    const unwiredAgain = explanationFor(
      explainPlan(unwiredPlan, {
        registry,
        previous: unwiredPrevious,
        currentInputHashes: unwiredHashes,
        tools: { ffmpeg: '7.0' },
      }),
      'grade-a',
    );
    expect(unwiredAgain.decision).toBe('cached');
    expect(unwiredAgain.cacheKey).toBe(unwiredKey);

    // Wired: will-run with the matte named, under a different key.
    const wiredFirst = explanationFor(
      explainPlan(wiredPlan, {
        registry,
        previous: unwiredPrevious,
        currentInputHashes: wiredHashes,
        tools: { ffmpeg: '7.0' },
      }),
      'grade-a',
    );
    expect(wiredFirst.decision).toBe('will-run');
    expect(wiredFirst.reasons).toContainEqual({
      kind: 'inputs-changed',
      changedInputPorts: ['matte'],
    });
    expect(wiredFirst.cacheKey).not.toBe(unwiredKey);
    expect(wiredFirst.cacheKey).toMatch(/^[0-9a-f]{64}$/);

    // Wired again against a wired previous run: cached, and the key
    // repeats exactly, matching the executor's computation.
    const wiredPrevious = previousSnapshots([wiredSpec], wiredHashes);
    const wiredAgain = explanationFor(
      explainPlan(wiredPlan, {
        registry,
        previous: wiredPrevious,
        currentInputHashes: wiredHashes,
        tools: { ffmpeg: '7.0' },
      }),
      'grade-a',
    );
    expect(wiredAgain.decision).toBe('cached');
    expect(wiredAgain.cacheKey).toBe(wiredFirst.cacheKey);
    expect(wiredAgain.cacheKey).toBe(wiredPrevious['grade-a']?.cacheKey);

    // Removal: a previous run that wired the matte, against a plan
    // that now omits it, must will-run with the matte named (review
    // P4.05 finding 3). The unwired plan's port set has no matte, so
    // the previous matte hash is a known removal, not an unknown
    // hash; reporting cached here would desync from the executor,
    // which hashes only the unwired inputs and therefore misses.
    // The key is the unwired run's key, matching what the executor
    // computes for the plan that actually runs.
    const unwiredAfterWired = explanationFor(
      explainPlan(unwiredPlan, {
        registry,
        previous: wiredPrevious,
        currentInputHashes: unwiredHashes,
        tools: { ffmpeg: '7.0' },
      }),
      'grade-a',
    );
    expect(unwiredAfterWired.decision).toBe('will-run');
    expect(unwiredAfterWired.reasons).toContainEqual({
      kind: 'inputs-changed',
      changedInputPorts: ['matte'],
    });
    expect(unwiredAfterWired.cacheKey).toBe(unwiredKey);
  });

  it('names a newly wired optional port even when its hash is unknown', () => {
    // The wired matte's producer has not run yet, so its hash is absent
    // from currentInputHashes: the port set itself still proves the
    // wiring is new, and the node must will-run naming matte instead
    // of reporting cached under the unwired previous key.
    const registry = new NodeKindRegistry([
      fakeNodeKind(
        'grade',
        { video: 'video' },
        { graded: 'video' },
        { optionalInputs: { matte: 'matte' } },
      ),
    ]);
    const externalVideo: ExternalAsset = {
      key: 'source-a',
      type: 'video',
      sha256: 'a'.repeat(64),
    };
    const externalMatte: ExternalAsset = {
      key: 'matte-a',
      type: 'matte',
      sha256: 'b'.repeat(64),
    };
    const unwiredSpec: NodeSpec<unknown> = {
      id: 'grade-a',
      kind: 'grade',
      params: {},
      inputs: { video: 'source-a' },
    };
    const wiredSpec: NodeSpec<unknown> = {
      id: 'grade-a',
      kind: 'grade',
      params: {},
      inputs: { video: 'source-a', matte: 'matte-a' },
    };
    const wiredPlan = buildPlan([wiredSpec], registry, {
      externalAssets: [externalVideo, externalMatte],
    });
    const previous = previousSnapshots([unwiredSpec], {
      'grade-a': { video: 'a'.repeat(64) },
    });
    const explanation = explanationFor(
      explainPlan(wiredPlan, {
        registry,
        previous,
        // The new matte hash is deliberately unknown here.
        currentInputHashes: { 'grade-a': { video: 'a'.repeat(64) } },
        tools: { ffmpeg: '7.0' },
      }),
      'grade-a',
    );
    expect(explanation.decision).toBe('will-run');
    expect(explanation.reasons).toContainEqual({
      kind: 'inputs-changed',
      changedInputPorts: ['matte'],
    });
  });

  it('keys the port name with the hash, so swapping optional ports misses', () => {
    // Matte and poster carry the same content hash: bare ordered hash
    // lists coincide ([hash, source]) even though different sockets
    // are wired, so only (port, hash) pairs tell the runs apart.
    const registry = new NodeKindRegistry([
      fakeNodeKind(
        'grade',
        { source: 'video' },
        { graded: 'video' },
        { optionalInputs: { matte: 'matte', poster: 'image' } },
      ),
    ]);
    const matteSpec: NodeSpec<unknown> = {
      id: 'grade-a',
      kind: 'grade',
      params: {},
      inputs: { source: 'source-a', matte: 'matte-a' },
    };
    const posterSpec: NodeSpec<unknown> = {
      id: 'grade-a',
      kind: 'grade',
      params: {},
      inputs: { source: 'source-a', poster: 'poster-a' },
    };
    const posterPlan = buildPlan([posterSpec], registry, {
      externalAssets: [
        externalSource,
        { key: 'matte-a', type: 'matte', sha256: 'b'.repeat(64) },
        { key: 'poster-a', type: 'image', sha256: 'b'.repeat(64) },
      ],
    });
    const previous = previousSnapshots([matteSpec], {
      'grade-a': { source: 'a'.repeat(64), matte: 'b'.repeat(64) },
    });
    const explanation = explanationFor(
      explainPlan(posterPlan, {
        registry,
        previous,
        currentInputHashes: { 'grade-a': { source: 'a'.repeat(64), poster: 'b'.repeat(64) } },
        tools: { ffmpeg: '7.0' },
      }),
      'grade-a',
    );
    expect(explanation.decision).toBe('will-run');
    expect(explanation.cacheKey).not.toBe(previous['grade-a']?.cacheKey);
  });

  it('names a changed param-referenced file hash', () => {
    // A kind may name files only inside its params (the grade node's
    // preset LUT): replacing the file at the same path changes its
    // content hash, and explainPlan must name the path and miss.
    const lutKind: NodeKind<unknown, Record<string, PortType>> = {
      ...fakeNodeKind('grade', { video: 'video' }, { graded: 'video' }),
      paramFilePaths: (params: unknown): string[] => {
        const lut = (params as { lut?: unknown }).lut;
        return typeof lut === 'string' && lut !== '' ? [lut] : [];
      },
    };
    const registry = new NodeKindRegistry([lutKind]);
    const lutPath = '/media/looks/base.cube';
    const specs: NodeSpec<unknown>[] = [
      { id: 'grade-a', kind: 'grade', params: { lut: lutPath }, inputs: { video: 'source-a' } },
    ];
    const plan = buildPlan(specs, registry, { externalAssets: [externalSource] });
    const inputPairs = [{ portName: 'video', sha256: 'a'.repeat(64) }];
    const previous: Record<string, NodeCacheSnapshot> = {
      'grade-a': {
        cacheKey: cacheKey({
          kind: 'grade',
          kindVersion: '1',
          params: { lut: lutPath },
          inputs: inputPairs,
          tools: {},
          paramFiles: [{ path: lutPath, sha256: 'b'.repeat(64) }],
        }),
        kindVersion: '1',
        params: { lut: lutPath },
        inputHashes: { video: 'a'.repeat(64) },
        tools: {},
        paramFileHashes: { [lutPath]: 'b'.repeat(64) },
      },
    };
    const unchanged = explainPlan(plan, {
      registry,
      previous,
      currentInputHashes: { 'grade-a': { video: 'a'.repeat(64) } },
      currentParamFileHashes: { 'grade-a': { [lutPath]: 'b'.repeat(64) } },
    });
    expect(explanationFor(unchanged, 'grade-a').decision).toBe('cached');
    expect(explanationFor(unchanged, 'grade-a').cacheKey).toBe(previous['grade-a']?.cacheKey);

    const changed = explainPlan(plan, {
      registry,
      previous,
      currentInputHashes: { 'grade-a': { video: 'a'.repeat(64) } },
      currentParamFileHashes: { 'grade-a': { [lutPath]: 'c'.repeat(64) } },
    });
    const explanation = explanationFor(changed, 'grade-a');
    expect(explanation.decision).toBe('will-run');
    expect(explanation.reasons).toContainEqual({
      kind: 'param-files-changed',
      paramPaths: [lutPath],
    });
    expect(explanation.cacheKey).not.toBe(previous['grade-a']?.cacheKey);
  });

  it('names a param key that was removed since the previous run', () => {
    const previousSpecs = sampleSpecs();
    const previousTranscribe = previousSpecs.find((spec) => spec.id === 'transcribe-b');
    expect(previousTranscribe).toBeDefined();
    if (previousTranscribe !== undefined) {
      previousTranscribe.params = { model: 'whisper-large', language: 'fa', vocab: 'old' };
    }
    const explanations = explainPlan(samplePlan(), {
      registry: fakeRegistry(),
      previous: previousSnapshots(previousSpecs, sampleInputHashes),
      currentInputHashes: copySampleInputHashes(),
      tools: { ffmpeg: '7.0' },
    });
    const transcribe = explanationFor(explanations, 'transcribe-b');
    expect(transcribe.decision).toBe('will-run');
    expect(transcribe.reasons).toContainEqual({
      kind: 'params-changed',
      changedParamKeys: ['vocab'],
    });
  });

  it('reports a whole non-object params change at the root key', () => {
    const previousSpecs = sampleSpecs();
    const previousTranscribe = previousSpecs.find((spec) => spec.id === 'transcribe-b');
    expect(previousTranscribe).toBeDefined();
    if (previousTranscribe !== undefined) {
      previousTranscribe.params = 'whisper-v0';
    }
    const currentSpecs = sampleSpecs();
    const currentTranscribe = currentSpecs.find((spec) => spec.id === 'transcribe-b');
    expect(currentTranscribe).toBeDefined();
    if (currentTranscribe !== undefined) {
      currentTranscribe.params = 'whisper-v1';
    }
    const explanations = explainPlan(samplePlan(currentSpecs), {
      registry: fakeRegistry(),
      previous: previousSnapshots(previousSpecs, sampleInputHashes),
      currentInputHashes: copySampleInputHashes(),
      tools: { ffmpeg: '7.0' },
    });
    const transcribe = explanationFor(explanations, 'transcribe-b');
    expect(transcribe.reasons).toContainEqual({ kind: 'params-changed', changedParamKeys: ['$'] });
  });

  it('names an input port that only the current hashes carry', () => {
    const specs = sampleSpecs();
    const changedHashes = copySampleInputHashes();
    const ingestHashes = changedHashes['ingest-a'];
    expect(ingestHashes).toBeDefined();
    if (ingestHashes !== undefined) {
      ingestHashes.bonus = 'f'.repeat(64);
    }
    const explanations = explainPlan(samplePlan(specs), {
      registry: fakeRegistry(),
      previous: previousSnapshots(specs, sampleInputHashes),
      currentInputHashes: changedHashes,
      tools: { ffmpeg: '7.0' },
    });
    const ingest = explanationFor(explanations, 'ingest-a');
    expect(ingest.decision).toBe('will-run');
    expect(ingest.reasons).toContainEqual({
      kind: 'inputs-changed',
      changedInputPorts: ['bonus'],
    });
  });

  it('keeps nodes cached at their previous key while input hashes are unknown', () => {
    const specs = sampleSpecs();
    const previous = previousSnapshots(specs, sampleInputHashes);
    const explanations = explainPlan(samplePlan(specs), {
      registry: fakeRegistry(),
      previous,
      tools: { ffmpeg: '7.0' },
    });
    for (const explanation of explanations) {
      expect(explanation.decision, explanation.nodeId).toBe('cached');
      expect(explanation.cacheKey).toBe(previous[explanation.nodeId]?.cacheKey);
    }
  });

  it('recomputes the previous key from snapshot tools when tools are omitted', () => {
    const specs = sampleSpecs();
    const previous = previousSnapshots(specs, sampleInputHashes);
    const explanations = explainPlan(samplePlan(specs), {
      registry: fakeRegistry(),
      previous,
      currentInputHashes: copySampleInputHashes(),
    });
    const ingest = explanationFor(explanations, 'ingest-a');
    expect(ingest.decision).toBe('cached');
    expect(ingest.cacheKey).toBe(previous['ingest-a']?.cacheKey);
  });

  it('rejects a forced node id that is not in the plan as CR-E4204', () => {
    const error = catchCutwrightError(() =>
      explainPlan(samplePlan(), {
        registry: fakeRegistry(),
        forcedNodeIds: ['ghost'],
      }),
    );
    expect(error.finding.code).toBe('CR-E4204');
    expect(error.finding.message).toContain('ghost');
  });

  it('rejects a plan node whose kind is unknown as CR-E4401', () => {
    const plan: Plan = {
      nodes: [{ id: 'a-node', kind: 'no-such-kind', params: {}, inputs: {} }],
      edges: [],
      targets: ['a-node'],
    };
    const error = catchCutwrightError(() => explainPlan(plan, { registry: fakeRegistry() }));
    expect(error.finding.code).toBe('CR-E4401');
    expect(error.finding.message).toContain('no-such-kind');
  });

  it('rejects a hand-built plan whose kind declares one port as both required and optional', () => {
    // A hand-built plan never went through buildPlan or the registry,
    // so explainPlan must repeat the overlap guard itself: without
    // it, explainPlan would hash the port twice while the executor
    // hashes it once, and the two cache keys would desync silently.
    const overlappingKind = fakeNodeKind(
      'grade',
      { video: 'video', matte: 'matte' },
      { graded: 'video' },
      { optionalInputs: { matte: 'matte' } },
    );
    const customLookup: NodeKindLookup = {
      get: (kindName: string) => (kindName === 'grade' ? overlappingKind : undefined),
      list: () => [overlappingKind],
    };
    const plan: Plan = {
      nodes: [{ id: 'grade-a', kind: 'grade', params: {}, inputs: { video: 'source-a' } }],
      edges: [],
      targets: ['grade-a'],
    };
    const error = catchCutwrightError(() => explainPlan(plan, { registry: customLookup }));
    expect(error.finding.code).toBe('CR-E4203');
    expect(error.finding.message).toContain('"matte"');
    expect(error.finding.data).toMatchObject({ node: 'grade-a', kind: 'grade', port: 'matte' });
  });
});

describe('safeFilesystemName', () => {
  it('passes plain names through and escapes everything else injectively', () => {
    expect(safeFilesystemName('source-A')).toBe('source-A');
    expect(safeFilesystemName('')).toBe('_');
    expect(safeFilesystemName('../evil')).toBe('_2e_2e_2fevil');
    expect(safeFilesystemName('a/b')).toBe('a_2fb');
    expect(safeFilesystemName('a_2fb')).toBe('a_5f2fb');
    expect(safeFilesystemName('a:b')).toBe('a_3ab');
    expect(safeFilesystemName('café')).toBe('caf_c3_a9');
    const names = ['', '.', '..', 'a/b', 'a\\b', 'a_b', '_5f', 'x y'];
    const encoded = names.map((name) => safeFilesystemName(name));
    expect(new Set(encoded).size).toBe(names.length);
    for (const segment of encoded) {
      expect(segment).not.toContain('/');
      expect(segment).not.toContain('\\');
      expect(segment).not.toBe('.');
      expect(segment).not.toBe('..');
    }
  });
});
