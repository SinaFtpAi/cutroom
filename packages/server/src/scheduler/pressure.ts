import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { JobPool } from '@cutwright/db';

import { throwSchedulerConfigError } from './slots.js';

/**
 * Host-pressure handling for the scheduler (P9.04,
 * `plan/architecture.md` section 13; `plan/factory.md` section 4a
 * "Living on a shared machine"): every 10 seconds the scheduler reads
 * Linux pressure stall information (PSI) and, while any `some avg10`
 * sits above its `factory.yaml` threshold, claims no heavy or
 * background job. Running jobs are never killed for pressure; the gate
 * only stops new claims, and its reason shows on the Queue page.
 */

/**
 * PSI `some avg10` thresholds above which claims pause, mirroring
 * `factory.yaml` pressure keys (`cpu_some_avg10`, and so on).
 */
export interface PressureThresholds {
  cpuSomeAvg10: number;
  memorySomeAvg10: number;
  ioSomeAvg10: number;
}

/**
 * The `factory.yaml` defaults (section 17).
 */
export const DEFAULT_PRESSURE_THRESHOLDS: PressureThresholds = {
  cpuSomeAvg10: 40,
  memorySomeAvg10: 10,
  ioSomeAvg10: 30,
};

/** Allowed keys of the `pressure` block in `factory.yaml`. */
const PRESSURE_CONFIG_KEYS = ['cpu_some_avg10', 'memory_some_avg10', 'io_some_avg10'] as const;

/**
 * Reads one non-negative numeric threshold from the `pressure` block.
 *
 * @param record - Parsed `pressure` block.
 * @param key - YAML key name.
 * @param fallback - Default when the key is absent.
 * @returns The validated threshold.
 */
function pressureThreshold(
  record: Record<string, unknown>,
  key: (typeof PRESSURE_CONFIG_KEYS)[number],
  fallback: number,
): number {
  const value = record[key];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throwSchedulerConfigError(`pressure.${key} must be a finite non-negative number.`);
  }
  return value;
}

/**
 * Parses the `factory.yaml` `pressure` block into scheduler thresholds.
 * Missing keys use {@link DEFAULT_PRESSURE_THRESHOLDS}; unknown keys and
 * invalid values throw CR-E9602 so a typo cannot silently disable
 * pressure back-off.
 *
 * @param value - Parsed `pressure` value, or undefined for defaults.
 * @returns The validated thresholds.
 */
export function parsePressureThresholds(value?: unknown): PressureThresholds {
  if (value === undefined) {
    return { ...DEFAULT_PRESSURE_THRESHOLDS };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throwSchedulerConfigError('pressure must be an object of threshold numbers.');
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    if (!(PRESSURE_CONFIG_KEYS as readonly string[]).includes(key)) {
      throwSchedulerConfigError(
        `Unknown key '${key}' at pressure; use ${PRESSURE_CONFIG_KEYS.join(', ')}.`,
      );
    }
  }
  return {
    cpuSomeAvg10: pressureThreshold(
      record,
      'cpu_some_avg10',
      DEFAULT_PRESSURE_THRESHOLDS.cpuSomeAvg10,
    ),
    memorySomeAvg10: pressureThreshold(
      record,
      'memory_some_avg10',
      DEFAULT_PRESSURE_THRESHOLDS.memorySomeAvg10,
    ),
    ioSomeAvg10: pressureThreshold(
      record,
      'io_some_avg10',
      DEFAULT_PRESSURE_THRESHOLDS.ioSomeAvg10,
    ),
  };
}

/**
 * One PSI reading: each resource's `some avg10` stall percentage.
 */
export interface PressureSnapshot {
  cpuSomeAvg10: number;
  memorySomeAvg10: number;
  ioSomeAvg10: number;
}

/**
 * Parses the `some avg10=` value from one PSI file's contents. Files
 * hold a `some` line and a `full` line; only `some` counts. A file
 * without a parseable `some` line reads as zero pressure.
 *
 * @param text - The PSI file contents.
 * @returns The `some avg10` value, or 0 when absent.
 */
export function parsePressureSomeAvg10(text: string): number {
  for (const line of text.split('\n')) {
    if (!line.startsWith('some ')) {
      continue;
    }
    const match = /avg10=([0-9]+(?:\.[0-9]+)?)/u.exec(line);
    if (match?.[1] !== undefined) {
      return Number(match[1]);
    }
  }
  return 0;
}

/**
 * Reads one PSI file, treating a missing file as zero pressure: the
 * scheduler also runs where `/proc/pressure` is absent (containers,
 * non-Linux hosts), and absent pressure data must not pause the factory.
 *
 * @param path - The PSI file path.
 * @returns The file's `some avg10` value.
 */
async function readPressureFile(path: string): Promise<number> {
  try {
    return parsePressureSomeAvg10(await readFile(path, 'utf8'));
  } catch {
    return 0;
  }
}

/**
 * Reads the host's current PSI snapshot.
 *
 * @param procRoot - Folder holding `pressure/`; `/proc` in production,
 *   a fixture folder in tests with fake pressure files.
 * @returns The snapshot across cpu, memory and io.
 */
export async function readPressureSnapshot(procRoot = '/proc'): Promise<PressureSnapshot> {
  const pressureDirectory = join(procRoot, 'pressure');
  const [cpuSomeAvg10, memorySomeAvg10, ioSomeAvg10] = await Promise.all([
    readPressureFile(join(pressureDirectory, 'cpu')),
    readPressureFile(join(pressureDirectory, 'memory')),
    readPressureFile(join(pressureDirectory, 'io')),
  ]);
  return { cpuSomeAvg10, memorySomeAvg10, ioSomeAvg10 };
}

/**
 * Explains a pressure block for the Queue page, or says there is none.
 * "Above" is strict: a reading exactly at its threshold still claims.
 *
 * @param snapshot - The current reading.
 * @param thresholds - The pause thresholds.
 * @returns A one-line reason naming the busiest resource, or null.
 */
export function pressureBlockReason(
  snapshot: PressureSnapshot,
  thresholds: PressureThresholds = DEFAULT_PRESSURE_THRESHOLDS,
): string | null {
  const checks: { resource: string; value: number; threshold: number }[] = [
    { resource: 'cpu', value: snapshot.cpuSomeAvg10, threshold: thresholds.cpuSomeAvg10 },
    {
      resource: 'memory',
      value: snapshot.memorySomeAvg10,
      threshold: thresholds.memorySomeAvg10,
    },
    { resource: 'io', value: snapshot.ioSomeAvg10, threshold: thresholds.ioSomeAvg10 },
  ];
  for (const check of checks) {
    if (check.value > check.threshold) {
      return (
        `${check.resource} pressure ${check.value.toFixed(1)} is above its threshold ` +
        `${String(check.threshold)}; heavy and background jobs are paused.`
      );
    }
  }
  return null;
}

/**
 * Whether a claim must wait for pressure to fall: heavy-pool jobs and
 * background jobs pause, everything else keeps running.
 *
 * @param pool - The pool being claimed from.
 * @param background - Whether the candidate job is background work.
 * @param snapshot - The current PSI reading.
 * @param thresholds - The pause thresholds.
 * @returns True when this claim is pressure-blocked.
 */
export function isClaimBlockedByPressure(
  pool: JobPool,
  background: boolean,
  snapshot: PressureSnapshot,
  thresholds: PressureThresholds = DEFAULT_PRESSURE_THRESHOLDS,
): boolean {
  if (pressureBlockReason(snapshot, thresholds) === null) {
    return false;
  }
  return pool === 'heavy' || background;
}

/**
 * The scheduler's remembered pressure reading. Production refreshes it
 * every 10 seconds; claiming code reads {@link PressureGate.blockedReason}
 * synchronously between refreshes, so a claim never waits on the disk.
 */
export class PressureGate {
  readonly #thresholds: PressureThresholds;
  readonly #root: string;
  #snapshot: PressureSnapshot | null = null;

  /**
   * @param options - Thresholds and PSI root (mostly for tests).
   */
  constructor(options: { thresholds?: PressureThresholds; root?: string } = {}) {
    this.#thresholds = options.thresholds ?? DEFAULT_PRESSURE_THRESHOLDS;
    this.#root = options.root ?? '/proc';
  }

  /**
   * The latest reading, or null before the first refresh.
   *
   * @returns The snapshot.
   */
  get snapshot(): PressureSnapshot | null {
    return this.#snapshot;
  }

  /**
   * Why claims are paused right now, for the Queue page.
   *
   * @returns The reason line, or null when claims flow.
   */
  get blockedReason(): string | null {
    if (this.#snapshot === null) {
      return null;
    }
    return pressureBlockReason(this.#snapshot, this.#thresholds);
  }

  /**
   * Whether a claim from `pool` for the given job kind must wait.
   *
   * @param pool - The pool being claimed from.
   * @param background - Whether the candidate job is background work.
   * @returns True when pressure pauses this claim.
   */
  isBlocked(pool: JobPool, background: boolean): boolean {
    if (this.#snapshot === null) {
      return false;
    }
    return isClaimBlockedByPressure(pool, background, this.#snapshot, this.#thresholds);
  }

  /**
   * Re-reads the PSI files and remembers the new snapshot.
   *
   * @returns The fresh snapshot.
   */
  async refresh(): Promise<PressureSnapshot> {
    this.#snapshot = await readPressureSnapshot(this.#root);
    return this.#snapshot;
  }

  /**
   * Starts the 10-second refresh cycle of section 13.
   *
   * @param intervalMs - Refresh interval; 10s in production.
   * @returns A stop function that clears the timer.
   */
  start(intervalMs = 10_000): () => void {
    const timer = setInterval(() => {
      void this.refresh();
    }, intervalMs);
    timer.unref();
    return () => {
      clearInterval(timer);
    };
  }
}
