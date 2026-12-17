import { readFileSync } from 'node:fs';

import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { BlockManifestSchema, loadYamlWithSchema } from '@cutwright/schema';
import type { BlockManifest, BlockVariable, LoadFinding } from '@cutwright/schema';

/**
 * Block manifest loading and checks (task P5.01, architecture section
 * 3.4): the zod schema is the boundary, and this module adds the
 * semantic rules a schema cannot see (a name that matches its folder,
 * enum defaults that stay inside their values, a duration default that
 * respects the minimum). Finding codes reuse the registered schema
 * range (CR-E11xx) and CLI range (CR-E800x); the graphics range
 * (CR-E61xx) carries the runtime and cue codes, and this module keeps
 * reusing the older ranges for manifest problems.
 *
 * File-size reason (quality section 1): this file stays together
 * because manifest loading, semantic checks, composition variable
 * extraction, and scaffold generation share the block-name rules, the
 * finding codes, and the `LoadedBlock`-adjacent types; splitting them
 * would thread the same constants through several modules for one
 * cohesive manifest lifecycle.
 */

/** Finding code for a block value that is invalid beyond the schema. */
export const INVALID_VALUE_CODE = 'CR-E1104';
/** Finding code for a block name that is not a usable slug name. */
export const USAGE_FINDING_CODE = 'CR-E8001';
/** Finding code for a manifest file that cannot be read. */
export const FILE_IO_CODE = 'CR-E8004';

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
 * Converts loader findings from `@cutwright/schema` into core findings.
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
 * Names the JSON-ish kind of a value for messages: `string`, `number`,
 * `boolean`, `null`, `array`, `object`, or `undefined`. Values are
 * `unknown` at schema boundaries because their type follows a declared
 * variable type. Shared with cue variable validation (`cues.ts`), which
 * reports the same wrong-type findings in the same words.
 *
 * @param value - Value to describe.
 * @returns Its kind word.
 */
export function valueKindName(value: unknown): string {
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
  const actualKind = valueKindName(variable.default);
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
 * Size reason (quality section 1): this stays one function because
 * every check reads the same manifest and appends to the same ordered
 * findings list in manifest order; splitting per-field checks into
 * helpers would pass the manifest, its file path, and the findings
 * list through several calls for no clearer reading.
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

  // Sound ids name <audio> elements in the composition (task P5.13);
  // a duplicate would make mix placement ambiguous, so the manifest
  // itself refuses repeats before any composition is read.
  const seenSoundIds = new Set<string>();
  manifest.sounds?.forEach((sound, index) => {
    if (seenSoundIds.has(sound.id)) {
      findings.push(
        semanticFinding(
          manifestFile,
          `sounds[${String(index)}].id`,
          `Duplicate sound id '${sound.id}'.`,
          `List each sound of '${manifest.name}' once in ${manifestFile}.`,
        ),
      );
    }
    seenSoundIds.add(sound.id);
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
