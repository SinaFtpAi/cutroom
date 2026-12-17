import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_PRESSURE_THRESHOLDS,
  PressureGate,
  isClaimBlockedByPressure,
  parsePressureSomeAvg10,
  parsePressureThresholds,
  pressureBlockReason,
  readPressureSnapshot,
} from '../src/index.js';

/**
 * Pressure tests for the scheduler (P9.04, section 13): the scheduler
 * reads Linux PSI files every 10s in production; here fake files in a
 * temp directory stand in for `/proc/pressure`.
 */
let pressureRoot: string;

beforeEach(async () => {
  pressureRoot = await mkdtemp(join(tmpdir(), 'cutwright-pressure-'));
});

afterEach(async () => {
  await rm(pressureRoot, { recursive: true, force: true });
});

/**
 * Writes one fake PSI file.
 *
 * @param name - File name under the pressure folder, e.g. `cpu`.
 * @param someAvg10 - The `some avg10=` value to write.
 */
async function writePressureFile(name: string, someAvg10: number): Promise<void> {
  const content =
    `some avg10=${someAvg10.toFixed(2)} avg60=1.00 avg300=1.00 total=1000\n` +
    'full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n';
  // The reader joins the root with `pressure/`, mirroring `/proc/pressure`.
  const pressureDirectory = join(pressureRoot, 'pressure');
  await mkdir(pressureDirectory, { recursive: true });
  await writeFile(join(pressureDirectory, name), content, 'utf8');
}

describe('parsePressureSomeAvg10', () => {
  it('reads the some avg10 value and ignores the full line', () => {
    expect(
      parsePressureSomeAvg10('some avg10=12.50 avg60=1 total=9\nfull avg10=99 total=9\n'),
    ).toBe(12.5);
    expect(parsePressureSomeAvg10('full avg10=99 total=9\n')).toBe(0);
    expect(parsePressureSomeAvg10('')).toBe(0);
  });
});

describe('parsePressureThresholds (factory.yaml pressure block)', () => {
  it('reads all three advertised keys and defaults omitted ones', () => {
    expect(
      parsePressureThresholds({
        cpu_some_avg10: 55,
        memory_some_avg10: 12,
        io_some_avg10: 33,
      }),
    ).toEqual({ cpuSomeAvg10: 55, memorySomeAvg10: 12, ioSomeAvg10: 33 });
    expect(parsePressureThresholds(undefined)).toEqual(DEFAULT_PRESSURE_THRESHOLDS);
    expect(parsePressureThresholds({ cpu_some_avg10: 20 })).toEqual({
      ...DEFAULT_PRESSURE_THRESHOLDS,
      cpuSomeAvg10: 20,
    });
  });

  it('rejects unknown keys and invalid threshold values', () => {
    expect(() => parsePressureThresholds({ cpu_some_avg10: -1 })).toThrow(
      /pressure\.cpu_some_avg10/,
    );
    expect(() => parsePressureThresholds({ memory_some_avg10: 'high' })).toThrow(
      /pressure\.memory_some_avg10/,
    );
    expect(() => parsePressureThresholds({ io_some_avg10: Number.NaN })).toThrow(
      /pressure\.io_some_avg10/,
    );
    expect(() => parsePressureThresholds({ cpu_some_avg10: 40, cpu_avg10: 1 })).toThrow(
      /Unknown key 'cpu_avg10' at pressure/,
    );
    expect(() => parsePressureThresholds([])).toThrow(/pressure must be an object/);
  });
});

describe('readPressureSnapshot with fake pressure files', () => {
  it('reads cpu, memory and io some-avg10 values', async () => {
    await writePressureFile('cpu', 55);
    await writePressureFile('memory', 1);
    await writePressureFile('io', 2);
    await expect(readPressureSnapshot(pressureRoot)).resolves.toEqual({
      cpuSomeAvg10: 55,
      memorySomeAvg10: 1,
      ioSomeAvg10: 2,
    });
  });

  it('treats a missing pressure file as zero pressure', async () => {
    await writePressureFile('cpu', 55);
    const snapshot = await readPressureSnapshot(pressureRoot);
    expect(snapshot.memorySomeAvg10).toBe(0);
    expect(snapshot.ioSomeAvg10).toBe(0);
  });
});

describe('pressure blocking (section 13)', () => {
  it('uses the factory.yaml default thresholds', () => {
    expect(DEFAULT_PRESSURE_THRESHOLDS).toEqual({
      cpuSomeAvg10: 40,
      memorySomeAvg10: 10,
      ioSomeAvg10: 30,
    });
  });

  it('blocks heavy and background claims above a threshold, nothing at it', async () => {
    await writePressureFile('cpu', 55);
    await writePressureFile('memory', 0);
    await writePressureFile('io', 0);
    const snapshot = await readPressureSnapshot(pressureRoot);
    expect(isClaimBlockedByPressure('heavy', false, snapshot)).toBe(true);
    expect(isClaimBlockedByPressure('light', true, snapshot)).toBe(true);
    expect(isClaimBlockedByPressure('light', false, snapshot)).toBe(false);
    expect(isClaimBlockedByPressure('render', false, snapshot)).toBe(false);
    expect(pressureBlockReason(snapshot)).toContain('55');

    const atThreshold = { ...snapshot, cpuSomeAvg10: 40 };
    expect(isClaimBlockedByPressure('heavy', false, atThreshold)).toBe(false);
    expect(pressureBlockReason(atThreshold)).toBeNull();
  });

  it('names the Queue-page reason with the resource that is above its threshold', () => {
    const reason = pressureBlockReason({ cpuSomeAvg10: 1, memorySomeAvg10: 25, ioSomeAvg10: 1 });
    expect(reason).toContain('memory');
    expect(reason).toContain('paused');
  });
});

describe('PressureGate', () => {
  it('refreshes from the files and unblocks when pressure falls', async () => {
    await writePressureFile('cpu', 90);
    await writePressureFile('memory', 0);
    await writePressureFile('io', 0);
    const gate = new PressureGate({ root: pressureRoot });
    const snapshot = await gate.refresh();
    expect(snapshot.cpuSomeAvg10).toBe(90);
    expect(gate.blockedReason).not.toBeNull();
    expect(gate.isBlocked('heavy', false)).toBe(true);

    await writePressureFile('cpu', 1);
    await gate.refresh();
    expect(gate.blockedReason).toBeNull();
    expect(gate.isBlocked('heavy', false)).toBe(false);
  });
});
