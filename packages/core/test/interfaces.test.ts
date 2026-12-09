import { describe, expect, expectTypeOf, it } from 'vitest';

import type { Preset } from '@cutroom/schema';

import type {
  Asset,
  CacheKeyInput,
  Envelope,
  Finding,
  FindingSink,
  Frame,
  FrameRange,
  LockHandle,
  Locks,
  Logger,
  NodeContext,
  NodeKind,
  NodeSpec,
  Plan,
  PortType,
  Rate,
  Resolved,
  Severity,
} from '../src/index.js';
import {
  CutroomError,
  FINDINGS,
  cacheKey,
  frameToSeconds,
  notImplemented,
  resolvePreset,
  secondsToFrame,
} from '../src/index.js';
import { cacheKey as cacheKeyFromCacheModule } from '../src/cache.js';

/**
 * Runs a stub and asserts it throws the registered not-implemented finding.
 *
 * @param run - The stub call expected to throw CR-E0001.
 */
function expectNotImplemented(run: () => unknown): void {
  let caughtError: unknown = null;
  try {
    run();
  } catch (error) {
    caughtError = error;
  }
  expect(caughtError).toBeInstanceOf(CutroomError);
  if (caughtError instanceof CutroomError) {
    expect(caughtError.finding.code).toBe('CR-E0001');
    expect(caughtError.finding.severity).toBe('error');
    const registryEntry = FINDINGS['CR-E0001'];
    expect(registryEntry?.severity).toBe('error');
    expect(registryEntry?.title).toBeTypeOf('string');
    expect(registryEntry?.hint).toBeTypeOf('string');
  }
}

/**
 * One plausible cache-key input; the stub must refuse it, not hash anything.
 */
const cacheKeyInput: CacheKeyInput = {
  kind: 'captions',
  kindVersion: '1',
  params: { style: 'band' },
  inputs: ['a'.repeat(64)],
  tools: { ffmpeg: '7.0' },
};

describe('@cutroom/core frozen shapes (architecture section 4)', () => {
  it('types Frame as a branded non-negative integer frame count', () => {
    expectTypeOf<Frame>().toEqualTypeOf<number & { readonly __brand: 'Frame' }>();
    expectTypeOf<Rate>().toEqualTypeOf<{ num: number; den: number }>();
    expectTypeOf<FrameRange>().toEqualTypeOf<{ start: Frame; end: Frame }>();
    expectTypeOf(secondsToFrame).toEqualTypeOf<
      (seconds: number, rate: Rate, round: 'floor' | 'ceil' | 'nearest') => Frame
    >();
    expectTypeOf(frameToSeconds).toEqualTypeOf((frame: Frame, rate: Rate) => 0);
  });

  it('types findings, locations and the registry exactly as section 4', () => {
    expectTypeOf<Severity>().toEqualTypeOf<'error' | 'warning' | 'info'>();
    expectTypeOf<Finding['code']>().toEqualTypeOf<string>();
    expectTypeOf<Finding['data']>().toEqualTypeOf<Record<string, unknown> | undefined>();
    expectTypeOf<FINDINGS>().toEqualTypeOf<
      Record<string, { severity: Severity; title: string; hint: string }>
    >();
    expectTypeOf<CutroomError>().toExtend<Error>();
    expectTypeOf<InstanceType<typeof CutroomError>['finding']>().toEqualTypeOf<Finding>();
  });

  it('types the JSON envelope exactly as section 4', () => {
    expectTypeOf<Envelope<string>>().toEqualTypeOf<{
      ok: boolean;
      command: string;
      version: string;
      durationMs: number;
      result?: string;
      findings: Finding[];
    }>();
  });

  it('types ports, assets, node specs and plans exactly as section 4', () => {
    expectTypeOf<PortType>().toEqualTypeOf<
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
      | 'report'
    >();
    expectTypeOf<Asset['producedBy']>().toEqualTypeOf<{
      node: string;
      kind: string;
      kindVersion: string;
      inputs: string[];
    }>();
    expectTypeOf<NodeSpec<{ gainDb: number }>>().toEqualTypeOf<{
      id: string;
      kind: string;
      params: { gainDb: number };
      inputs: Record<string, string>;
    }>();
    expectTypeOf<Plan>().toEqualTypeOf<{
      nodes: NodeSpec<unknown>[];
      edges: Array<[from: string, to: string]>;
      targets: string[];
    }>();
    expectTypeOf<CacheKeyInput>().toEqualTypeOf<{
      kind: string;
      kindVersion: string;
      params: unknown;
      inputs: string[];
      tools: Record<string, string>;
    }>();
  });

  it('types node kinds and contexts with the section 4 ports and resources', () => {
    type Params = { gainDb: number };
    type Outputs = { out: 'audio' };
    expectTypeOf<NodeKind<Params, Outputs>['resources']>().toEqualTypeOf<{
      heavy?: boolean;
      gpu?: 'required' | 'optional';
      memoryMb: number;
      decoders4k?: number;
    }>();
    expectTypeOf<NodeKind<Params, Outputs>['execute']>().toEqualTypeOf<
      (ctx: NodeContext<Params>) => Promise<Record<keyof Outputs, Asset>>
    >();
    expectTypeOf<NodeContext<Params>['log']>().toEqualTypeOf<Logger>();
    expectTypeOf<NodeContext<Params>['findings']>().toEqualTypeOf<FindingSink>();
    expectTypeOf<NodeContext<Params>['locks']>().toEqualTypeOf<Locks>();
    expectTypeOf<NodeContext<Params>['signal']>().toEqualTypeOf<AbortSignal>();
  });

  it('types locks as async, abortable heavy, GPU and run-lock acquisition', () => {
    expectTypeOf<Locks['acquireHeavy']>().toEqualTypeOf<
      (signal: AbortSignal) => Promise<LockHandle>
    >();
    expectTypeOf<Locks['acquireGpu']>().toEqualTypeOf<
      (signal: AbortSignal) => Promise<LockHandle>
    >();
    expectTypeOf<Locks['acquireRunLock']>().toEqualTypeOf<
      (editDir: string, signal: AbortSignal) => Promise<LockHandle>
    >();
    expectTypeOf<LockHandle['path']>().toEqualTypeOf<string>();
    expectTypeOf<LockHandle['release']>().toEqualTypeOf<() => Promise<void>>();
  });

  it('types preset resolution returning the schema Preset with origins', () => {
    expectTypeOf(resolvePreset).toEqualTypeOf<
      (layers: Array<{ name: string; data: unknown }>) => Resolved<Preset>
    >();
    expectTypeOf<Resolved<Preset>['origin']>().toEqualTypeOf<
      Record<string, 'base' | 'creator' | 'edit' | string>
    >();
  });

  it('registers CR-E0001 as the not-implemented finding', () => {
    const finding = notImplemented('secondsToFrame');
    expect(finding).toMatchObject({ code: 'CR-E0001', severity: 'error' });
    expect(finding.message).toContain('secondsToFrame');
    expect(FINDINGS[finding.code]?.title).toBeTypeOf('string');
  });

  it('carries its finding and cause on CutroomError', () => {
    const finding = notImplemented('demo operation');
    const plain = new CutroomError(finding);
    expect(plain.finding).toBe(finding);
    expect(plain.message).toBe(finding.message);
    expect(plain.name).toBe('CutroomError');
    const rootCause = new Error('root cause');
    const wrapped = new CutroomError(finding, { cause: rootCause });
    expect(wrapped.cause).toBe(rootCause);
  });

  it('re-exports cacheKey from the cache module named in the task files', () => {
    expect(cacheKeyFromCacheModule).toBe(cacheKey);
  });

  it('stubs every section 4 function with CR-E0001 until its own task lands', () => {
    const rate: Rate = { num: 30, den: 1 };
    // No branded Frame can be minted until P1.02 implements the conversion,
    // so the stub test casts a plain integer to exercise the refusal.
    const frame = 90 as Frame;
    expectNotImplemented(() => secondsToFrame(3, rate, 'nearest'));
    expectNotImplemented(() => frameToSeconds(frame, rate));
    expectNotImplemented(() => cacheKey(cacheKeyInput));
    expectNotImplemented(() => resolvePreset([{ name: 'base/reel', data: {} }]));
  });
});
