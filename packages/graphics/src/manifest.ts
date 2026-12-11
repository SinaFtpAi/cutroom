import { readFileSync } from 'node:fs';

import { finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { BlockManifestSchema, loadYamlWithSchema } from '@cutroom/schema';
import type { BlockManifest, BlockVariable, LoadFinding } from '@cutroom/schema';

/**
 * Block manifest loading and checks (task P5.01, architecture section
 * 3.4): the zod schema is the boundary, and this module adds the
 * semantic rules a schema cannot see (a name that matches its folder,
 * enum defaults that stay inside their values, a duration default that
 * respects the minimum). Finding codes reuse the registered schema
 * range (CR-E11xx) and CLI range (CR-E800x); the graphics range
 * (CR-E61xx) has no registered codes yet, so inventing one here would
 * break the registry completeness test until the root registers it.
 */

/** Finding code for a block value that is invalid beyond the schema. */
const INVALID_VALUE_CODE = 'CR-E1104';
/** Finding code for a block name that is not a usable slug name. */
const USAGE_FINDING_CODE = 'CR-E8001';
/** Finding code for a manifest file that cannot be read. */
const FILE_IO_CODE = 'CR-E8004';

/**
 * One block name segment: lowercase words joined by single dashes, so a
 * name can never carry path separators, dots, or uppercase surprises.
 */
const BLOCK_SEGMENT_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * A parsed block name: one segment (`counter`) or a group and a name
 * (`series/counter`), matching the `blocks/<group>/<name>/` layout.
 */
export interface ParsedBlockName {
  /** Normalised block name, segments joined with `/`. */
  name: string;
  /** Name segments in order. */
  segments: string[];
}

/**
 * Parses a block name into its segments. One or two segments are
 * accepted; anything else (empty segments, dot segments, uppercase,
 * underscores, three or more segments) is refused so a name can never
 * escape the blocks folder it is resolved against.
 *
 * @param blockName - Name as given, for example `series/counter`.
 * @returns The parsed name, or undefined when the shape is wrong.
 */
export function parseBlockName(blockName: string): ParsedBlockName | undefined {
  const segments = blockName.split('/');
  if (segments.length < 1 || segments.length > 2) {
    return undefined;
  }
  for (const segment of segments) {
    if (!BLOCK_SEGMENT_PATTERN.test(segment)) {
      return undefined;
    }
  }
  return { name: segments.join('/'), segments };
}

/**
 * One variable the composition reads, with the 1-based line of its
 * first use so a mismatch finding can point at the exact place.
 */
export interface CompositionVariableUse {
  /** Variable id as read by the composition. */
  id: string;
  /** 1-based line of the first use in the composition file. */
  line: number;
}

/**
 * What {@link extractCompositionVariables} learned from one composition:
 * every variable id it reads directly, plus whether it also reads
 * variables dynamically (so the declared-but-unused check must stay
 * silent, because a dynamic read can reach any declared variable).
 */
export interface CompositionVariableExtraction {
  /** Directly read variable ids, sorted, with first-use lines. */
  uses: CompositionVariableUse[];
  /** True when the composition reads variables through a dynamic path. */
  usesDynamicVariables: boolean;
}

/**
 * Converts loader findings from `@cutroom/schema` into core findings.
 * The docs page and registry defaults come from core's `finding()`
 * helper, so this stays a thin field mapper instead of a second copy
 * of the docs-page rule; the CLI's own converter in `preset.ts` cannot
 * be reused here because graphics must not depend on the CLI package.
 *
 * @param loadFindings - Findings from `loadYamlWithSchema`.
 * @returns The same findings as core `Finding` values.
 */
function toCoreFindings(loadFindings: readonly LoadFinding[]): Finding[] {
  return loadFindings.map((item) =>
    finding(item.code, {
      severity: item.severity,
      message: item.message,
      hint: item.hint,
      location: item.location,
      ...(item.data !== undefined ? { data: item.data } : {}),
    }),
  );
}

/**
 * Result of {@link loadBlockManifest}: the validated manifest, or every
 * finding that stopped the load (a read failure or a schema failure).
 */
export type LoadBlockManifestResult =
  { ok: true; manifest: BlockManifest } | { ok: false; findings: Finding[] };

/**
 * Loads and validates one `block.yaml` through the block schema.
 * Environment expansion is allowed nowhere in a manifest, because a
 * block folder is data a cue references by name, never a path source.
 *
 * @param manifestFile - Absolute path of `block.yaml`.
 * @param env - Environment handed to the YAML loader.
 * @returns The validated manifest, or the findings that stopped it.
 */
export function loadBlockManifest(
  manifestFile: string,
  env: Readonly<Record<string, string | undefined>>,
): LoadBlockManifestResult {
  let text: string;
  try {
    text = readFileSync(manifestFile, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      findings: [
        finding(FILE_IO_CODE, {
          message: `Cannot read ${manifestFile}: ${detail}`,
          hint: `Check that ${manifestFile} exists and is readable, then run the command again.`,
          location: { file: manifestFile },
          data: { path: manifestFile },
        }),
      ],
    };
  }
  const loaded = loadYamlWithSchema(text, BlockManifestSchema, {
    file: manifestFile,
    env,
    envAllowedKeyPaths: [],
  });
  if (!loaded.ok) {
    return { ok: false, findings: toCoreFindings(loaded.findings) };
  }
  return { ok: true, manifest: loaded.data };
}

/**
 * Builds one semantic finding for a manifest value, always located in
 * the manifest file at a precise key path.
 *
 * @param manifestFile - Absolute path of `block.yaml`.
 * @param keyPath - Key path of the offending value.
 * @param message - What is wrong, naming the value.
 * @param hint - The exact fix.
 * @returns The finding.
 */
function semanticFinding(
  manifestFile: string,
  keyPath: string,
  message: string,
  hint: string,
): Finding {
  return finding(INVALID_VALUE_CODE, {
    message,
    hint,
    location: { file: manifestFile, keyPath },
  });
}

/**
 * The indefinite article for one kind word (`a number`, `an array`,
 * `an enum`), so findings never read "a array" or "a enum". `null` and
 * `undefined` take no article: a value "is null", not "is a null".
 *
 * @param kindWord - Kind word such as `array`, `enum`, or `null`.
 * @returns The article plus the word, or the bare word when no article fits.
 */
function articleAndKind(kindWord: string): string {
  if (kindWord === 'null' || kindWord === 'undefined') {
    return kindWord;
  }
  const firstLetter = kindWord.charAt(0).toLowerCase();
  const article = 'aeiou'.includes(firstLetter) ? 'an' : 'a';
  return `${article} ${kindWord}`;
}

/**
 * Names the JSON-ish kind of a manifest default value for messages:
 * `string`, `number`, `boolean`, `null`, `array`, or `object`. The
 * default is `unknown` at the schema boundary because its type follows
 * the declared variable type.
 *
 * @param value - Default value to describe.
 * @returns Its kind word.
 */
function defaultKindName(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  return typeof value;
}

/**
 * Checks one `default` value against the type its variable declares:
 * a number variable needs a numeric default, a boolean a boolean, and
 * the string-like types (string, color, enum) a string. The schema
 * cannot check this because `default` is `unknown` there.
 *
 * @param variable - Variable whose default is checked.
 * @param manifestFile - Absolute path of `block.yaml`.
 * @param index - Variable position in the manifest list, for key paths.
 * @returns The finding, or undefined when the default fits.
 */
function defaultTypeFinding(
  variable: BlockVariable,
  manifestFile: string,
  index: number,
): Finding | undefined {
  if (!Object.hasOwn(variable, 'default') || variable.default === undefined) {
    return undefined;
  }
  const expectedKind =
    variable.type === 'number' ? 'number' : variable.type === 'boolean' ? 'boolean' : 'string';
  const actualKind = defaultKindName(variable.default);
  if (actualKind !== expectedKind) {
    return semanticFinding(
      manifestFile,
      `variables[${String(index)}].default`,
      `Variable '${variable.id}' is ${articleAndKind(variable.type)} but its default is ${articleAndKind(actualKind)}.`,
      `Set the default of '${variable.id}' in ${manifestFile} to ${articleAndKind(expectedKind)}.`,
    );
  }
  return undefined;
}

/**
 * Checks the manifest rules the zod schema cannot express: the name
 * must be a usable block name and match the folder the manifest sits
 * in (cue authors find blocks by folder-derived names; a manifest in
 * the blocks root, with no folder name, is refused), variable ids and
 * layers must be unique,
 * enum variables must list their values and keep their default inside
 * them, defaults must match their declared type, a numeric duration
 * default must respect the minimum duration, the description must say
 * something (the schema allows an empty string), and the composition
 * must be an HTML file inside the block folder.
 *
 * @param manifest - Validated manifest.
 * @param manifestFile - Absolute path of `block.yaml`.
 * @param expectedName - Folder-derived block name, such as
 *   `series/counter`; empty for a manifest at the blocks root.
 * @returns Every semantic finding, in manifest order.
 */
export function lintManifestSemantics(
  manifest: BlockManifest,
  manifestFile: string,
  expectedName: string,
): Finding[] {
  const findings: Finding[] = [];

  if (manifest.description.trim() === '') {
    findings.push(
      semanticFinding(
        manifestFile,
        'description',
        'Description is empty.',
        `Describe what '${manifest.name}' does in ${manifestFile} so cue writers can find it with blocks list.`,
      ),
    );
  }
  // The name must be one `blocks new` would accept, even when it matches
  // its folder: a three-segment or uppercase folder name is exactly as
  // unusable as a mismatched one, so lint refuses the same names the
  // scaffold refuses. A manifest directly in the blocks root has no
  // folder name at all, which is refused for the same reason.
  if (parseBlockName(manifest.name) === undefined) {
    findings.push(
      semanticFinding(
        manifestFile,
        'name',
        `Block name '${manifest.name}' is not a usable block name.`,
        'Use <name> or <group>/<name> with lowercase words joined by dashes, for example series/counter.',
      ),
    );
  } else if (expectedName === '') {
    findings.push(
      semanticFinding(
        manifestFile,
        'name',
        `Block '${manifest.name}' sits directly in the blocks folder.`,
        `Move it into a folder named '${manifest.name}' so cues can find it by name.`,
      ),
    );
  } else if (manifest.name !== expectedName) {
    findings.push(
      semanticFinding(
        manifestFile,
        'name',
        `Block name '${manifest.name}' does not match its folder '${expectedName}'.`,
        `Set name to '${expectedName}' in ${manifestFile}.`,
      ),
    );
  }

  const seenLayers = new Set<string>();
  manifest.layer.forEach((layerName, index) => {
    if (seenLayers.has(layerName)) {
      findings.push(
        semanticFinding(
          manifestFile,
          `layer[${String(index)}]`,
          `Duplicate layer '${layerName}'.`,
          `List each layer once for '${manifest.name}'.`,
        ),
      );
    }
    seenLayers.add(layerName);
  });

  if (
    typeof manifest.duration.default === 'number' &&
    manifest.duration.default < manifest.duration.min_s
  ) {
    findings.push(
      semanticFinding(
        manifestFile,
        'duration.default',
        `Default duration ${String(manifest.duration.default)}s is below the minimum duration ${String(manifest.duration.min_s)}s.`,
        'Raise duration.default or lower duration.min_s in the manifest.',
      ),
    );
  }

  const seenVariableIds = new Set<string>();
  manifest.variables.forEach((variable, index) => {
    if (seenVariableIds.has(variable.id)) {
      findings.push(
        semanticFinding(
          manifestFile,
          `variables[${String(index)}].id`,
          `Duplicate variable id '${variable.id}'.`,
          `Rename or remove the second '${variable.id}' variable in ${manifestFile}.`,
        ),
      );
    }
    seenVariableIds.add(variable.id);

    const typeFinding = defaultTypeFinding(variable, manifestFile, index);
    if (typeFinding !== undefined) {
      findings.push(typeFinding);
    }

    if (variable.type === 'enum') {
      if (variable.values === undefined || variable.values.length === 0) {
        findings.push(
          semanticFinding(
            manifestFile,
            `variables[${String(index)}].values`,
            `Enum variable '${variable.id}' declares no values.`,
            `List the allowed values of '${variable.id}' under variables[${String(index)}].values.`,
          ),
        );
      } else {
        const seenValues = new Set<string>();
        variable.values.forEach((enumValue, valueIndex) => {
          if (seenValues.has(enumValue)) {
            findings.push(
              semanticFinding(
                manifestFile,
                `variables[${String(index)}].values[${String(valueIndex)}]`,
                `Duplicate enum value '${enumValue}' in variable '${variable.id}'.`,
                `List each allowed value of '${variable.id}' once.`,
              ),
            );
          }
          seenValues.add(enumValue);
        });
        if (
          Object.hasOwn(variable, 'default') &&
          typeof variable.default === 'string' &&
          !variable.values.includes(variable.default)
        ) {
          findings.push(
            semanticFinding(
              manifestFile,
              `variables[${String(index)}].default`,
              `Default '${variable.default}' is not one of the enum values for '${variable.id}'.`,
              `Use one of ${variable.values.map((value) => `'${value}'`).join(', ')} as the default of '${variable.id}'.`,
            ),
          );
        }
      }
    } else if (variable.values !== undefined) {
      findings.push(
        semanticFinding(
          manifestFile,
          `variables[${String(index)}].values`,
          `Variable '${variable.id}' lists values but is not an enum.`,
          `Remove values from '${variable.id}' or change its type to enum.`,
        ),
      );
    }
  });

  const compositionSegments = manifest.composition.split(/[\\/]/);
  const escapesFolder =
    manifest.composition.startsWith('/') ||
    /^[A-Za-z]:/.test(manifest.composition) ||
    compositionSegments.includes('..');
  if (escapesFolder) {
    findings.push(
      semanticFinding(
        manifestFile,
        'composition',
        `Composition '${manifest.composition}' does not stay inside its block folder.`,
        'Name a composition file inside the block folder, without .. or an absolute path.',
      ),
    );
  }
  if (!manifest.composition.toLowerCase().endsWith('.html')) {
    findings.push(
      semanticFinding(
        manifestFile,
        'composition',
        `Composition '${manifest.composition}' must be an .html file.`,
        'Point composition at the HyperFrames .html file inside the block folder.',
      ),
    );
  }

  return findings;
}

/**
 * `data-var-<kind>="id"` bindings: HyperFrames binds the named variable
 * without script, so each match is a direct use of that variable.
 */
const DATA_VAR_PATTERN = /\bdata-var-[A-Za-z0-9_-]+\s*=\s*["']([^"']+)["']/g;
/** CSS custom property reads, `var(--id)`. */
const CSS_VAR_PATTERN = /\bvar\(\s*--([A-Za-z0-9_-]+)/g;
/**
 * `window.__CUTROOM__.vars.<id>` and `vars["<id>"]` reads, the Cutroom
 * runtime variable access (task P5.02). Optional chaining is tolerated
 * because compositions guard against a missing runtime in previews.
 */
const CUTROOM_VARS_PATTERN =
  /__CUTROOM__\s*(?:\?\.)?\.?\s*vars\s*(?:\?\.)?\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*["']([^"']+)["']\s*\])/g;
/** `data-composition-variables='[...]'` declarations on the root element. */
const DECLARED_VARIABLES_PATTERN = /\bdata-composition-variables\s*=\s*(["'])([\s\S]*?)\1/g;
/** `window.__hyperframes.getVariables()` reads every variable at once. */
const GET_VARIABLES_PATTERN = /\bgetVariables\s*\(/;
/**
 * A bare `__CUTROOM__.vars` reference: not followed by member access
 * (`.`, `?.`, or `[`), so the object itself escapes into code that may
 * read any variable through it. Detected independently of direct reads,
 * because one direct read must not mask a bare reference elsewhere.
 */
const BARE_CUTROOM_VARS_PATTERN = /__CUTROOM__\s*(?:\?\.)?\.?\s*vars\b(?!\s*(?:\?\.\s*|\.\s*|\[))/;
/**
 * A dynamic bracket read, `__CUTROOM__.vars[key]`, where the id is not a
 * string literal: like the bare object, it can reach any variable.
 */
const DYNAMIC_CUTROOM_VARS_PATTERN =
  /__CUTROOM__\s*(?:\?\.)?\.?\s*vars\s*(?:\?\.\s*)?\[\s*(?!["'])/;

/**
 * Converts a character offset in the composition text to its 1-based
 * line number, for precise mismatch findings.
 *
 * @param text - Composition source text.
 * @param offset - Character offset of the use.
 * @returns The 1-based line number.
 */
function lineAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (text[index] === '\n') {
      line += 1;
    }
  }
  return line;
}

/**
 * Extracts every variable a composition reads directly: `data-var-*`
 * bindings, CSS `var(--id)` reads, and `window.__CUTROOM__.vars`
 * member reads. `data-composition-variables` declarations are the
 * composition's interface, not a read, and `data-variable-values`
 * keys set values for an embedded child composition, so neither
 * counts as a use by this block. A composition that instead reads
 * variables dynamically (`getVariables()`, a bare `__CUTROOM__.vars`
 * object, or a non-literal bracket read) is marked dynamic, because
 * then any declared variable may be used and the unused check must
 * stay silent. Dynamic detection is independent of direct reads, so
 * a direct read beside a bare reference still marks the composition
 * dynamic.
 *
 * @param compositionText - Composition source text.
 * @returns The direct uses with first-use lines, sorted by id, and the
 *   dynamic-access flag.
 */
export function extractCompositionVariables(
  compositionText: string,
): CompositionVariableExtraction {
  const firstOffsetById = new Map<string, number>();
  /**
   * Records one use when it is the earliest seen for its id.
   *
   * @param id - Variable id read.
   * @param offset - Character offset of the read.
   */
  const recordUse = (id: string, offset: number): void => {
    const trimmedId = id.trim();
    if (trimmedId === '') {
      return;
    }
    const existingOffset = firstOffsetById.get(trimmedId);
    if (existingOffset === undefined || offset < existingOffset) {
      firstOffsetById.set(trimmedId, offset);
    }
  };

  for (const match of compositionText.matchAll(DATA_VAR_PATTERN)) {
    recordUse(match[1] ?? '', match.index);
  }
  for (const match of compositionText.matchAll(CSS_VAR_PATTERN)) {
    recordUse(match[1] ?? '', match.index);
  }
  for (const match of compositionText.matchAll(CUTROOM_VARS_PATTERN)) {
    recordUse(match[1] ?? match[2] ?? '', match.index);
  }

  const usesDynamicVariables =
    GET_VARIABLES_PATTERN.test(compositionText) ||
    BARE_CUTROOM_VARS_PATTERN.test(compositionText) ||
    DYNAMIC_CUTROOM_VARS_PATTERN.test(compositionText);

  const uses: CompositionVariableUse[] = [...firstOffsetById.entries()]
    .map(([id, offset]) => ({ id, line: lineAtOffset(compositionText, offset) }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return { uses, usesDynamicVariables };
}

/** Variable types a HyperFrames declaration may carry into a manifest. */
const DECLARED_VARIABLE_TYPES: readonly string[] = ['string', 'number', 'boolean', 'enum', 'color'];

/**
 * Reads the `data-composition-variables` declarations of a composition
 * into manifest variables: HyperFrames types map straight across, the
 * label becomes the description, enum options become `values`, and an
 * unrecognised type falls back to `string` so the generated manifest
 * always validates and the agent can retime it by hand.
 *
 * @param compositionText - Composition source text.
 * @returns The declared variables in document order.
 */
export function compositionDeclaredVariables(compositionText: string): BlockVariable[] {
  const variables: BlockVariable[] = [];
  for (const match of compositionText.matchAll(DECLARED_VARIABLES_PATTERN)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[2] ?? '') as unknown;
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) {
      continue;
    }
    for (const entry of parsed) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        continue;
      }
      const declaration = entry as Record<string, unknown>;
      const idValue = declaration.id;
      if (typeof idValue !== 'string' || idValue.trim() === '') {
        continue;
      }
      const typeValue = declaration.type;
      const variableType =
        typeof typeValue === 'string' && DECLARED_VARIABLE_TYPES.includes(typeValue)
          ? typeValue
          : 'string';
      const variable: BlockVariable = {
        id: idValue,
        type: variableType as BlockVariable['type'],
      };
      const mutableVariable = variable as {
        default?: unknown;
        description?: string;
        values?: string[];
      };
      if (Object.hasOwn(declaration, 'default')) {
        mutableVariable.default = declaration.default;
      }
      const labelValue = declaration.label;
      if (typeof labelValue === 'string' && labelValue.trim() !== '') {
        mutableVariable.description = labelValue;
      }
      if (variableType === 'enum' && Array.isArray(declaration.options)) {
        const optionValues: string[] = [];
        for (const option of declaration.options) {
          if (typeof option === 'object' && option !== null && !Array.isArray(option)) {
            const optionValue: unknown = (option as { value?: unknown }).value;
            if (typeof optionValue === 'string') {
              optionValues.push(optionValue);
            }
          }
        }
        if (optionValues.length > 0) {
          mutableVariable.values = optionValues;
        }
      }
      variables.push(variable);
    }
  }
  return variables;
}

/**
 * Builds the scaffold manifest for a new block: one string `title`
 * variable, the front layer, and a two-second default duration, so a
 * freshly scaffolded block passes `blocks lint` before the agent edits
 * it into shape.
 *
 * @param blockName - Validated block name, such as `series/counter`.
 * @returns The manifest data to write as `block.yaml`.
 */
export function scaffoldBlockManifest(blockName: string): BlockManifest {
  return {
    version: 1,
    name: blockName,
    description: `New ${blockName} block. Replace this description with what the block does.`,
    layer: ['front'],
    duration: { min_s: 0.6, default: 2 },
    variables: [
      { id: 'title', type: 'string', default: 'Hello', description: 'Text shown by the block.' },
    ],
    safe_zone: true,
    composition: 'index.html',
  };
}

/**
 * Builds the scaffold composition for a new block: a standalone
 * HyperFrames document (the shape `hyperframes lint` accepts for a
 * single file) that binds the manifest `title` variable and registers
 * a fixed-length timeline. The runtime hooks land with task P5.02, so
 * the script records the duration only; the bound fallback text is
 * what renders until then.
 *
 * @param blockName - Validated block name, used for the composition id.
 * @param manifest - Scaffold manifest whose variables are declared.
 * @returns The `index.html` text, ending with a newline.
 */
export function scaffoldCompositionHtml(blockName: string, manifest: BlockManifest): string {
  const compositionId = blockName.replace(/[^A-Za-z0-9_-]+/g, '-');
  const declarations = manifest.variables.map((variable) => ({
    id: variable.id,
    type: variable.type,
    label: variable.description ?? variable.id,
    ...(Object.hasOwn(variable, 'default') ? { default: variable.default } : {}),
  }));
  // The declarations ride in a single-quoted attribute, so an apostrophe
  // in a label or default must not be able to break out of it.
  const declarationsAttribute = JSON.stringify(declarations).replaceAll("'", '&#39;');
  return [
    '<!doctype html>',
    `<html lang="en" data-composition-variables='${declarationsAttribute}'>`,
    '<head><meta charset="utf-8"></head>',
    '<body>',
    `  <div id="root" data-composition-id="${compositionId}" data-start="0" data-duration="2" data-width="1080" data-height="1920">`,
    `    <div id="${compositionId}-title" class="clip" data-start="0" data-duration="2" data-track-index="1" data-var-text="title">Hello</div>`,
    '  </div>',
    '  <script>',
    `    // Cutroom blocks read cue variables at runtime (window.__CUTROOM__.vars, task P5.02).`,
    '    // HyperFrames binds data-var-text above without script, so only the duration is set here.',
    '    window.__timelines = window.__timelines || {};',
    `    window.__timelines["${compositionId}"] = { duration: () => 2 };`,
    '  </script>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/**
 * Builds the usage finding for a block name that {@link parseBlockName}
 * refused, so every caller reports the same shape and fix.
 *
 * @param blockName - Name as given.
 * @param data - Extra finding data, such as the blocks folder.
 * @returns The usage finding.
 */
export function invalidBlockNameFinding(
  blockName: string,
  data?: Record<string, unknown>,
): Finding {
  return finding(USAGE_FINDING_CODE, {
    message: `Block name '${blockName}' is not a usable block name.`,
    hint: 'Use <name> or <group>/<name> with lowercase words joined by dashes, for example series/counter.',
    ...(data !== undefined ? { data } : {}),
  });
}
