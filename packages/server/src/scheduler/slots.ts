import { CutwrightError, finding } from '@cutwright/core';
import type { JobPool } from '@cutwright/db';

/**
 * Pool slot derivation (P9.04, section 13; factory section 4a): slots
 * come from `factory.yaml` pools, derived from the resource slice the
 * server runs in, never from the whole host. The heavy pool defaults
 * to one slot per 8 cores and never above what the memory allows:
 * with the largest node's memory per slot, running more heavy jobs
 * than RAM / max(node.memoryMb) could take the host down (C9).
 */

/**
 * The invalid-scheduler-configuration finding code (CR-E9602), thrown
 * for slot, threshold and bench settings a scheduler cannot run with.
 */
export const SCHEDULER_CONFIG_CODE = 'CR-E9602' as const;

/**
 * Builds the typed error every scheduler configuration check throws.
 *
 * @param message - What is wrong, naming the setting.
 * @returns The error to throw.
 */
function configError(message: string): CutwrightError {
  return new CutwrightError(
    finding(SCHEDULER_CONFIG_CODE, {
      // The finding title leads the message so logs that print only the
      // error text still name the problem class (CR-E9602).
      message: `Scheduler configuration is invalid: ${message}`,
      hint: 'Fix the named value in factory.yaml (pools, pressure or bench data), then restart cutwright serve.',
    }),
  );
}

/**
 * Throws the scheduler-configuration error.
 *
 * @param message - What is wrong, naming the setting.
 * @throws {CutwrightError} Always, with code CR-E9602.
 */
export function throwSchedulerConfigError(message: string): never {
  throw configError(message);
}

/**
 * The machine facts slot derivation reads. Callers measure the slice
 * the server actually runs in (its CPU quota and memory limit), not
 * the host's totals, per factory section 4a.
 */
export interface MachineCapacity {
  /** Effective cores available to the slice. */
  cores: number;
  /** Effective memory available to the slice, in megabytes. */
  totalMemoryMb: number;
  /** The largest memory any heavy-pool node may take, in megabytes. */
  maxNodeMemoryMb: number;
  /** Slice memory in megabytes, when the slice is smaller than the host. */
  sliceMemoryMb?: number;
  /** Explicit `factory.yaml` pools.<name>.slots, when configured. */
  configuredSlots?: number;
}

/**
 * Validates one configured slot count.
 *
 * @param pool - Pool the setting belongs to.
 * @param configuredSlots - The configured value.
 * @throws {CutwrightError} CR-E9602 when it is not a positive integer.
 */
function assertValidConfiguredSlots(pool: string, configuredSlots: number): void {
  if (!Number.isInteger(configuredSlots) || configuredSlots < 1) {
    throwSchedulerConfigError(
      `pools.${pool}.slots must be a positive whole number, got ${String(configuredSlots)}.`,
    );
  }
}

/**
 * Derives the heavy pool's slot count: the configured value when set,
 * else one slot per 8 cores (at least one), always capped by both the
 * slice memory and the total memory divided by the largest node's
 * memory, and never below one slot while any memory fits a node.
 *
 * @param capacity - The machine facts to derive from.
 * @returns The heavy slot count (at least 1 when a node fits in memory).
 * @throws {CutwrightError} CR-E9602 when cores or a memory fact is
 *   negative or non-finite, or configured slots are invalid.
 */
export function deriveHeavySlots(capacity: MachineCapacity): number {
  // NaN and Infinity would flow through the floor/min/max arithmetic
  // below and surface as a NaN slot count, so reject them (and
  // negatives) up front with the configuration error.
  for (const [name, value] of [
    ['cores', capacity.cores],
    ['totalMemoryMb', capacity.totalMemoryMb],
    ['maxNodeMemoryMb', capacity.maxNodeMemoryMb],
    ['sliceMemoryMb', capacity.sliceMemoryMb],
  ] as const) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      throwSchedulerConfigError(`${name} must be finite and non-negative, got ${String(value)}.`);
    }
  }
  if (capacity.configuredSlots !== undefined) {
    assertValidConfiguredSlots('heavy', capacity.configuredSlots);
  }
  const byCores = Math.max(Math.floor(capacity.cores / 8), 1);
  const requested = capacity.configuredSlots ?? byCores;
  const memoryMb = Math.min(
    capacity.totalMemoryMb,
    capacity.sliceMemoryMb ?? capacity.totalMemoryMb,
  );
  const byMemory =
    capacity.maxNodeMemoryMb > 0
      ? Math.max(Math.floor(memoryMb / capacity.maxNodeMemoryMb), 1)
      : requested;
  return Math.max(Math.min(requested, byMemory), 1);
}

/**
 * Derives any pool's slot count: heavy uses {@link deriveHeavySlots};
 * other pools use their configured slots, defaulting to one.
 *
 * @param pool - The pool to size.
 * @param capacity - The machine facts to derive from.
 * @returns The slot count.
 * @throws {CutwrightError} CR-E9602 for a non-positive configured value.
 */
export function derivePoolSlots(pool: JobPool, capacity: MachineCapacity): number {
  if (pool === 'heavy') {
    return deriveHeavySlots(capacity);
  }
  if (capacity.configuredSlots !== undefined) {
    assertValidConfiguredSlots(pool, capacity.configuredSlots);
    return capacity.configuredSlots;
  }
  return 1;
}
