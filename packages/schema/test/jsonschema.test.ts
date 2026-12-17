import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import type { JsonSchemaKind } from '../src/index.js';
import {
  JSON_SCHEMA_FILES,
  JSON_SCHEMA_KINDS,
  PresetSchema,
  jsonSchemaFor,
  renderJsonSchema,
} from '../src/index.js';

/**
 * Tests for the JSON Schema export (task P1.05).
 *
 * The committed files under `schemas/` must be byte-identical to what
 * `renderJsonSchema` produces from the zod schemas, every key of every
 * user file must carry a description, and the base-preset defaults from
 * `plan/architecture.md` section 3.2 must be annotated as JSON Schema
 * `default` values. Regenerate the committed files with
 * `UPDATE_JSON_SCHEMAS=1 pnpm --filter @cutwright/schema test` after
 * changing a schema, then review the diff like any other change.
 */
const schemasDirectory = fileURLToPath(new URL('../../../schemas/', import.meta.url));

/**
 * The schema kinds in canonical order, matching the `cutwright schema`
 * argument list in `packages/cli/src/commands.ts`.
 */
const expectedKinds: JsonSchemaKind[] = ['workspace', 'preset', 'edit', 'block', 'cues'];

/**
 * Reads one committed JSON Schema file as text.
 *
 * @param kind - Schema kind whose file should be read.
 * @returns The file text.
 */
function readSchemaFile(kind: JsonSchemaKind): string {
  return readFileSync(join(schemasDirectory, JSON_SCHEMA_FILES[kind]), 'utf8');
}

/**
 * Narrows an unknown value to a plain record or fails the test.
 *
 * @param value - Value to narrow.
 * @param label - Label used in the failure message.
 * @returns The value as a string-keyed record.
 */
function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`expected an object at ${label}, got ${typeof value}`);
  }
  return value as Record<string, unknown>;
}

/**
 * Reads nested properties out of a JSON Schema value by key.
 *
 * @param value - JSON Schema value to dig into.
 * @param keys - Property keys to follow in order.
 * @returns The value at the end of the path, or `undefined` when absent.
 */
function dig(value: unknown, ...keys: string[]): unknown {
  let current: unknown = value;
  for (const key of keys) {
    if (typeof current !== 'object' || current === null) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/**
 * Collects the key paths of properties that carry no description.
 * Walks object properties, array items, tuple entries and union
 * branches, which is every place a user-file key can appear.
 *
 * @param node - JSON Schema node to inspect.
 * @param path - Key path of the node, for failure messages.
 * @param failures - Undescribed property paths collected so far.
 */
function collectUndescribedProperties(node: unknown, path: string, failures: string[]): void {
  if (typeof node !== 'object' || node === null) {
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item, index) => {
      collectUndescribedProperties(item, `${path}[${String(index)}]`, failures);
    });
    return;
  }
  const record = node as Record<string, unknown>;
  const properties = record.properties;
  if (typeof properties === 'object' && properties !== null && !Array.isArray(properties)) {
    for (const [key, propertySchema] of Object.entries(properties)) {
      const description = dig(propertySchema, 'description');
      if (typeof description !== 'string' || description.trim() === '') {
        failures.push(`${path}.${key}`);
      }
      collectUndescribedProperties(propertySchema, `${path}.${key}`, failures);
    }
  }
  for (const key of ['items', 'additionalProperties', 'not']) {
    collectUndescribedProperties(record[key], `${path}.${key}`, failures);
  }
  for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems']) {
    collectUndescribedProperties(record[key], `${path}.${key}`, failures);
  }
}

describe('JSON Schema export', () => {
  it('exports the five schema kinds in canonical order with their file names', () => {
    expect(JSON_SCHEMA_KINDS).toEqual(expectedKinds);
    expect(JSON_SCHEMA_FILES).toEqual({
      workspace: 'workspace.schema.json',
      preset: 'preset.schema.json',
      edit: 'edit.schema.json',
      block: 'block.schema.json',
      cues: 'cues.schema.json',
    });
  });

  it('emits draft 2020-12 documents with the expected root shape', () => {
    const expectedRootTypes: Record<JsonSchemaKind, string> = {
      workspace: 'object',
      preset: 'object',
      edit: 'object',
      block: 'object',
      cues: 'array',
    };
    for (const kind of expectedKinds) {
      const schema = jsonSchemaFor(kind);
      expect(schema.$schema, kind).toBe('https://json-schema.org/draft/2020-12/schema');
      expect(schema.type, kind).toBe(expectedRootTypes[kind]);
      const description = schema.description;
      expect(typeof description === 'string' && description.trim() !== '', kind).toBe(true);
      if (expectedRootTypes[kind] === 'object') {
        expect(schema.additionalProperties, kind).toBe(false);
      }
    }
  });

  it('renders deterministic pretty JSON that parses back to the same schema', () => {
    for (const kind of expectedKinds) {
      const rendered = renderJsonSchema(kind);
      expect(rendered.endsWith('\n'), kind).toBe(true);
      expect(JSON.parse(rendered), kind).toEqual(jsonSchemaFor(kind));
      expect(renderJsonSchema(kind), kind).toBe(rendered);
    }
    // Short scalar arrays stay on one line, matching the repo
    // Prettier width, so the committed files pass `format:check`.
    expect(renderJsonSchema('workspace')).toContain(
      '"required": ["version", "name", "creators", "paths"]',
    );
    expect(renderJsonSchema('preset')).toContain('"default": [0.12, 0.18]');
  });

  it('describes every property of every user file kind', () => {
    for (const kind of expectedKinds) {
      const failures: string[] = [];
      collectUndescribedProperties(jsonSchemaFor(kind), kind, failures);
      expect(failures, kind).toEqual([]);
    }
  });

  it('annotates the base preset defaults from architecture section 3.2', () => {
    const preset = jsonSchemaFor('preset');
    const cutDefaults: Record<string, unknown> = {
      gap_s: [0.12, 0.18],
      chapter_gap_s: [0.3, 0.4],
      handle_in_s: 0.1,
      handle_out_s: 0.2,
      silence_db: -40,
      silence_min_s: 0.12,
      join_fade_s: 0.008,
      setup_atempo: 1,
    };
    for (const [key, expectedDefault] of Object.entries(cutDefaults)) {
      expect(dig(preset, 'properties', 'cut', 'properties', key, 'default'), key).toEqual(
        expectedDefault,
      );
    }
    expect(
      dig(
        preset,
        'properties',
        'sound',
        'properties',
        'bed',
        'properties',
        'under_voice_lu',
        'default',
      ),
    ).toBe(13);
    expect(
      dig(
        preset,
        'properties',
        'sound',
        'properties',
        'bed',
        'properties',
        'highpass_hz',
        'default',
      ),
    ).toBe(40);
    expect(
      dig(preset, 'properties', 'sound', 'properties', 'master', 'properties', 'lufs', 'default'),
    ).toBe(-14);
    expect(
      dig(
        preset,
        'properties',
        'sound',
        'properties',
        'master',
        'properties',
        'true_peak',
        'default',
      ),
    ).toBe(-1.5);
    expect(
      dig(
        preset,
        'properties',
        'sound',
        'properties',
        'master',
        'properties',
        'limiter',
        'default',
      ),
    ).toBe(0.89);
  });

  it('keeps annotated defaults out of parsing so preset layers stay partial', () => {
    // A preset layer may set only the sections it changes (ruling LA-1);
    // filling base defaults during parsing would shadow parent layers
    // during the deep merge in task P1.06, so the defaults above are
    // annotations for editors, not parse-time values.
    expect(PresetSchema.parse({ version: 1 })).toEqual({ version: 1 });
    // A layer may override a single nested field; inheritance fills the
    // rest and the merged preset is validated whole at resolution.
    expect(PresetSchema.parse({ version: 1, cut: { gap_s: [0.1, 0.2] } })).toEqual({
      version: 1,
      cut: { gap_s: [0.1, 0.2] },
    });
    expect(PresetSchema.parse({ version: 1, sound: { master: { lufs: -16 } } })).toEqual({
      version: 1,
      sound: { master: { lufs: -16 } },
    });
    expect(() => PresetSchema.parse({ version: 1, sound: { master: { lufs: 'loud' } } })).toThrow(
      ZodError,
    );
  });

  it('has committed schema files that are up to date', () => {
    if (process.env.UPDATE_JSON_SCHEMAS === '1') {
      mkdirSync(schemasDirectory, { recursive: true });
      for (const kind of expectedKinds) {
        writeFileSync(join(schemasDirectory, JSON_SCHEMA_FILES[kind]), renderJsonSchema(kind));
      }
    }
    const committedFiles = readdirSync(schemasDirectory).sort();
    expect(committedFiles).toEqual([
      'block.schema.json',
      'cues.schema.json',
      'edit.schema.json',
      'preset.schema.json',
      'workspace.schema.json',
    ]);
    for (const kind of expectedKinds) {
      expect(readSchemaFile(kind), kind).toBe(renderJsonSchema(kind));
    }
  });

  it('keeps the rendered root object typed for callers', () => {
    const schema = asRecord(jsonSchemaFor('edit'), 'edit schema');
    expect(Object.keys(schema).length).toBeGreaterThan(0);
  });
});
