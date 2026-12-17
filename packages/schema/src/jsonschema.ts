import { z } from 'zod';

import { BlockManifestSchema } from './block.js';
import { CuesSchema } from './cues.js';
import { EditSchema } from './edit.js';
import { PresetSchema } from './preset.js';
import { WorkspaceSchema } from './workspace.js';

/**
 * Kinds of user files that have a JSON Schema, in the order the
 * `cutwright schema` command lists them (see
 * `packages/cli/src/commands.ts`).
 */
export type JsonSchemaKind = 'workspace' | 'preset' | 'edit' | 'block' | 'cues';

/**
 * Every JSON Schema kind, in canonical order. The order matches the
 * `cutwright schema` argument list so the command, these files and the
 * committed schemas at the repo root always agree.
 */
export const JSON_SCHEMA_KINDS: readonly JsonSchemaKind[] = [
  'workspace',
  'preset',
  'edit',
  'block',
  'cues',
];

/**
 * Committed JSON Schema file name for each kind, below the repo-root
 * `schemas/` directory (architecture section 2). The up-to-date test
 * in `test/jsonschema.test.ts` regenerates these from the zod schemas
 * and diffs, so a schema change without a regenerated file fails CI.
 */
export const JSON_SCHEMA_FILES: Record<JsonSchemaKind, string> = {
  workspace: 'workspace.schema.json',
  preset: 'preset.schema.json',
  edit: 'edit.schema.json',
  block: 'block.schema.json',
  cues: 'cues.schema.json',
};

/**
 * The zod schema behind each JSON Schema kind. Zod is the single
 * source of truth for both the TypeScript types and the exported
 * JSON Schemas (architecture section 1).
 */
const ZOD_SCHEMAS: Record<JsonSchemaKind, z.ZodType> = {
  workspace: WorkspaceSchema,
  preset: PresetSchema,
  edit: EditSchema,
  block: BlockManifestSchema,
  cues: CuesSchema,
};

/**
 * Returns the JSON Schema (draft 2020-12) for one user file kind,
 * generated from its zod schema with `z.toJSONSchema`. Every key
 * carries the description written with `.describe()` in the zod
 * schema, and preset keys may carry a `default` annotation for the
 * value the base preset sets.
 *
 * @param kind - User file kind to generate a JSON Schema for.
 * @returns The JSON Schema as a plain object, ready to serialize.
 */
export function jsonSchemaFor(kind: JsonSchemaKind): Record<string, unknown> {
  return z.toJSONSchema(ZOD_SCHEMAS[kind], { target: 'draft-2020-12' });
}

/**
 * Line width the renderer fits against. This mirrors `printWidth`
 * in the repo-root `.prettierrc` on purpose: the committed files
 * under `schemas/` must pass `pnpm format:check`, and Prettier
 * collapses a JSON array of scalars that fits the width onto one
 * line while `JSON.stringify` always expands it. Matching that one
 * rule keeps the byte-diff test and the format check in agreement
 * without taking a Prettier dependency into this package.
 */
const RENDER_PRINT_WIDTH = 100;

/**
 * Whether a JSON value is a scalar (string, number, boolean or
 * null) rather than an object or array. Only scalar arrays ever
 * collapse onto one line in Prettier's JSON output; an array
 * holding an object always expands.
 *
 * @param value - JSON value to test.
 * @returns True when the value is a scalar.
 */
function isScalarJsonValue(value: unknown): boolean {
  return value === null || typeof value !== 'object';
}

/**
 * Renders one scalar JSON value. Strings go through
 * `JSON.stringify` so quotes and escapes are exact; the other
 * scalars stringify to their JSON spelling directly.
 *
 * @param value - Scalar JSON value to render.
 * @returns The flat JSON text of the scalar.
 */
function renderScalarJsonValue(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

/**
 * Renders one JSON value with two-space indent, expanding every
 * object, and collapsing an array of scalars onto the current line
 * when the flat text fits `RENDER_PRINT_WIDTH` including the
 * prefix already written on that line (indentation plus key). This
 * is the subset of Prettier's JSON printing that generated schemas
 * can produce, kept deterministic by construction.
 *
 * @param value - JSON value to render (from `jsonSchemaFor`).
 * @param indentLevel - Indent level of the closing bracket.
 * @param linePrefixLength - Characters already on the current line.
 * @returns The rendered JSON text, without a trailing newline.
 */
function renderJsonValue(value: unknown, indentLevel: number, linePrefixLength: number): string {
  if (isScalarJsonValue(value)) {
    return renderScalarJsonValue(value);
  }
  const childIndent = '  '.repeat(indentLevel + 1);
  if (Array.isArray(value)) {
    if (value.every((item) => isScalarJsonValue(item))) {
      const flat = `[${value.map((item) => renderScalarJsonValue(item)).join(', ')}]`;
      if (linePrefixLength + flat.length <= RENDER_PRINT_WIDTH) {
        return flat;
      }
    }
    const lines = value.map(
      (item) => `${childIndent}${renderJsonValue(item, indentLevel + 1, childIndent.length)}`,
    );
    return `[\n${lines.join(',\n')}\n${'  '.repeat(indentLevel)}]`;
  }
  const record = value as Record<string, unknown>;
  const entries = Object.entries(record);
  if (entries.length === 0) {
    return '{}';
  }
  const lines = entries.map(([key, entryValue]) => {
    const prefix = `${childIndent}${JSON.stringify(key)}: `;
    return `${prefix}${renderJsonValue(entryValue, indentLevel + 1, prefix.length)}`;
  });
  return `{\n${lines.join(',\n')}\n${'  '.repeat(indentLevel)}}`;
}

/**
 * Renders the JSON Schema for one user file kind as deterministic
 * pretty-printed JSON text with a trailing newline, two-space
 * indent and zod's own key order. This is the exact byte content of
 * the committed files under `schemas/`; the up-to-date test compares
 * the two, and regenerating is a matter of writing this text out
 * (see `UPDATE_JSON_SCHEMAS=1` in `test/jsonschema.test.ts`).
 *
 * @param kind - User file kind to render.
 * @returns The rendered JSON Schema text, ending with a newline.
 */
export function renderJsonSchema(kind: JsonSchemaKind): string {
  return `${renderJsonValue(jsonSchemaFor(kind), 0, 0)}\n`;
}
