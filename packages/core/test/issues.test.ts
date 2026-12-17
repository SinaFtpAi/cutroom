import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { IssueEvent } from '@cutwright/schema';

import type {
  Asset,
  ExecutePlanOptions,
  Finding,
  Frame,
  IssueFingerprintInput,
  NodeContext,
  NodeKind,
  PortType,
} from '../src/index.js';
import {
  CutwrightError,
  ISSUES_ARGUMENT_CODE,
  ISSUES_CORRUPT_CODE,
  IssueStore,
  NodeKindRegistry,
  buildPlan,
  executePlan,
  finding,
  fingerprintIssue,
  groupIssueEvents,
  issueEventInputForFinding,
  issueEventInputsForFindings,
  issueTitleSimilarity,
  makeIssueEvent,
  normaliseIssueMessage,
  outputAssetKey,
} from '../src/index.js';

/** Repository root, resolved from this test file (`packages/core/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** `@cutwright/core` package root, the working directory for append children. */
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Vitest CLI of the root workspace, used to spawn the append children. */
const vitestCliPath = join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');

/** Fixed instant the event factory stamps by default in these tests. */
const FIXED_AT = '2026-12-14T10:00:00.000Z';

/** Silent logger handed to every node context in these tests. */
const silentLogger = {
  debug: (): void => undefined,
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
};

/**
 * Fields {@link sampleEvent} lets a test replace on its valid default.
 */
interface SampleEventOverrides {
  /** Event id the factory stamps, when the test asserts on it. */
  id?: string;
  /** Timestamp the factory stamps, when the test asserts on ordering. */
  at?: string;
  /** Event text, which also feeds the fingerprint. */
  text?: string;
  /** Finding code on the event, which also feeds the fingerprint. */
  code?: string;
  /** Edit path recorded on the event. */
  edit?: string;
}

/**
 * Builds one valid issue event for store and grouping tests.
 *
 * @param overrides - Fields to replace on the valid default event.
 * @returns The built event, typed through the schema package.
 */
function sampleEvent(overrides: SampleEventOverrides = {}): IssueEvent {
  return makeIssueEvent(
    {
      source: 'run',
      kind: 'crash',
      code: overrides.code ?? 'CR-E4304',
      nodeKind: 'encode-final',
      nodeVersion: '1',
      presetFamily: 'demo/reel',
      ...(overrides.edit === undefined ? {} : { edit: overrides.edit }),
      text: overrides.text ?? 'Node "encode" failed.',
      data: { node: 'encode' },
    },
    {
      at: overrides.at ?? FIXED_AT,
      ...(overrides.id === undefined ? {} : { id: overrides.id }),
    },
  );
}

/**
 * One finished append child, as spawned by {@link spawnAppenderChild}.
 */
interface ChildOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Spawns one appender child as a fresh Vitest process running
 * `issues-child.test.ts`, which appends events into the shared store.
 * Four children run at once, so every assertion after they finish
 * proves cross-process appends lost no line.
 *
 * @param workspaceRoot - Shared store root all children write into.
 * @param childTag - Distinct tag each child uses for its event texts.
 * @returns The child's exit code and captured output.
 */
function spawnAppenderChild(workspaceRoot: string, childTag: string): Promise<ChildOutcome> {
  return new Promise<ChildOutcome>((resolvePromise, rejectPromise) => {
    const childProcess = spawn(
      process.execPath,
      [vitestCliPath, 'run', 'test/issues-child.test.ts'],
      {
        cwd: packageRoot,
        env: {
          ...process.env,
          CUTWRIGHT_ISSUES_CHILD_ROOT: workspaceRoot,
          CUTWRIGHT_ISSUES_CHILD_TAG: childTag,
          // The child must not inherit the parent coverage gate: it only
          // exercises a slice of the store, so coverage thresholds would
          // fail it for the wrong reason.
          COVERAGE_ENFORCE: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
        killSignal: 'SIGKILL',
      },
    );
    let stdout = '';
    let stderr = '';
    childProcess.stdout.setEncoding('utf8');
    childProcess.stderr.setEncoding('utf8');
    childProcess.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    childProcess.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    childProcess.on('error', rejectPromise);
    childProcess.on('close', (code) => {
      resolvePromise({ code, stdout, stderr });
    });
  });
}

describe('normaliseIssueMessage (P7.09)', () => {
  it('lowercases and collapses whitespace', () => {
    expect(normaliseIssueMessage('  FAILED   To\nRender  ')).toBe('failed to render');
  });

  it('replaces numbers, including decimals and Persian digits', () => {
    expect(normaliseIssueMessage('failed after 42 frames in 1.25 seconds')).toBe(
      'failed after <number> frames in <number> seconds',
    );
    expect(normaliseIssueMessage('فریم ۹۰ خراب شد')).toBe('فریم <number> خراب شد');
  });

  it('replaces absolute, relative and Windows paths', () => {
    expect(normaliseIssueMessage('missing /home/user/reels/a.mov here')).toBe(
      'missing <path> here',
    );
    expect(normaliseIssueMessage('missing presets/demo/reel.yaml here')).toBe(
      'missing <path> here',
    );
    expect(normaliseIssueMessage('missing C:\\Users\\user\\a.mov here')).toBe(
      'missing <path> here',
    );
  });

  it('replaces hashes and times', () => {
    const sha = 'a'.repeat(64);
    expect(normaliseIssueMessage(`blob ${sha} is gone`)).toBe('blob <hash> is gone');
    expect(normaliseIssueMessage('failed at 2026-12-14T10:00:00.000Z badly')).toBe(
      'failed at <time> badly',
    );
    expect(normaliseIssueMessage('failed at 12:34:56 badly')).toBe('failed at <time> badly');
    expect(normaliseIssueMessage('failed on 2026-12-14 badly')).toBe('failed on <time> badly');
  });

  it('is stable when numbers, paths and hashes change (property)', () => {
    const word = fc.constantFrom('failed', 'broken', 'missing', 'slow');
    const number = fc.integer({ min: 0, max: 1_000_000 });
    const pathPart = fc.stringMatching(/^[a-z][a-z0-9_-]{1,8}$/);
    const hash = fc
      .array(fc.constantFrom(...'0123456789abcdef'.split('')), { minLength: 64, maxLength: 64 })
      .map((chars) => chars.join(''));
    fc.assert(
      fc.property(
        word,
        number,
        pathPart,
        hash,
        number,
        (verb, firstNumber, folder, blobHash, secondNumber) => {
          const first = `${verb} after ${String(firstNumber)} frames in /home/${folder}/a-${String(secondNumber)}.mov blob ${blobHash} at 2026-12-14T10:00:00.000Z`;
          const second = `${verb} after ${String(secondNumber + 7)} frames in /home/other/b-${String(firstNumber)}.mov blob ${'b'.repeat(64)} at 2030-01-01T01:02:03.000Z`;
          return normaliseIssueMessage(first) === normaliseIssueMessage(second);
        },
      ),
      { seed: 20261214, numRuns: 200 },
    );
  });

  it('is idempotent (property)', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (text) => {
        const once = normaliseIssueMessage(text);
        return normaliseIssueMessage(once) === once;
      }),
      { seed: 20261215, numRuns: 200 },
    );
  });
});

describe('fingerprintIssue (P7.09, architecture section 16)', () => {
  it('gives two identical failures one fingerprint', () => {
    const input = {
      code: 'CR-E4304',
      nodeKind: 'encode-final',
      nodeVersion: '1',
      presetFamily: 'demo/reel',
      message: 'Node "encode" failed after 12 frames.',
    };
    expect(fingerprintIssue(input)).toBe(fingerprintIssue({ ...input }));
    expect(fingerprintIssue(input)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is stable under number, path, hash and time changes in the message', () => {
    const base = {
      code: 'CR-E4304',
      nodeKind: 'encode-final',
      nodeVersion: '1',
      presetFamily: 'demo/reel',
    };
    expect(
      fingerprintIssue({
        ...base,
        message: 'failed at /home/a/x.mov frame 12 blob ' + 'a'.repeat(64),
      }),
    ).toBe(
      fingerprintIssue({
        ...base,
        message: 'failed at /home/b/y.mov frame 99 blob ' + 'b'.repeat(64),
      }),
    );
  });

  it('differs when the code, node kind, node version or preset family differ', () => {
    const base = {
      code: 'CR-E4304',
      nodeKind: 'encode-final',
      nodeVersion: '1',
      presetFamily: 'demo/reel',
      message: 'Node failed.',
    };
    const basePrint = fingerprintIssue(base);
    expect(fingerprintIssue({ ...base, code: 'CR-E4305' })).not.toBe(basePrint);
    expect(fingerprintIssue({ ...base, nodeKind: 'punch' })).not.toBe(basePrint);
    expect(fingerprintIssue({ ...base, nodeVersion: '2' })).not.toBe(basePrint);
    expect(fingerprintIssue({ ...base, presetFamily: 'demo/story' })).not.toBe(basePrint);
    expect(fingerprintIssue({ ...base, message: 'Other failure.' })).not.toBe(basePrint);
  });

  it('ignores absent optional fields instead of hashing nulls', () => {
    // A caller object may carry explicit undefined optionals; the
    // fingerprint must hash exactly as if they were absent.
    const sparseInput: Record<string, unknown> = { message: 'Boom.' };
    sparseInput.code = undefined;
    sparseInput.nodeKind = undefined;
    expect(fingerprintIssue({ message: 'Boom.' })).toBe(
      fingerprintIssue(sparseInput as unknown as IssueFingerprintInput),
    );
    expect(fingerprintIssue({ message: 'Boom.' })).not.toBe(
      fingerprintIssue({ message: 'Boom.', code: 'CR-E4304' }),
    );
  });
});

describe('makeIssueEvent and finding conversion (P7.09)', () => {
  it('mints an id, stamps the time, and fingerprints the event', () => {
    const event = makeIssueEvent(
      {
        source: 'run',
        kind: 'crash',
        code: 'CR-E4304',
        nodeKind: 'encode-final',
        nodeVersion: '1',
        presetFamily: 'demo/reel',
        edit: '/workspace/edits/reel-01',
        run: 'run-current',
        text: 'Node "encode" failed.',
        data: { node: 'encode' },
      },
      { id: 'event-1', at: FIXED_AT },
    );
    expect(event.id).toBe('event-1');
    expect(event.at).toBe(FIXED_AT);
    expect(event.fingerprint).toBe(
      fingerprintIssue({
        code: 'CR-E4304',
        nodeKind: 'encode-final',
        nodeVersion: '1',
        presetFamily: 'demo/reel',
        message: 'Node "encode" failed.',
      }),
    );
    expect(event).not.toHaveProperty('nodeVersion');
    expect(event.data).toEqual({ node: 'encode', presetFamily: 'demo/reel' });
  });

  it('defaults data to an empty record', () => {
    const event = makeIssueEvent(
      { source: 'agent', kind: 'slowed', text: 'Slow.' },
      { id: 'event-2', at: FIXED_AT },
    );
    expect(event.data).toEqual({});
    expect(event.fingerprint).toBe(fingerprintIssue({ message: 'Slow.' }));
  });

  it('throws CR-E4703 for an invalid event input', () => {
    let caughtError: unknown = null;
    try {
      makeIssueEvent({ source: 'run', kind: 'crash', text: '', data: {} }, { at: FIXED_AT });
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(CutwrightError);
    if (caughtError instanceof CutwrightError) {
      expect(caughtError.finding.code).toBe(ISSUES_ARGUMENT_CODE);
    }
  });

  it('converts one finding into one event input per finding code', () => {
    const first = finding('CR-E7001', { message: 'Container check failed at frame 12.' });
    const sameCode = finding('CR-E7001', { message: 'Container check failed at frame 99.' });
    const otherCode = finding('CR-E7005', {
      message: 'Loudness check failed.',
      location: { frame: 30 as Frame, node: 'export-qa' },
    });
    const inputs = issueEventInputsForFindings([first, sameCode, otherCode], {
      source: 'qa',
      kind: 'wrong',
      nodeKind: 'export-qa',
      nodeVersion: '1',
      presetFamily: 'demo/reel',
      edit: '/workspace/edits/reel-01',
      run: 'run-1',
    });
    expect(inputs.map((input) => input.code)).toEqual(['CR-E7001', 'CR-E7005']);
    expect(inputs[0]?.text).toBe('Container check failed at frame 12.');
    expect(inputs[1]?.frame).toBe(30);
    const single = issueEventInputForFinding(first, { source: 'qa', kind: 'wrong' });
    expect(single.code).toBe('CR-E7001');
    expect(single.frame).toBeUndefined();
  });
});

describe('issueTitleSimilarity and groupIssueEvents (P7.09)', () => {
  it('scores identical titles 1 and unrelated titles near 0', () => {
    expect(issueTitleSimilarity('Caption failed.', 'Caption  FAILED.')).toBe(1);
    expect(issueTitleSimilarity('', '')).toBe(1);
    expect(issueTitleSimilarity('', 'abc')).toBe(0);
    expect(issueTitleSimilarity('abcd', 'abce')).toBeCloseTo(0.75);
    expect(issueTitleSimilarity('aaaa', 'bbbb')).toBe(0);
  });

  it('groups by fingerprint with count, first and last seen, and edits', () => {
    const first = sampleEvent({ text: 'Boom one.', at: '2026-01-01T00:00:00.000Z', edit: '/e1' });
    const other = sampleEvent({
      text: 'Completely different problem here.',
      at: '2026-02-01T00:00:00.000Z',
      code: 'CR-E7005',
      id: 'event-other',
    });
    // The second event shares the fingerprint only when its text and
    // fingerprint inputs match; rebuild it through the factory so the
    // group really is one fingerprint with two events.
    const secondBuilt = makeIssueEvent(
      {
        source: 'run',
        kind: 'crash',
        code: 'CR-E4304',
        nodeKind: 'encode-final',
        nodeVersion: '1',
        presetFamily: 'demo/reel',
        edit: '/e2',
        text: 'Boom one.',
        data: { node: 'encode' },
      },
      { id: 'event-second', at: '2026-03-01T00:00:00.000Z' },
    );
    expect(secondBuilt.fingerprint).toBe(first.fingerprint);
    const groups = groupIssueEvents([secondBuilt, other, first]);
    expect(groups).toHaveLength(2);
    const mainGroup = groups.find((group) => group.fingerprint === first.fingerprint);
    expect(mainGroup?.count).toBe(2);
    expect(mainGroup?.firstSeen).toBe(first.at);
    expect(mainGroup?.lastSeen).toBe('2026-03-01T00:00:00.000Z');
    expect(mainGroup?.edits).toEqual(['/e1', '/e2']);
    expect(mainGroup?.code).toBe('CR-E4304');
    expect(mainGroup?.nodeKind).toBe('encode-final');
    expect(mainGroup?.presetFamily).toBe('demo/reel');
    expect(mainGroup?.title).toBe('Boom one.');
  });

  it('flags near-duplicate titles at or above 0.8 and not below', () => {
    const first = makeIssueEvent(
      { source: 'agent', kind: 'wrong', text: 'Caption rendering failed on the reel.' },
      { id: 'near-1', at: FIXED_AT },
    );
    const second = makeIssueEvent(
      { source: 'agent', kind: 'wrong', text: 'Caption rendering failed on the reel!' },
      { id: 'near-2', at: FIXED_AT },
    );
    const far = makeIssueEvent(
      { source: 'agent', kind: 'wrong', text: 'Database connection refused outright.' },
      { id: 'far-1', at: FIXED_AT },
    );
    const groups = groupIssueEvents([first, second, far]);
    const firstGroup = groups.find((group) => group.fingerprint === first.fingerprint);
    const farGroup = groups.find((group) => group.fingerprint === far.fingerprint);
    expect(firstGroup?.nearDuplicates.map((pair) => pair.fingerprint)).toEqual([
      second.fingerprint,
    ]);
    expect(firstGroup?.nearDuplicates[0]?.ratio).toBeGreaterThanOrEqual(0.8);
    expect(farGroup?.nearDuplicates).toEqual([]);
  });
});

describe('IssueStore (P7.09)', () => {
  let workspaceDirectory = '';

  beforeEach(async () => {
    workspaceDirectory = await mkdtemp(join(tmpdir(), 'cutwright-issues-test-'));
  });

  afterEach(async () => {
    await rm(workspaceDirectory, { recursive: true, force: true });
  });

  it('appends events and reads them back in order', async () => {
    const store = new IssueStore(workspaceDirectory);
    const first = sampleEvent({ text: 'First.', id: 'store-1' });
    const second = sampleEvent({ text: 'Second.', id: 'store-2' });
    await store.append(first);
    await store.appendAll([second]);
    const readBack = await store.readAll();
    expect(readBack.map((event) => event.id)).toEqual(['store-1', 'store-2']);
    expect(readBack[0]).toEqual(first);
    const fileText = readFileSync(store.filePath, 'utf8');
    expect(fileText.endsWith('\n')).toBe(true);
    expect(fileText.trim().split('\n')).toHaveLength(2);
  });

  it('reads an untouched store as empty and creates the folder on append', async () => {
    const store = new IssueStore(workspaceDirectory);
    expect(await store.readAll()).toEqual([]);
    expect(existsSync(join(workspaceDirectory, '.cutwright'))).toBe(false);
    await store.append(sampleEvent());
    expect(existsSync(store.filePath)).toBe(true);
  });

  it('reports a corrupt line as CR-E4701 naming its line number', async () => {
    const store = new IssueStore(workspaceDirectory);
    await store.append(sampleEvent());
    writeFileSync(store.filePath, `${readFileSync(store.filePath, 'utf8')}not json\n`, 'utf8');
    let caughtError: unknown = null;
    try {
      await store.readAll();
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(CutwrightError);
    if (caughtError instanceof CutwrightError) {
      expect(caughtError.finding.code).toBe(ISSUES_CORRUPT_CODE);
      expect(caughtError.finding.message).toContain('Line 2');
    }
  });

  it('refuses to append a schema-invalid event with CR-E4703', async () => {
    const store = new IssueStore(workspaceDirectory);
    const invalid: IssueEvent = { ...sampleEvent(), fingerprint: 'short' };
    let caughtError: unknown = null;
    try {
      await store.append(invalid);
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(CutwrightError);
    if (caughtError instanceof CutwrightError) {
      expect(caughtError.finding.code).toBe(ISSUES_ARGUMENT_CODE);
    }
    expect(await store.readAll()).toEqual([]);
  });

  it('loses no line when four processes append at once', async () => {
    const childTags = ['alpha', 'beta', 'gamma', 'delta'];
    const outcomes = await Promise.all(
      childTags.map((childTag) => spawnAppenderChild(workspaceDirectory, childTag)),
    );
    for (const [index, outcome] of outcomes.entries()) {
      expect(
        outcome.code,
        `child ${childTags[index] ?? 'unknown'} stdout:\n${outcome.stdout}\nstderr:\n${outcome.stderr}`,
      ).toBe(0);
    }
    const store = new IssueStore(workspaceDirectory);
    const events = await store.readAll();
    expect(events).toHaveLength(48);
    const texts = new Set(events.map((event) => event.text));
    for (const childTag of childTags) {
      for (let iteration = 0; iteration < 12; iteration += 1) {
        expect(texts.has(`child ${childTag} event ${String(iteration)}`)).toBe(true);
      }
    }
    const ids = new Set(events.map((event) => event.id));
    expect(ids.size).toBe(48);
  }, 180_000);
});

/**
 * Builds one fake node kind for the executor hook tests: it writes one
 * output file per port, optionally adds findings, or throws.
 *
 * @param kind - Kind name to register.
 * @param findingsToAdd - Findings added to the sink on every execution.
 * @param shouldThrow - When true, execution rejects with a plain error.
 * @returns The fake kind, typed with unknown params.
 */
function fakeHookKind(
  kind: string,
  findingsToAdd: readonly Finding[],
  shouldThrow: boolean,
): NodeKind<unknown, Record<string, PortType>> {
  return {
    kind,
    version: '1',
    params: z.unknown(),
    inputs: { source: 'video' },
    outputs: { video: 'video' },
    resources: { memoryMb: 64 },
    deterministic: true,
    execute: (ctx: NodeContext<unknown>): Promise<Record<string, Asset>> => {
      for (const item of findingsToAdd) {
        ctx.findings.add({ ...item });
      }
      if (shouldThrow) {
        return Promise.reject(new Error('boom'));
      }
      writeFileSync(join(ctx.tmpDir, 'video.bin'), `${kind}-video`, 'utf8');
      const nodeId =
        typeof ctx.params === 'object' && ctx.params !== null
          ? ((ctx.params as { nodeId?: unknown }).nodeId as string)
          : kind;
      return Promise.resolve({
        video: {
          key: outputAssetKey(nodeId, 'video'),
          type: 'video',
          path: join(ctx.tmpDir, 'video.bin'),
          sha256: '',
          bytes: 11,
          producedBy: { node: nodeId, kind, kindVersion: '1', inputs: [] },
        },
      });
    },
  };
}

describe('executor issue hook (P7.09)', () => {
  let testDirectory = '';
  let editDirectory = '';
  let workDirectory = '';

  beforeEach(async () => {
    testDirectory = await mkdtemp(join(tmpdir(), 'cutwright-issue-hook-test-'));
    editDirectory = join(testDirectory, 'edit');
    workDirectory = join(testDirectory, 'work');
  });

  afterEach(async () => {
    await rm(testDirectory, { recursive: true, force: true });
  });

  /**
   * Options for one hook test run, wired to a store-backed sink.
   *
   * @param store - Issue store the sink appends to.
   * @returns Executor options with the issue sink installed.
   */
  function hookOptions(store: IssueStore): ExecutePlanOptions {
    return {
      registry: new NodeKindRegistry([]),
      editDir: editDirectory,
      workDir: workDirectory,
      jobs: 1,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      now: () => FIXED_AT,
      inputAssets: {
        'source-a': {
          key: 'source-a',
          type: 'video',
          path: 'source-a',
          sha256: 'a'.repeat(64),
          bytes: 0,
          producedBy: { node: 'external', kind: 'external', kindVersion: '0', inputs: [] },
        },
      },
      issueSink: {
        record: (event: IssueEvent): Promise<void> => store.append(event),
      },
      presetFamily: 'demo/reel',
    };
  }

  it('writes exactly one event when a seeded failing run fails a node', async () => {
    const store = new IssueStore(testDirectory);
    const kind = fakeHookKind('failing-fake', [], true);
    const registry = new NodeKindRegistry([kind]);
    const plan = buildPlan(
      [
        {
          id: 'failing-node',
          kind: 'failing-fake',
          params: { nodeId: 'failing-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      {
        externalAssets: [{ key: 'source-a', type: 'video', sha256: 'a'.repeat(64) }],
      },
    );
    await expect(
      executePlan(plan, { ...hookOptions(store), registry, runId: 'fail-hook-run' }),
    ).rejects.toBeInstanceOf(CutwrightError);
    const events = await store.readAll();
    expect(events).toHaveLength(1);
    expect(events[0]?.source).toBe('run');
    expect(events[0]?.kind).toBe('crash');
    expect(events[0]?.code).toBe('CR-E4304');
    expect(events[0]?.nodeKind).toBe('failing-fake');
    expect(events[0]?.run).toBe('fail-hook-run');
    expect(events[0]?.data).toMatchObject({ node: 'failing-node', presetFamily: 'demo/reel' });
  });

  it('writes one event per finding code when a run ends with error findings', async () => {
    const store = new IssueStore(testDirectory);
    const firstCode = finding('CR-E7001', { message: 'Container check failed.' });
    const sameCodeAgain = finding('CR-E7001', { message: 'Container check failed again.' });
    const otherCode = finding('CR-E7005', {
      message: 'Loudness check failed.',
      location: { node: 'qa-node', frame: 30 as Frame },
    });
    const kind = fakeHookKind('qa-fake', [firstCode, sameCodeAgain, otherCode], false);
    const registry = new NodeKindRegistry([kind]);
    const plan = buildPlan(
      [
        {
          id: 'qa-node',
          kind: 'qa-fake',
          params: { nodeId: 'qa-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      {
        externalAssets: [{ key: 'source-a', type: 'video', sha256: 'a'.repeat(64) }],
      },
    );
    const outcome = await executePlan(plan, { ...hookOptions(store), registry });
    expect(outcome.exitCode).toBe(0);
    const events = await store.readAll();
    expect(events.map((event) => event.code).sort()).toEqual(['CR-E7001', 'CR-E7005']);
    expect(events.every((event) => event.source === 'run' && event.kind === 'wrong')).toBe(true);
    const loudnessEvent = events.find((event) => event.code === 'CR-E7005');
    expect(loudnessEvent?.nodeKind).toBe('qa-fake');
    expect(loudnessEvent?.frame).toBe(30);
  });

  it('writes no event for a clean run, and a throwing sink never masks the outcome', async () => {
    const cleanStore = new IssueStore(testDirectory);
    const cleanKind = fakeHookKind('clean-fake', [], false);
    const registry = new NodeKindRegistry([cleanKind]);
    const plan = buildPlan(
      [
        {
          id: 'clean-node',
          kind: 'clean-fake',
          params: { nodeId: 'clean-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      {
        externalAssets: [{ key: 'source-a', type: 'video', sha256: 'a'.repeat(64) }],
      },
    );
    const outcome = await executePlan(plan, { ...hookOptions(cleanStore), registry });
    expect(outcome.exitCode).toBe(0);
    expect(await cleanStore.readAll()).toEqual([]);

    // A throwing sink on a run that does record events (error findings)
    // must not mask the outcome either.
    const qaKind = fakeHookKind(
      'qa-fake',
      [finding('CR-E7001', { message: 'Container check failed.' })],
      false,
    );
    const qaRegistry = new NodeKindRegistry([qaKind]);
    const qaPlan = buildPlan(
      [
        {
          id: 'qa-node',
          kind: 'qa-fake',
          params: { nodeId: 'qa-node' },
          inputs: { source: 'source-a' },
        },
      ],
      qaRegistry,
      {
        externalAssets: [{ key: 'source-a', type: 'video', sha256: 'a'.repeat(64) }],
      },
    );
    const outcomeWithBadSink = await executePlan(qaPlan, {
      ...hookOptions(cleanStore),
      registry: qaRegistry,
      runId: 'bad-sink-run',
      issueSink: {
        record: (): Promise<void> => Promise.reject(new Error('sink down')),
      },
    });
    expect(outcomeWithBadSink.exitCode).toBe(0);
    expect(outcomeWithBadSink.findings.map((item) => item.code)).toContain('CR-E7001');
  });

  it('still fails the run with the node error when the sink throws on a failure', async () => {
    const kind = fakeHookKind('failing-fake', [], true);
    const registry = new NodeKindRegistry([kind]);
    const plan = buildPlan(
      [
        {
          id: 'failing-node',
          kind: 'failing-fake',
          params: { nodeId: 'failing-node' },
          inputs: { source: 'source-a' },
        },
      ],
      registry,
      {
        externalAssets: [{ key: 'source-a', type: 'video', sha256: 'a'.repeat(64) }],
      },
    );
    let caughtError: unknown = null;
    try {
      await executePlan(plan, {
        ...hookOptions(new IssueStore(testDirectory)),
        registry,
        runId: 'bad-sink-fail-run',
        issueSink: {
          record: (): Promise<void> => Promise.reject(new Error('sink down')),
        },
      });
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(CutwrightError);
    if (caughtError instanceof CutwrightError) {
      expect(caughtError.finding.code).toBe('CR-E4304');
    }
  });
});
