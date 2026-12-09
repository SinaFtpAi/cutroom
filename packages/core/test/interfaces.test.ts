import { describe, expect, expectTypeOf, it } from 'vitest';

import type { Preset } from '@cutroom/schema';
import type { ZodType } from 'zod';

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
  Location,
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
    expectTypeOf(frameToSeconds).toEqualTypeOf<(frame: Frame, rate: Rate) => number>();
  });

  it('types findings, locations and the registry exactly as section 4', () => {
    expectTypeOf<Severity>().toEqualTypeOf<'error' | 'warning' | 'info'>();
    expectTypeOf<Location>().toEqualTypeOf<{
      file?: string;
      line?: number;
      column?: number;
      keyPath?: string;
      frame?: Frame;
      seconds?: number;
      node?: string;
      selector?: string;
    }>();
    expectTypeOf<Finding>().toEqualTypeOf<{
      code: string;
      severity: Severity;
      message: string;
      hint: string;
      location?: Location;
      docs?: string;
      data?: Record<string, unknown>;
    }>();
    expectTypeOf<Finding['code']>().toEqualTypeOf<string>();
    expectTypeOf<Finding['data']>().toEqualTypeOf<Record<string, unknown> | undefined>();
    expectTypeOf<typeof FINDINGS>().toEqualTypeOf<
      Record<string, { severity: Severity; title: string; hint: string }>
    >();
    expectTypeOf<CutroomError>().toExtend<Error>();
    expectTypeOf<InstanceType<typeof CutroomError>['finding']>().toEqualTypeOf<Finding>();
  });

  it('types the logger and finding sink a node context carries', () => {
    expectTypeOf<Logger>().toEqualTypeOf<{
      debug(message: string, meta?: Record<string, unknown>): void;
      info(message: string, meta?: Record<string, unknown>): void;
      warn(message: string, meta?: Record<string, unknown>): void;
      error(message: string, meta?: Record<string, unknown>): void;
    }>();
    expectTypeOf<Logger['debug']>().toEqualTypeOf<
      (message: string, meta?: Record<string, unknown>) => void
    >();
    expectTypeOf<Logger['info']>().toEqualTypeOf<
      (message: string, meta?: Record<string, unknown>) => void
    >();
    expectTypeOf<Logger['warn']>().toEqualTypeOf<
      (message: string, meta?: Record<string, unknown>) => void
    >();
    expectTypeOf<Logger['error']>().toEqualTypeOf<
      (message: string, meta?: Record<string, unknown>) => void
    >();
    expectTypeOf<FindingSink>().toEqualTypeOf<{
      add(finding: Finding): void;
    }>();
    expectTypeOf<FindingSink['add']>().toEqualTypeOf<(finding: Finding) => void>();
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
    expectTypeOf<Asset>().toEqualTypeOf<{
      key: string;
      type: PortType;
      path: string;
      sha256: string;
      bytes: number;
      producedBy: { node: string; kind: string; kindVersion: string; inputs: string[] };
    }>();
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
      edges: [from: string, to: string][];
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
    expectTypeOf<NodeKind<{ gainDb: number }, { out: 'audio' }>['kind']>().toEqualTypeOf<string>();
    expectTypeOf<
      NodeKind<{ gainDb: number }, { out: 'audio' }>['version']
    >().toEqualTypeOf<string>();
    expectTypeOf<NodeKind<{ gainDb: number }, { out: 'audio' }>['params']>().toEqualTypeOf<
      ZodType<{ gainDb: number }>
    >();
    expectTypeOf<NodeKind<{ gainDb: number }, { out: 'audio' }>['inputs']>().toEqualTypeOf<
      Record<string, PortType>
    >();
    expectTypeOf<NodeKind<{ gainDb: number }, { out: 'audio' }>['outputs']>().toEqualTypeOf<{
      out: 'audio';
    }>();
    expectTypeOf<
      NodeKind<{ gainDb: number }, { out: 'audio' }>['deterministic']
    >().toEqualTypeOf<boolean>();
    expectTypeOf<NodeKind<{ gainDb: number }, { out: 'audio' }>['humanGate']>().toEqualTypeOf<
      boolean | undefined
    >();
    expectTypeOf<NodeKind<{ gainDb: number }, { out: 'audio' }>['resources']>().toEqualTypeOf<{
      heavy?: boolean;
      gpu?: 'required' | 'optional';
      memoryMb: number;
      decoders4k?: number;
    }>();
    expectTypeOf<NodeKind<{ gainDb: number }, { out: 'audio' }>['execute']>().toEqualTypeOf<
      (ctx: NodeContext<{ gainDb: number }>) => Promise<Record<'out', Asset>>
    >();
    expectTypeOf<NodeContext<{ gainDb: number }>['log']>().toEqualTypeOf<Logger>();
    expectTypeOf<NodeContext<{ gainDb: number }>['findings']>().toEqualTypeOf<FindingSink>();
    expectTypeOf<NodeContext<{ gainDb: number }>['locks']>().toEqualTypeOf<Locks>();
    expectTypeOf<NodeContext<{ gainDb: number }>['signal']>().toEqualTypeOf<AbortSignal>();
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
      (layers: { name: string; data: unknown }[]) => Resolved<Preset>
    >();
    expectTypeOf<Resolved<Preset>['origin']>().toEqualTypeOf<Record<string, string>>();
  });

  it('registers CR-E0001 as the not-implemented finding', () => {
    const finding = notImplemented('secondsToFrame');
    expect(finding).toMatchObject({ code: 'CR-E0001', severity: 'error' });
    expect(finding.message).toContain('secondsToFrame');
    expect(FINDINGS[finding.code]?.title).toBeTypeOf('string');
    expect(finding.hint).toBe(FINDINGS[finding.code]?.hint);
    expect(finding.severity).toBe(FINDINGS[finding.code]?.severity);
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

  it('stubs the remaining section 4 functions with CR-E0001 until their own tasks land', () => {
    // secondsToFrame and frameToSeconds stopped stubbing in P1.02 and are
    // covered by test/time.test.ts; resolvePreset stopped stubbing in P1.06
    // and is covered by test/preset.test.ts (an empty layer is an incomplete
    // preset, CR-E1103, not a stub). cacheKey is still owned by P1.08.
    expectNotImplemented(() => cacheKey(cacheKeyInput));
    let caughtError: unknown = null;
    try {
      resolvePreset([{ name: 'base/reel', data: {} }]);
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(CutroomError);
    if (caughtError instanceof CutroomError) {
      expect(caughtError.finding.code).toBe('CR-E1103');
    }
  });
});
