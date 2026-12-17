import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { compile, resolvePreset } from '@cutwright/core';
import { describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';

// `@cutwright/nodes` carries no direct `@cutwright/schema` dependency, so
// this cross-package parse pin reaches the schema package by relative
// source path, test-only (the encode-final.test.ts precedent).
import { EditSchema, PresetSchema, loadYamlWithSchema } from '../../schema/src/index.js';
import { EncodeParamsSchema } from '../src/encode.js';

/**
 * Contract test for the P8.08 profile wiring (audit #5b M4): the
 * params the compiler emits for the reel `encode` node must parse
 * with the node's own schema unchanged, in both profiles.
 */

/** Repository root, resolved from this test file. */
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * Loads and schema-validates one repository YAML file.
 *
 * @param relativePath - Path below the repository root.
 * @param schema - The boundary schema for the file.
 * @returns The validated data.
 */
function loadRepoYaml<T>(relativePath: string, schema: ZodType<T>): T {
  const result = loadYamlWithSchema(readFileSync(join(repoRoot, relativePath), 'utf8'), schema, {
    file: relativePath,
    env: {},
  });
  expect(result.findings).toEqual([]);
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected ${relativePath} to load`);
  }
  return result.data;
}

describe('compiled reel encode params (audit #5b M4)', () => {
  it('pass EncodeParamsSchema.parse in both profiles', () => {
    const edit = loadRepoYaml('examples/reel-min/edit.yaml', EditSchema);
    const resolved = resolvePreset([
      {
        name: 'base/reel',
        data: loadRepoYaml('presets/base/reel.yaml', PresetSchema),
      },
      {
        name: edit.preset,
        data: loadRepoYaml(`examples/reel-min/presets/${edit.preset}.yaml`, PresetSchema),
      },
    ]);

    for (const profile of ['draft', 'final'] as const) {
      const plan = compile(edit, resolved, {
        editDir: join(repoRoot, 'examples/reel-min'),
        renderProfile: profile,
      });
      const encode = plan.nodes.find((node) => node.id === 'encode');
      expect(encode, `a compiled ${profile} plan must carry an encode node`).toBeDefined();
      if (encode === undefined) {
        throw new Error(`compiled ${profile} plan must carry encode`);
      }
      const parsed = EncodeParamsSchema.parse(encode.params);
      expect(parsed.profile).toBe(profile);
      expect(parsed.width).toBeTypeOf('number');
      expect(parsed.height).toBeTypeOf('number');
      expect(parsed.encodePreset).toBeTypeOf('string');
    }

    const draftPlan = compile(edit, resolved, {
      editDir: join(repoRoot, 'examples/reel-min'),
      renderProfile: 'draft',
    });
    const draftEncode = draftPlan.nodes.find((node) => node.id === 'encode');
    if (draftEncode === undefined) {
      throw new Error('compiled draft plan must carry encode');
    }
    expect(EncodeParamsSchema.parse(draftEncode.params)).toEqual({
      profile: 'draft',
      width: 406,
      height: 720,
      encodePreset: 'veryfast',
    });
  });
});
