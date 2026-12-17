import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

/**
 * Repository root, resolved from this test file (`packages/bridge/test/`)
 * so tool discovery works from any Vitest working directory.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const toolsDirectory = join(repoRoot, 'py', 'tools');

/**
 * Wire shape of one schema document printed by
 * `python -m cutwright_py.schema <tool>` (architecture section 6).
 */
const SchemaDocumentSchema = z.strictObject({
  tool: z.string(),
  operations: z.record(
    z.string(),
    z.strictObject({
      request: z.record(z.string(), z.unknown()),
      response: z.record(z.string(), z.unknown()),
    }),
  ),
});

/**
 * JSON-Schema projection of the core finding location. The core
 * `LocationSchema` brands `frame` with a zod transform, which
 * `z.toJSONSchema` cannot represent (it throws), so this mirror spells
 * the same wire shape without the transform: plain JSON types and the
 * same bounds the Python protocol models enforce.
 */
const LocationMirrorSchema = z.strictObject({
  file: z.string().optional(),
  line: z.number().int().optional(),
  column: z.number().int().optional(),
  keyPath: z.string().optional(),
  frame: z.number().int().nonnegative().optional(),
  seconds: z.number().optional(),
  node: z.string().optional(),
  selector: z.string().optional(),
});

/**
 * JSON-Schema projection of the core finding, mirroring the Python
 * protocol models (plain strings, no pattern or length annotations).
 */
const FindingMirrorSchema = z.strictObject({
  code: z.string(),
  severity: z.enum(['error', 'warning', 'info']),
  message: z.string(),
  hint: z.string(),
  location: LocationMirrorSchema.optional(),
  docs: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

/** The common output-file and findings response from the reference and B-roll tools. */
const ToolResponseMirrorSchema = z.strictObject({
  outputs: z.record(z.string(), z.string()),
  findings: z.array(FindingMirrorSchema).default([]),
});

/**
 * The zod schemas of the echo node kind: the request the runner sends
 * and the response payload the tool returns, before the bridge envelope
 * wraps them. Future tools register their node schemas here so this
 * contract test covers every tool under `py/tools`.
 */
const NODE_SCHEMAS: Record<string, Record<string, { request: unknown; response: unknown }>> = {
  echo: {
    echo: {
      request: z.strictObject({
        text: z.string().min(1),
        repeat: z.number().int().min(1).default(1),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
  },
  transcribe: {
    transcribe: {
      request: z.strictObject({
        engine: z.enum(['local', 'gemini']).default('local'),
        model: z.string().min(1).optional(),
        device: z.enum(['auto', 'cuda', 'cpu']).default('auto'),
        allowCpuFallback: z.boolean().default(true),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
  },
  align: {
    align: {
      request: z.strictObject({
        device: z.enum(['auto', 'cuda', 'cpu']).default('auto'),
        allowCpuFallback: z.boolean().default(true),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
  },
  takepick: {
    score: {
      request: z.strictObject({
        lines: z
          .array(
            z.strictObject({
              id: z.string().min(1),
              script: z.string().min(1),
              takes: z
                .array(
                  z.strictObject({
                    start: z.number().min(0),
                    end: z.number().gt(0),
                  }),
                )
                .default([]),
            }),
          )
          .min(1),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
  },
  voiceclean: {
    clean: {
      request: z.strictObject({
        loudnorm: z.boolean().default(false),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
  },
  voiceenhance: {
    enhance: {
      request: z.strictObject({
        model: z.string().min(1).default('MossFormer2_SE_48K'),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
  },
  matte: {
    head: {
      request: z.strictObject({}),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
  },
  'export-qa': {
    check: {
      request: z.strictObject({
        width: z.number().int().min(1).default(1080),
        height: z.number().int().min(1).default(1920),
        fps: z.number().positive().default(30),
        pixelFormat: z.string().min(1).default('yuv420p'),
        videoCodec: z.string().min(1).default('h264'),
        audioCodec: z.string().min(1).default('aac'),
        sampleRate: z.number().int().min(1).default(48_000),
        channels: z.number().int().min(1).default(2),
        loudness: z.number().default(-14),
        loudnessTolerance: z.number().min(0).default(1),
        truePeakMaxDb: z.number().default(-1),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
  },
  clips: {
    find: {
      request: z.strictObject({
        minDurationSeconds: z.number().positive().default(25),
        maxDurationSeconds: z.number().positive().default(50),
        topN: z.number().int().min(1).max(100).default(3),
        minScore: z.number().min(0).max(1).default(0.5),
        fps: z.number().positive().default(30),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
  },
  headtrack: {
    track: {
      request: z.strictObject({
        sample_every: z.number().int().min(1).max(10).default(2),
        smoothing_window: z.number().int().min(1).max(15).default(5),
        proxy_height: z.number().int().min(240).max(1080).default(480),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
  },
  mattehq: {
    matte: {
      request: z.strictObject({
        engine: z.enum(['auto', 'birefnet-lite-onnx', 'birefnet', 'key']).default('auto'),
        device: z.enum(['auto', 'cuda', 'cpu']).default('auto'),
        allowCpuFallback: z.boolean().default(true),
        keyframeEvery: z.number().int().min(1).max(600).default(3),
        inputSize: z.number().int().min(64).max(2048).default(512),
        refine: z.boolean().default(true),
        keyColor: z.string().default('green'),
        keySimilarity: z.number().positive().max(1).default(0.3),
        keyBlend: z.number().min(0).max(1).default(0.1),
        startSeconds: z.number().min(0).default(0),
        durationSeconds: z.number().positive().nullable().optional(),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
  },
  segment: {
    track: {
      request: z.strictObject({
        points: z
          .array(
            z.strictObject({
              x: z.number().min(0),
              y: z.number().min(0),
            }),
          )
          .default([]),
        box: z
          .strictObject({
            x1: z.number().min(0),
            y1: z.number().min(0),
            x2: z.number().min(0),
            y2: z.number().min(0),
          })
          .nullable()
          .optional(),
        frame: z.number().int().min(0).default(0),
        device: z.enum(['auto', 'cuda', 'cpu']).default('auto'),
        allowCpuFallback: z.boolean().default(true),
        engine: z.enum(['sam21-tiny', 'sam2.1-large']).default('sam21-tiny'),
        cueRanges: z
          .array(
            z.strictObject({
              startFrame: z.number().int().min(0),
              endFrame: z.number().int().positive(),
            }),
          )
          .default([]),
        fps: z.number().positive().nullable().default(null),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
  },
  music: {
    build: {
      request: z.strictObject({
        sectionStartSeconds: z.number().min(0).default(0),
        sectionEndSeconds: z.number().positive().nullable().optional(),
        durationSeconds: z.number().positive().nullable().optional(),
        beatsPerBar: z.number().int().min(2).max(16).default(4),
        crossfadeSeconds: z.number().positive().default(0.01),
        kickThreshold: z.number().min(0).max(1).default(0.3),
        fps: z.number().positive().default(30),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
  },
  depth: {
    depth: {
      request: z.strictObject({
        engine: z.enum(['vda-small', 'dav2-small-onnx']).default('vda-small'),
        device: z.enum(['auto', 'cuda', 'cpu']).default('auto'),
        allowCpuFallback: z.boolean().default(true),
        maxRes: z.number().int().positive().default(1280),
        grayscale: z.boolean().default(false),
        cueRanges: z
          .array(
            z.strictObject({
              startFrame: z.number().int().min(0),
              endFrame: z.number().int().positive(),
            }),
          )
          .default([]),
        fps: z.number().positive().nullable().default(null),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
  },
  grade: {
    grade: {
      request: z.strictObject({
        input: z.enum(['auto', 'rec709', 'hlg', 'apple-log']).default('auto'),
        lut: z.string().min(1).nullable().default(null),
        look: z.string().min(1).nullable().default(null),
        skinCheck: z.boolean().default(true),
        saturation: z.number().min(0).max(3).default(1),
        sCurveGain: z.number().min(0).max(3).default(1),
        warmSkin: z.number().min(0).max(1).default(0),
        exposureStops: z.number().min(-6).max(6).default(0),
        denoise: z.enum(['auto', 'on', 'off']).default('auto'),
        skinLumaMin: z.number().min(0).max(1).default(0.15),
        skinLumaMax: z.number().min(0).max(1).default(0.75),
        skinRegion: z
          .strictObject({
            x: z.number().min(0).max(1),
            y: z.number().min(0).max(1),
            width: z.number().gt(0).max(1),
            height: z.number().gt(0).max(1),
          })
          .nullable()
          .default(null),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
    check: {
      request: z.strictObject({
        timestampsSeconds: z.array(z.number().min(0)).min(1),
        regions: z
          .array(
            z.strictObject({
              name: z.string().min(1),
              x: z.number().min(0).max(1),
              y: z.number().min(0).max(1),
              width: z.number().gt(0).max(1),
              height: z.number().gt(0).max(1),
            }),
          )
          .default([]),
        maxYDelta: z.number().min(0).default(12),
        scopeStills: z.boolean().default(false),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
  },
  openverse: {
    search: {
      request: z.strictObject({
        query: z.string().min(1),
        licences: z.array(z.string()).default(['cc0', 'by']),
        limit: z.number().int().min(1).max(20).default(10),
        minDurationSeconds: z.number().min(0).nullable().optional(),
        maxDurationSeconds: z.number().min(0).nullable().optional(),
        tags: z.array(z.string()).default([]),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
    fetch: {
      request: z.strictObject({
        id: z.string().min(1),
        licences: z.array(z.string()).default(['cc0', 'by']),
        allowAnyLicence: z.boolean().default(false),
      }),
      response: z.strictObject({
        outputs: z.record(z.string(), z.string()),
        findings: z.array(FindingMirrorSchema).default([]),
      }),
    },
  },
  broll: {
    index: {
      request: z.strictObject({
        roots: z.array(z.string()).min(1),
      }),
      response: ToolResponseMirrorSchema,
    },
    search: {
      request: z.strictObject({
        query: z.string().min(1),
        roots: z.array(z.string()).default([]),
        topK: z.number().int().min(1).max(20).default(3),
        desiredDurationSeconds: z.number().positive().nullable().optional(),
      }),
      response: ToolResponseMirrorSchema,
    },
  },
  reference: {
    fetch: {
      request: z.strictObject({
        url: z.string().min(1),
        name: z
          .union([z.string(), z.null().describe('Derive the file stem from the URL.')])
          .optional(),
        maxHeight: z.number().int().min(1).default(1080),
      }),
      response: ToolResponseMirrorSchema,
    },
    measure: {
      request: z.strictObject({
        // Python's runtime validator checks the four-item crop after parsing.
        crop: z.array(z.number().int()).nullable().optional(),
        sceneThreshold: z.number().min(0).max(1).default(0.3),
        onsetDb: z.number().default(-40),
        windowSeconds: z.number().positive().default(0.06),
        previews: z.boolean().default(false),
      }),
      response: ToolResponseMirrorSchema,
    },
  },
};

/**
 * Whether a value is a plain JSON object.
 *
 * @param value - Value to check.
 * @returns True when the value is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Normalises one JSON Schema into the dialect both generators share.
 *
 * Pydantic and zod describe the same shape with different annotations:
 * titles and descriptions, `$defs` references versus inline objects,
 * nullable unions versus optional properties, and zod's extra integer
 * maximum and record `propertyNames`. Each rewrite below removes one
 * such dialect difference; the shape itself (types, fields, required
 * keys, enums, strictness) is never rewritten.
 *
 * @param value - Schema (or subschema) to normalise.
 * @param definitions - `$defs` of the root schema, for `$ref` expansion.
 * @returns The normalised schema value.
 */
function normaliseSchema(value: unknown, definitions: Record<string, unknown>): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => normaliseSchema(item, definitions));
  }
  if (!isRecord(value)) {
    return value;
  }
  const reference = value.$ref;
  if (typeof reference === 'string' && reference.startsWith('#/$defs/')) {
    const name = reference.slice('#/$defs/'.length);
    return normaliseSchema(definitions[name], definitions);
  }
  const anyOf = value.anyOf;
  if (Array.isArray(anyOf)) {
    const nonNull = anyOf.filter((item) => !(isRecord(item) && item.type === 'null'));
    if (nonNull.length === 1 && nonNull.length !== anyOf.length) {
      return normaliseSchema(nonNull[0], definitions);
    }
  }
  // Fields a generator marks required only because it has a default
  // (zod's output view) are not required on the wire; drop them from
  // `required` before the defaults themselves are stripped as nulls.
  const properties = value.properties;
  const defaultedFields = new Set<string>();
  if (isRecord(properties)) {
    for (const [fieldName, fieldSchema] of Object.entries(properties)) {
      if (isRecord(fieldSchema) && 'default' in fieldSchema) {
        defaultedFields.add(fieldName);
      }
    }
  }
  const normalised: Record<string, unknown> = {};
  for (const [keyword, keywordValue] of Object.entries(value)) {
    if (
      keyword === '$schema' ||
      keyword === '$defs' ||
      keyword === 'title' ||
      keyword === 'description'
    ) {
      continue;
    }
    if (
      keyword === 'default' &&
      (keywordValue === null ||
        (Array.isArray(keywordValue) && keywordValue.length === 0) ||
        (isRecord(keywordValue) && Object.keys(keywordValue).length === 0))
    ) {
      // Null and empty-collection defaults: pydantic omits factory
      // defaults from its schema while zod spells the empty value.
      continue;
    }
    if (
      (keyword === 'maximum' && keywordValue === 9007199254740991) ||
      (keyword === 'minimum' && keywordValue === -9007199254740991)
    ) {
      // Zod spells the safe-integer bounds on every integer; pydantic
      // leaves plain ints unbounded. A real bound differs from these.
      continue;
    }
    if (
      keyword === 'propertyNames' &&
      isRecord(keywordValue) &&
      keywordValue.type === 'string' &&
      Object.keys(keywordValue).length === 1
    ) {
      continue;
    }
    if (keyword === 'additionalProperties' && keywordValue === true) {
      normalised[keyword] = {};
      continue;
    }
    normalised[keyword] = normaliseSchema(keywordValue, definitions);
  }
  const required = normalised.required;
  if (Array.isArray(required)) {
    const effectiveRequired = required
      .filter((fieldName) => typeof fieldName !== 'string' || !defaultedFields.has(fieldName))
      .sort();
    if (effectiveRequired.length === 0) {
      delete normalised.required;
    } else {
      normalised.required = effectiveRequired;
    }
  }
  return normalised;
}

/**
 * Serialises a value with object keys sorted, for exact comparison.
 *
 * @param value - Value to serialise.
 * @returns Canonical JSON text with sorted object keys.
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (isRecord(value)) {
    const parts = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${parts.join(',')}}`;
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return String(value);
  }
  return 'null';
}

/**
 * Converts a zod schema to its JSON Schema form.
 *
 * @param schema - The zod schema to convert.
 * @returns The JSON Schema object zod generates.
 */
function zodJsonSchema(schema: unknown): Record<string, unknown> {
  const generated = z.toJSONSchema(schema as z.ZodType);
  return generated;
}

/**
 * Compares a pydantic JSON Schema with a zod JSON Schema after
 * normalising both into the shared dialect.
 *
 * @param pythonSchema - JSON Schema printed by the Python tool.
 * @param tsSchema - JSON Schema generated from the zod mirror.
 * @returns True when both normalised schemas are identical.
 */
function schemasMatch(
  pythonSchema: Record<string, unknown>,
  tsSchema: Record<string, unknown>,
): boolean {
  const pythonDefinitions = isRecord(pythonSchema.$defs) ? pythonSchema.$defs : {};
  const tsDefinitions = isRecord(tsSchema.$defs) ? tsSchema.$defs : {};
  return (
    canonicalJson(normaliseSchema(pythonSchema, pythonDefinitions)) ===
    canonicalJson(normaliseSchema(tsSchema, tsDefinitions))
  );
}

/**
 * Runs the schema CLI for one tool and parses its single JSON document.
 *
 * @param tool - Tool directory name under `py/tools`.
 * @returns The parsed schema document for the tool.
 */
function loadToolSchemas(tool: string): z.infer<typeof SchemaDocumentSchema> {
  const result = spawnSync(
    'uv',
    [
      'run',
      '--frozen',
      '--project',
      `py/tools/${tool}`,
      'python',
      '-m',
      'cutwright_py.schema',
      tool,
    ],
    { cwd: repoRoot, encoding: 'utf8', timeout: 240_000 },
  );
  expect(result.status, `schema CLI for ${tool} failed: ${result.stderr}`).toBe(0);
  return SchemaDocumentSchema.parse(JSON.parse(result.stdout) as unknown);
}

describe('bridge contract (architecture section 6, testing section 2)', () => {
  it('matches every tool under py/tools against its zod schemas', () => {
    const toolNames = readdirSync(toolsDirectory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(toolNames).toContain('echo');

    for (const tool of toolNames) {
      const document = loadToolSchemas(tool);
      expect(document.tool).toBe(tool);
      const expectedOperations = NODE_SCHEMAS[tool];
      expect(expectedOperations, `no zod schemas registered for tool ${tool}`).toBeDefined();
      if (expectedOperations === undefined) {
        continue;
      }
      expect(Object.keys(document.operations).sort()).toEqual(
        Object.keys(expectedOperations).sort(),
      );
      for (const [operation, schemas] of Object.entries(expectedOperations)) {
        const pythonSchemas = document.operations[operation];
        expect(pythonSchemas, `${tool}.${operation} missing from schema document`).toBeDefined();
        if (pythonSchemas === undefined) {
          continue;
        }
        expect(
          schemasMatch(pythonSchemas.request, zodJsonSchema(schemas.request)),
          `${tool}.${operation} request schema drifted from its zod schema`,
        ).toBe(true);
        expect(
          schemasMatch(pythonSchemas.response, zodJsonSchema(schemas.response)),
          `${tool}.${operation} response schema drifted from its zod schema`,
        ).toBe(true);
      }
    }
  }, 300_000);

  it('detects a deliberately wrong zod fixture', () => {
    const document = loadToolSchemas('echo');
    const pythonRequest = document.operations.echo?.request;
    expect(pythonRequest).toBeDefined();
    if (pythonRequest === undefined) {
      throw new Error('Expected the echo operation in the schema document.');
    }
    const wrongRequest = z.strictObject({
      text: z.number(),
      repeat: z.number().int().min(1).default(1),
    });

    expect(schemasMatch(pythonRequest, zodJsonSchema(wrongRequest))).toBe(false);
  }, 300_000);

  it('requires every Python-emitted finding code to be registered with docs', () => {
    // Finding 9 (P3.09 fix round): codes a Python tool ships over the
    // bridge must exist in the core registry with a docs page, or the
    // envelope carries a code no user can look up.
    const collectPython = (directory: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const entryPath = join(directory, entry.name);
        if (entry.isDirectory()) {
          files.push(...collectPython(entryPath));
        } else if (entry.isFile() && entry.name.endsWith('.py')) {
          files.push(entryPath);
        }
      }
      return files;
    };
    const emittedCodes = new Set<string>();
    for (const entry of readdirSync(toolsDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const sourceDirectory = join(toolsDirectory, entry.name, 'src');
      if (!existsSync(sourceDirectory)) {
        continue;
      }
      for (const file of collectPython(sourceDirectory)) {
        for (const match of readFileSync(file, 'utf8').matchAll(/CR-[EWI]\d{4}/g)) {
          emittedCodes.add(match[0]);
        }
      }
    }
    expect(emittedCodes.size).toBeGreaterThan(0);
    const findingsDir = join(repoRoot, 'packages/core/src/findings');
    const registryText = readdirSync(findingsDir)
      .filter((name) => name.startsWith('registry') && name.endsWith('.ts'))
      .map((name) => readFileSync(join(findingsDir, name), 'utf8'))
      .join('\n');
    for (const code of emittedCodes) {
      expect(registryText, code).toContain(`'${code}'`);
      expect(existsSync(join(repoRoot, 'docs/findings', `${code}.md`)), code).toBe(true);
    }
  });
});
