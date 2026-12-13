import type { NodeKind } from '@cutroom/core';
import { z } from 'zod';

/** Stub memory cap (removed when the real node lands). */
export const SFX_MEMORY_MB = 512;

/** Stub params schema (removed when the real node lands). */
export const SfxParamsSchema = z.strictObject({ sfx: z.array(z.unknown()).default([]) });

/** Stub params type (removed when the real node lands). */
export type SfxParams = z.infer<typeof SfxParamsSchema>;

/** Stub builder (removed when the real node lands). */
export function buildSfxArgs(): string[] {
  throw new Error('not implemented');
}

/** Stub guard (removed when the real node lands). */
export function assertSfxOutput(): void {
  throw new Error('not implemented');
}

/** Stub peak finder (removed when the real node lands). */
export function findPeakSample(): { index: number; amplitude: number } | null {
  return null;
}

/** Stub credits check (removed when the real node lands). */
export function isSoundCredited(): boolean {
  return false;
}

/** Stub peak measurer (removed when the real node lands). */
export async function measureSfxPeak(): Promise<{
  peakSeconds: number;
  peakAmplitude: number;
  sampleRate: number;
  sampleCount: number;
}> {
  throw new Error('not implemented');
}

/** Stub anchor resolver (removed when the real node lands). */
export function resolveSfxAnchorFrame(): number {
  throw new Error('not implemented');
}

/** Stub library resolver (removed when the real node lands). */
export async function resolveSfxSoundFile(): Promise<{ filePath: string; stem: string }> {
  throw new Error('not implemented');
}

/** Stub placement splitter (removed when the real node lands). */
export function sfxPlacementForPeak(): { delaySeconds: number; trimStartSeconds: number } {
  return { delaySeconds: 0, trimStartSeconds: 0 };
}

/** Stub node factory (removed when the real node lands). */
export function createSfxNode(): NodeKind<SfxParams, { video: 'video' }> {
  throw new Error('not implemented');
}

/** Stub node kind (removed when the real node lands). */
export const sfxNode: NodeKind<SfxParams, { video: 'video' }> = {
  kind: 'sfx',
  version: '1',
  params: SfxParamsSchema,
  inputs: { video: 'video' },
  outputs: { video: 'video' },
  resources: { memoryMb: 512 },
  deterministic: true,
  execute: () => Promise.reject(new Error('not implemented')),
};
