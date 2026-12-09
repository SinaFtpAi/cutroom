import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  ENVELOPE_VERSION,
  EnvelopeSchema,
  envelope,
  finding,
  makeEnvelopeSchema,
} from '../src/index.js';
import type { Finding } from '../src/index.js';

/**
 * Builds one finding of the requested severity through the registry
 * builder, overriding severity and wording for the envelope cases.
 *
 * @param severity - Severity the envelope case needs.
 * @param message - Sentence the finding should carry.
 * @returns A finding with that severity and message.
 */
function sampleFinding(severity: Finding['severity'], message: string): Finding {
  return finding('CR-E1101', { severity, message, hint: 'Fix the key.' });
}

describe('envelope(command, result, findings, durationMs?)', () => {
  it('builds a successful envelope with result, version and duration', () => {
    const built = envelope('doctor', { toolsOk: true }, [], 42);

    expect(built).toEqual({
      ok: true,
      command: 'doctor',
      version: '0.1.0',
      durationMs: 42,
      result: { toolsOk: true },
      findings: [],
    });
    expect(built.version).toBe(ENVELOPE_VERSION);
  });

  it('defaults the duration to zero milliseconds', () => {
    expect(envelope('lint', { checked: 3 }, []).durationMs).toBe(0);
  });

  it('is ok with no findings and with warning or info findings only', () => {
    expect(envelope('lint', undefined, []).ok).toBe(true);
    expect(
      envelope('lint', undefined, [
        sampleFinding('warning', 'A key looks unusual.'),
        sampleFinding('info', 'A cache entry was reused.'),
      ]).ok,
    ).toBe(true);
  });

  it('is not ok when any finding is an error', () => {
    const built = envelope('lint', undefined, [
      sampleFinding('warning', 'A key looks unusual.'),
      sampleFinding('error', 'A key is not known.'),
      sampleFinding('info', 'A cache entry was reused.'),
    ]);

    expect(built.ok).toBe(false);
  });

  it('omits the result key when no result is given', () => {
    const built = envelope('lint', undefined, []);

    expect('result' in built).toBe(false);
    expect(built.result).toBeUndefined();
  });

  it('copies the findings list so later edits to the input do not leak in', () => {
    const findings = [sampleFinding('warning', 'A key looks unusual.')];

    const built = envelope('lint', undefined, findings);
    findings.push(sampleFinding('error', 'A key is not known.'));

    expect(built.findings).toHaveLength(1);
    expect(built.findings[0]?.severity).toBe('warning');
    expect(built.ok).toBe(true);
  });
});

describe('EnvelopeSchema', () => {
  it('validates an envelope with result and located findings', () => {
    const located = finding('CR-E1101', {
      message: 'The key "fpss" is not known here.',
      hint: 'Rename "fpss" to "fps".',
      location: { file: 'edit.yaml', line: 4, keyPath: 'format.fpss', seconds: 0 },
      data: { suggestion: 'fps' },
    });
    const built = envelope('lint', { checked: 1 }, [located], 7);

    expect(EnvelopeSchema.parse(built)).toEqual(built);
  });

  it('validates an envelope without a result', () => {
    const built = envelope('cache', undefined, [sampleFinding('info', 'Cache is empty.')], 3);

    expect(EnvelopeSchema.parse(built)).toEqual(built);
  });

  it('rejects envelopes that break the frozen shape', () => {
    const valid = envelope('lint', { checked: 1 }, [], 5);
    const invalidEnvelopes: unknown[] = [
      { ...valid, command: '' },
      { ...valid, version: '' },
      { ...valid, ok: 'yes' },
      { ...valid, durationMs: -1 },
      { ...valid, durationMs: Number.NaN },
      { ...valid, findings: 'none' },
      { ...valid, extra: true },
      { ok: true, version: '0.1.0', durationMs: 1, findings: [] },
      { ok: true, command: 'lint', durationMs: 1, findings: [] },
      { ok: true, command: 'lint', version: '0.1.0', findings: [] },
      { ok: true, command: 'lint', version: '0.1.0', durationMs: 1 },
      {
        ...valid,
        findings: [{ code: 'CR-E1101', severity: 'fatal', message: 'Wrong.', hint: 'Fix it.' }],
      },
    ];

    for (const invalidEnvelope of invalidEnvelopes) {
      expect(EnvelopeSchema.safeParse(invalidEnvelope).success).toBe(false);
    }
  });
});

describe('makeEnvelopeSchema(resultSchema)', () => {
  const countResultSchema = z.strictObject({
    count: z.number().int().nonnegative(),
  });
  const countEnvelopeSchema = makeEnvelopeSchema(countResultSchema);

  it('validates a typed result and an omitted result', () => {
    const withResult = envelope('blocks', { count: 2 }, [], 9);
    expect(countEnvelopeSchema.parse(withResult)).toEqual(withResult);

    const withoutResult = envelope('blocks', undefined, []);
    expect(countEnvelopeSchema.parse(withoutResult)).toEqual(withoutResult);
  });

  it('rejects a result that does not match the given schema', () => {
    const wrongResult = envelope('blocks', { count: 'two' }, []);
    expect(countEnvelopeSchema.safeParse(wrongResult).success).toBe(false);

    const extraResultKey = envelope('blocks', { count: 2, extra: true }, []);
    expect(countEnvelopeSchema.safeParse(extraResultKey).success).toBe(false);
  });
});
