import { describe, expect, it } from 'vitest';

import { JSON_SCHEMA_KINDS } from '@cutwright/schema';

import { runCli } from '../src/index.js';

import { asRecord, captureCli, parseEnvelopeJson, resultRecord } from './support.js';

/**
 * Builds the `schema` arguments for one kind in JSON mode.
 *
 * @param kind - JSON Schema kind to print.
 * @returns The full argument list.
 */
function schemaJsonArgs(kind: string): string[] {
  return ['schema', kind, '--json'];
}

describe('cutwright schema', () => {
  it('envelopes the JSON Schema of every kind', async () => {
    for (const kind of JSON_SCHEMA_KINDS) {
      const captured = captureCli();
      const exitCode = await runCli(schemaJsonArgs(kind), captured.io);
      expect(exitCode, kind).toBe(0);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      expect(capturedEnvelope.command, kind).toBe('schema');
      expect(capturedEnvelope.ok, kind).toBe(true);
      expect(capturedEnvelope.findings, kind).toEqual([]);
      const result = resultRecord(capturedEnvelope);
      const draft = result.$schema;
      expect(typeof draft, kind).toBe('string');
      expect(String(draft), kind).toContain('draft/2020-12');
      // Every kind describes an object, except cues: a list of cue objects.
      expect(result.type, kind).toBe(kind === 'cues' ? 'array' : 'object');
    }
  });

  it('rejects an unknown kind with usage exit 2 and an envelope', async () => {
    const captured = captureCli();
    const exitCode = await runCli(schemaJsonArgs('bogus'), captured.io);
    expect(exitCode).toBe(2);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.command).toBe('schema');
    expect(capturedEnvelope.ok).toBe(false);
    expect(capturedEnvelope.findings.map((item) => item.code)).toEqual(['CR-E8001']);
    const hint = capturedEnvelope.findings[0]?.hint ?? '';
    expect(hint).toContain('workspace');
    expect(hint).toContain('preset');
    expect(hint).toContain('edit');
  });

  it('prints the bare schema in human mode, not an envelope', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['schema', 'preset'], captured.io);
    expect(exitCode).toBe(0);
    const output = captured.stdoutText();
    expect(output).toContain('"$schema"');
    expect(output).toContain('"format"');
    expect(output).toContain('"fps"');
    const parsed: unknown = JSON.parse(output.slice(0, output.indexOf('schema: ok')));
    const record = asRecord(parsed, 'human schema output');
    expect(record.type).toBe('object');
  });

  it('requires the kind argument', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['schema', '--json'], captured.io);
    expect(exitCode).toBe(2);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.findings[0]?.code).toBe('CR-E8001');
  });
});
