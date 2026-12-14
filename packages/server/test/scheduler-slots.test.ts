import { describe, expect, it } from 'vitest';

import { deriveHeavySlots, derivePoolSlots } from '../src/index.js';

/**
 * Slot derivation tests (P9.04, section 13 and factory section 4a): the
 * heavy pool defaults to one slot per 8 cores, capped by the RAM the
 * largest node may use and by the resource slice; configured slots from
 * `factory.yaml` are honoured subject to the same safety caps.
 */
describe('deriveHeavySlots', () => {
  it('defaults to floor(cores / 8), at least 1', () => {
    expect(deriveHeavySlots({ cores: 16, totalMemoryMb: 65_536, maxNodeMemoryMb: 1024 })).toBe(2);
    expect(deriveHeavySlots({ cores: 64, totalMemoryMb: 65_536, maxNodeMemoryMb: 1024 })).toBe(8);
    expect(deriveHeavySlots({ cores: 4, totalMemoryMb: 65_536, maxNodeMemoryMb: 1024 })).toBe(1);
  });

  it('caps by total RAM divided by the largest node memory', () => {
    // 64 cores would give 8, but 8192MB / 4096MB allows only 2.
    expect(deriveHeavySlots({ cores: 64, totalMemoryMb: 8192, maxNodeMemoryMb: 4096 })).toBe(2);
  });

  it('caps by the slice memory when the slice is smaller than the host', () => {
    expect(
      deriveHeavySlots({
        cores: 64,
        totalMemoryMb: 65_536,
        maxNodeMemoryMb: 1024,
        sliceMemoryMb: 4096,
      }),
    ).toBe(4);
  });

  it('rejects negative or non-finite cores and memory facts with CR-E9602', () => {
    const valid = { cores: 16, totalMemoryMb: 65_536, maxNodeMemoryMb: 1024 } as const;
    for (const invalid of [
      { ...valid, cores: -1 },
      { ...valid, cores: Number.NaN },
      { ...valid, cores: Number.POSITIVE_INFINITY },
      { ...valid, totalMemoryMb: -1 },
      { ...valid, totalMemoryMb: Number.NaN },
      { ...valid, totalMemoryMb: Number.POSITIVE_INFINITY },
      { ...valid, maxNodeMemoryMb: -1 },
      { ...valid, maxNodeMemoryMb: Number.NaN },
      { ...valid, maxNodeMemoryMb: Number.POSITIVE_INFINITY },
      { ...valid, sliceMemoryMb: -1 },
      { ...valid, sliceMemoryMb: Number.NaN },
      { ...valid, sliceMemoryMb: Number.POSITIVE_INFINITY },
    ]) {
      expect(() => deriveHeavySlots(invalid)).toThrowError(/CR-E9602|Scheduler configuration/);
    }
    expect(() => derivePoolSlots('heavy', { ...valid, cores: Number.NaN })).toThrowError(
      /CR-E9602|Scheduler configuration/,
    );
  });

  it('honours configured slots but never above the safety caps', () => {
    expect(
      deriveHeavySlots({
        cores: 64,
        totalMemoryMb: 65_536,
        maxNodeMemoryMb: 1024,
        configuredSlots: 3,
      }),
    ).toBe(3);
    expect(
      deriveHeavySlots({
        cores: 64,
        totalMemoryMb: 8192,
        maxNodeMemoryMb: 4096,
        configuredSlots: 6,
      }),
    ).toBe(2);
  });
});

describe('derivePoolSlots', () => {
  it('uses configured slots for other pools and defaults to 1', () => {
    const machine = { cores: 16, totalMemoryMb: 65_536, maxNodeMemoryMb: 1024 };
    expect(derivePoolSlots('render', { ...machine, configuredSlots: 6 })).toBe(6);
    expect(derivePoolSlots('render', machine)).toBe(1);
    expect(derivePoolSlots('heavy', machine)).toBe(2);
  });

  it('rejects non-positive configured slots with CR-E9602', () => {
    const machine = { cores: 16, totalMemoryMb: 65_536, maxNodeMemoryMb: 1024 };
    expect(() => derivePoolSlots('render', { ...machine, configuredSlots: 0 })).toThrowError(
      /CR-E9602|Scheduler configuration/,
    );
  });
});
