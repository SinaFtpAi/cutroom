import { describe, expect, it } from 'vitest';

import { z } from 'zod';

import type { NodeKind, PortType } from '../src/index.js';
import { CutwrightError, NodeKindRegistry } from '../src/index.js';

/**
 * Builds one fake node kind for registry tests; execution never happens.
 *
 * @param kind - Kind name to register.
 * @param options - Version override.
 * @returns The fake kind, typed as a kind with unknown params.
 */
function fakeNodeKind(
  kind: string,
  options: { version?: string } = {},
): NodeKind<unknown, Record<string, PortType>> {
  return {
    kind,
    version: options.version ?? '1',
    params: z.unknown(),
    inputs: {},
    outputs: { out: 'json' },
    resources: { memoryMb: 128 },
    deterministic: true,
    execute: () =>
      Promise.reject(new Error(`fake kind ${kind} does not execute in registry tests`)),
  };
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

describe('NodeKindRegistry (P1.09)', () => {
  it('registers kinds from the constructor and looks them up', () => {
    const registry = new NodeKindRegistry([fakeNodeKind('transcribe'), fakeNodeKind('ingest')]);
    expect(registry.size).toBe(2);
    expect(registry.has('ingest')).toBe(true);
    expect(registry.has('captions')).toBe(false);
    expect(registry.get('transcribe')?.kind).toBe('transcribe');
    expect(registry.get('captions')).toBeUndefined();
    expect(registry.require('ingest').kind).toBe('ingest');
  });

  it('lists kinds sorted by name regardless of registration order', () => {
    const registry = new NodeKindRegistry();
    registry.register(fakeNodeKind('mix')).register(fakeNodeKind('ingest'));
    registry.register(fakeNodeKind('captions'));
    expect(registry.list().map((kind) => kind.kind)).toEqual(['captions', 'ingest', 'mix']);
  });

  it('rejects registering the same kind twice as CR-E4203', () => {
    const registry = new NodeKindRegistry([fakeNodeKind('ingest')]);
    const error = catchCutwrightError(() => registry.register(fakeNodeKind('ingest')));
    expect(error.finding.code).toBe('CR-E4203');
    expect(error.finding.message).toContain('"ingest"');
    expect(error.finding.data).toMatchObject({ kind: 'ingest' });
  });

  it('rejects a kind with an empty name or version as CR-E4203', () => {
    const registry = new NodeKindRegistry();
    const emptyName = catchCutwrightError(() => registry.register(fakeNodeKind('')));
    expect(emptyName.finding.code).toBe('CR-E4203');
    const emptyVersion = catchCutwrightError(() =>
      registry.register(fakeNodeKind('ingest', { version: '' })),
    );
    expect(emptyVersion.finding.code).toBe('CR-E4203');
    expect(emptyVersion.finding.message).toContain('ingest');
  });

  it('require() reports an unknown kind as CR-E4401 with a suggestion', () => {
    const registry = new NodeKindRegistry([fakeNodeKind('transcribe')]);
    const error = catchCutwrightError(() => registry.require('transcrib'));
    expect(error.finding.code).toBe('CR-E4401');
    expect(error.finding.message).toContain('transcrib');
    expect(error.finding.data).toMatchObject({
      kind: 'transcrib',
      suggestions: ['transcribe'],
    });
  });
});
