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

/**
 * `data-var-<kind>="id"` bindings: HyperFrames binds the named variable
 * without script, so each match is a direct use of that variable.
 */
const DATA_VAR_PATTERN = /\bdata-var-[A-Za-z0-9_-]+\s*=\s*["']([^"']+)["']/g;
/** CSS custom property reads, `var(--id)`. */
const CSS_VAR_PATTERN = /\bvar\(\s*--([A-Za-z0-9_-]+)/g;
/**
 * CSS custom property definitions, `--id:` in a style rule or an
 * inline style. A property the composition defines itself inside a
 * `<style>` block or `style` attribute and then consumes locally is
 * styling, not a cue binding, so reads of a locally defined
 * property normally never count as variable uses; a property the
 * composition declares as a cue variable in
 * `data-composition-variables` stays a cue read even when the
 * stylesheet also carries a default definition for it (Codex R2
 * finding 5). A use site always has `)` or `,` after the id, never
 * this definition colon.
 */
const CSS_VAR_DEFINITION_PATTERN = /--([A-Za-z0-9_-]+)\s*:/g;
/**
 * `window.__CUTROOM__.vars.<id>` and `vars["<id>"]` reads, the Cutroom
 * runtime variable access (task P5.02). Optional chaining is tolerated
 * because compositions guard against a missing runtime in previews.
 */
const CUTROOM_VARS_PATTERN =
  /__CUTROOM__\s*(?:\?\.\s*|\.\s*)vars\s*(?:(?:\?\.\s*|\.\s*)([A-Za-z_$][\w$]*)|(?:\?\.\s*)?\[\s*["']([^"']+)["']\s*\])/g;
/** Every `__CUTROOM__.vars` source expression, for the dynamic scan. */
const CUTROOM_VARS_SOURCE_PATTERN = /__CUTROOM__\s*(?:\?\.\s*|\.\s*)vars\b/g;
/** One whole `__CUTROOM__.vars` expression, for assignment classification. */
const CUTROOM_VARS_EXPRESSION_PATTERN =
  /^(?:[A-Za-z_$][\w$]*\s*(?:\?\.\s*|\.\s*))*__CUTROOM__\s*(?:\?\.\s*|\.\s*)vars(?:\s*\?\?\s*\{\s*\})?\s*$/;
/** `data-composition-variables='[...]'` declarations on the root element. */
const DECLARED_VARIABLES_PATTERN = /\bdata-composition-variables\s*=\s*(["'])([\s\S]*?)\1/g;
/**
 * One `getVariables()` call with its receiver chain, such as
 * `window.__hyperframes.getVariables()` or a bare `getVariables()`.
 * The receiver chain is part of the match so a scan can tell the whole
 * source expression from the assignment context around it.
 */
const GET_VARIABLES_CALL_PATTERN =
  /\b(?:[A-Za-z_$][\w$]*\s*(?:\?\.\s*|\.\s*))*getVariables\s*(?:\?\.\s*)?\(\s*\)/g;
/** A `getVariables()` call read straight through a member or literal bracket. */
const GET_VARIABLES_DIRECT_PATTERN =
  /\b(?:[A-Za-z_$][\w$]*\s*(?:\?\.\s*|\.\s*))*getVariables\s*(?:\?\.\s*)?\(\s*\)\s*(?:(?:\?\.\s*|\.\s*)([A-Za-z_$][\w$]*)|(?:\?\.\s*)?\[\s*["']([^"']+)["']\s*\])/g;
/** One whole `getVariables()` call, for assignment classification. */
const GET_VARIABLES_SOURCE_PATTERN =
  /^(?:[A-Za-z_$][\w$]*\s*(?:\?\.\s*|\.\s*))*getVariables\s*(?:\?\.\s*)?\(\s*\)(?:\s*\?\?\s*\{\s*\})?\s*$/;
/** Any `getVariables(...)` call, so a call with arguments counts dynamic. */
const GET_VARIABLES_WITH_ARGS_PATTERN = /\bgetVariables\s*(?:\?\.\s*)?\(([^)]*)\)/g;
/** Plain identifier assignments, for finding vars-object aliases. */
const VARIABLE_ASSIGNMENT_PATTERN = /\b([A-Za-z_$][\w$]*)\s*=(?![=>])\s*([^\n;]+)/g;
/** Declaration destructures, for extracting variables from a vars source. */
const DESTRUCTURE_ASSIGNMENT_PATTERN =
  /\b(?:const|let|var)\s*\{([\s\S]*?)\}\s*=(?![=>])\s*([^\n;]+)/g;
/** One JavaScript identifier. */
const IDENTIFIER_PATTERN = /^[A-Za-z_$][\w$]*$/;

/** Records one static variable use at a character offset. */
type RecordVariableUse = (id: string, offset: number) => void;

/** One character range of the composition text. */
interface TextRange {
  /** First character offset. */
  start: number;
  /** Offset just past the last character. */
  end: number;
}

/** One destructure assignment matched in the composition text. */
interface DestructureRange extends TextRange {
  /** Offset of the closing brace of the destructure pattern. */
  patternCloseIndex: number;
}
/**
 * A bare `__CUTROOM__.vars` reference: not followed by member access
 * (`.`, `?.`, or `[`), so the object itself escapes into code that may
 * read any variable through it. Detected independently of direct reads,
 * because one direct read must not mask a bare reference elsewhere.
 */
// A bare `__CUTROOM__.vars` reference is judged by the occurrence scan
// below (static only inside a recorded alias or destructure assignment),
// not by a standalone pattern, because alias member reads are static.
/**
 * A dynamic bracket read, `__CUTROOM__.vars[key]`, where the id is not a
 * string literal: like the bare object, it can reach any variable.
 */
// A non-literal bracket read is likewise judged by the occurrence scans
// below (dynamic bracket suffixes), for CUTROOM, getVariables(), and alias
// sources alike.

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
 * Escapes one literal name for embedding in a RegExp.
 *
 * @param value - Name as written, such as an alias identifier.
 * @returns The name safe to place inside a pattern.
 */
function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Tells whether one right-hand side is exactly a vars source: a
 * `getVariables()` call, a `__CUTROOM__.vars` expression, or an alias
 * already known to hold the vars object. Member reads off a source are
 * handled by the direct patterns, never by this whole-expression test.
 *
 * @param expressionText - Right-hand side text, trimmed by this helper.
 * @param aliasNames - Alias identifiers known so far.
 * @returns True when the expression is exactly a vars source.
 */
function isVarsSourceExpression(expressionText: string, aliasNames: ReadonlySet<string>): boolean {
  const trimmedExpression = expressionText.trim();
  if (GET_VARIABLES_SOURCE_PATTERN.test(trimmedExpression)) {
    return true;
  }
  if (CUTROOM_VARS_EXPRESSION_PATTERN.test(trimmedExpression)) {
    return true;
  }
  return IDENTIFIER_PATTERN.test(trimmedExpression) && aliasNames.has(trimmedExpression);
}

/**
 * Splits one destructure pattern on its top-level commas, ignoring
 * commas nested in brackets or string defaults.
 *
 * @param patternText - Text between the destructure braces.
 * @returns The pattern parts in order.
 */
function splitDestructureParts(patternText: string): string[] {
  const parts: string[] = [];
  let currentPart = '';
  let bracketDepth = 0;
  let quoteCharacter: string | undefined;
  for (let characterIndex = 0; characterIndex < patternText.length; characterIndex += 1) {
    const character = patternText.charAt(characterIndex);
    if (quoteCharacter !== undefined) {
      currentPart += character;
      if (character === '\\' && characterIndex + 1 < patternText.length) {
        currentPart += patternText.charAt(characterIndex + 1);
        characterIndex += 1;
      } else if (character === quoteCharacter) {
        quoteCharacter = undefined;
      }
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      quoteCharacter = character;
      currentPart += character;
      continue;
    }
    if (character === '{' || character === '[' || character === '(') {
      bracketDepth += 1;
    } else if (character === '}' || character === ']' || character === ')') {
      bracketDepth = Math.max(0, bracketDepth - 1);
    }
    if (character === ',' && bracketDepth === 0) {
      parts.push(currentPart);
      currentPart = '';
      continue;
    }
    currentPart += character;
  }
  parts.push(currentPart);
  return parts;
}

/**
 * Finds the first top-level `:` or `=` separator of one destructure
 * part: the colon of a rename or the equals of a default, whichever
 * separates the variable key from the rest.
 *
 * @param partText - One trimmed destructure part.
 * @returns The separator offset, or -1 when the part is a shorthand.
 */
function destructureKeySeparatorIndex(partText: string): number {
  let bracketDepth = 0;
  let quoteCharacter: string | undefined;
  for (let characterIndex = 0; characterIndex < partText.length; characterIndex += 1) {
    const character = partText.charAt(characterIndex);
    if (quoteCharacter !== undefined) {
      if (character === '\\') {
        characterIndex += 1;
      } else if (character === quoteCharacter) {
        quoteCharacter = undefined;
      }
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      quoteCharacter = character;
    } else if (character === '{' || character === '[' || character === '(') {
      bracketDepth += 1;
    } else if (character === '}' || character === ']' || character === ')') {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (bracketDepth === 0 && (character === ':' || character === '=')) {
      return characterIndex;
    }
  }
  return -1;
}

/**
 * Records the variable keys of one destructure pattern: shorthand
 * (`{title}`), rename (`{title: heading}`), default (`{count = 3}`),
 * and quoted keys (`{"my-var": x}`) all name the variable on the left.
 * A rest part, a computed key, or a key shape this helper cannot name
 * makes the destructure dynamic, because it may reach other variables.
 *
 * @param patternText - Text between the destructure braces.
 * @param patternOffset - Offset of the first pattern character.
 * @param recordUse - Recorder for static uses, shared with the caller.
 * @returns True when the destructure may read variables opaquely.
 */
function recordDestructuredUses(
  patternText: string,
  patternOffset: number,
  recordUse: RecordVariableUse,
): boolean {
  let usesDynamic = false;
  let searchFrom = 0;
  for (const part of splitDestructureParts(patternText)) {
    const foundIndex = patternText.indexOf(part, searchFrom);
    searchFrom = foundIndex === -1 ? searchFrom : foundIndex + part.length;
    const trimmedPart = part.trim();
    if (trimmedPart === '') {
      continue;
    }
    const leadingWhitespace = part.length - part.trimStart().length;
    const partOffset = patternOffset + (foundIndex === -1 ? 0 : foundIndex) + leadingWhitespace;
    if (trimmedPart.startsWith('...')) {
      usesDynamic = true;
      continue;
    }
    const separatorIndex = destructureKeySeparatorIndex(trimmedPart);
    const keyText = (
      separatorIndex === -1 ? trimmedPart : trimmedPart.slice(0, separatorIndex)
    ).trim();
    if (keyText.startsWith('[')) {
      usesDynamic = true;
      continue;
    }
    const quotedKey = /^["']([^"']+)["']$/.exec(keyText);
    if (IDENTIFIER_PATTERN.test(keyText)) {
      recordUse(keyText, partOffset);
    } else if (quotedKey !== null) {
      recordUse(quotedKey[1] ?? '', partOffset);
    } else {
      usesDynamic = true;
    }
  }
  return usesDynamic;
}

/**
 * Tells whether the text just before an offset is a member dot, meaning
 * the name at that offset is a property of another object rather than
 * the alias variable itself.
 *
 * @param text - Composition source text.
 * @param offset - Offset of the name.
 * @returns True when a dot (or optional-chain dot) precedes the name.
 */
function isPrecededByMemberDot(text: string, offset: number): boolean {
  let cursor = offset - 1;
  while (cursor >= 0 && (text.charAt(cursor) === ' ' || text.charAt(cursor) === '\t')) {
    cursor -= 1;
  }
  return cursor >= 0 && text.charAt(cursor) === '.';
}

/**
 * Tells whether the text after a vars source is a static member or
 * literal bracket read, such as `.title`, `?.title`, or `["title"]`.
 *
 * @param suffix - Text following the source expression.
 * @returns True when the suffix reads one named variable.
 */
function suffixIsStaticMemberRead(suffix: string): boolean {
  return /^\s*(?:\?\.\s*|\.\s*)[A-Za-z_$]/.test(suffix) || /^\s*(?:\?\.\s*)?\[\s*["']/.test(suffix);
}

/**
 * Tells whether the text after a vars source is a computed bracket
 * read, such as `[key]`, which may reach any variable.
 *
 * @param suffix - Text following the source expression.
 * @returns True when the suffix is a non-literal bracket read.
 */
function suffixIsDynamicBracketRead(suffix: string): boolean {
  return /^\s*(?:\?\.\s*)?\[(?!["'])/.test(suffix);
}

/**
 * Tells whether the text after a vars source ends the statement or
 * expression there: a semicolon, comma, closing bracket, or end of
 * line. Newlines after spaces still end the statement here because a
 * member continuation would have matched the static-suffix test first.
 *
 * @param suffix - Text following the source expression.
 * @returns True when nothing continues the expression on that line.
 */
function suffixIsTerminator(suffix: string): boolean {
  let cursor = 0;
  while (suffix.charAt(cursor) === ' ' || suffix.charAt(cursor) === '\t') {
    cursor += 1;
  }
  const firstCharacter = suffix.charAt(cursor);
  return (
    firstCharacter === '' ||
    firstCharacter === '\n' ||
    firstCharacter === ';' ||
    firstCharacter === ',' ||
    firstCharacter === ')' ||
    firstCharacter === ']' ||
    firstCharacter === '}'
  );
}

/**
 * Tells whether an offset lies inside any recorded text range.
 *
 * @param offset - Character offset to test.
 * @param ranges - Recorded ranges, such as alias assignment statements.
 * @returns True when a range covers the offset.
 */
function offsetInsideRanges(offset: number, ranges: readonly TextRange[]): boolean {
  return ranges.some((range) => offset >= range.start && offset < range.end);
}

/**
 * Judges one source-expression occurrence (a `getVariables()` call or a
 * `__CUTROOM__.vars` expression): static when it is read through a
 * member or literal bracket, or when it sits inside a recorded alias
 * or destructure assignment; dynamic when it is computed, passed,
 * returned, spread, or otherwise escapes opaquely.
 *
 * @param text - Composition source text.
 * @param matchIndex - Offset where the source expression starts.
 * @param matchEnd - Offset just past the source expression.
 * @param staticRanges - Recorded alias and destructure assignment ranges.
 * @returns True when this occurrence may read variables opaquely.
 */
function sourceOccurrenceIsDynamic(
  text: string,
  matchIndex: number,
  matchEnd: number,
  staticRanges: readonly TextRange[],
): boolean {
  const suffix = text.slice(matchEnd);
  if (suffixIsDynamicBracketRead(suffix)) {
    return true;
  }
  if (suffixIsStaticMemberRead(suffix)) {
    return false;
  }
  if (!suffixIsTerminator(suffix)) {
    return true;
  }
  return !offsetInsideRanges(matchIndex, staticRanges);
}

/**
 * Finds vars-object aliases: identifiers assigned a vars source
 * directly, or assigned another alias (chains resolve by looping to a
 * fixed point). Each recorded assignment range later proves its
 * right-hand side static. This is a textual, scope-free heuristic like
 * the rest of the extractor, so a name reused for an unrelated object
 * can only add static-looking reads, never hide a dynamic escape:
 * escapes are still judged per occurrence below.
 *
 * @param text - Composition source text.
 * @returns The alias names and the ranges of their source assignments.
 */
function collectVarsAliases(text: string): { aliasNames: Set<string>; ranges: TextRange[] } {
  const assignments = [...text.matchAll(VARIABLE_ASSIGNMENT_PATTERN)];
  const aliasNames = new Set<string>();
  const ranges: TextRange[] = [];
  let foundNewAlias = true;
  while (foundNewAlias) {
    foundNewAlias = false;
    for (const assignment of assignments) {
      const aliasName = assignment[1] ?? '';
      if (aliasName === '' || aliasNames.has(aliasName)) {
        continue;
      }
      if (isVarsSourceExpression(assignment[2] ?? '', aliasNames)) {
        aliasNames.add(aliasName);
        ranges.push({ start: assignment.index, end: assignment.index + assignment[0].length });
        foundNewAlias = true;
      }
    }
  }
  return { aliasNames, ranges };
}

/**
 * Extracts variables destructured from a vars source (a `getVariables()`
 * call, `__CUTROOM__.vars`, or a known alias) and records each matched
 * destructure range for the occurrence scans.
 *
 * @param text - Composition source text.
 * @param aliasNames - Alias identifiers known to hold the vars object.
 * @param recordUse - Recorder for static uses, shared with the caller.
 * @returns Whether any destructure was opaque, plus the matched ranges.
 */
function extractDestructuredUses(
  text: string,
  aliasNames: ReadonlySet<string>,
  recordUse: RecordVariableUse,
): { usesDynamicVariables: boolean; ranges: DestructureRange[] } {
  let usesDynamicVariables = false;
  const ranges: DestructureRange[] = [];
  for (const match of text.matchAll(DESTRUCTURE_ASSIGNMENT_PATTERN)) {
    if (!isVarsSourceExpression(match[2] ?? '', aliasNames)) {
      continue;
    }
    const patternText = match[1] ?? '';
    const patternOffset = match.index + match[0].indexOf('{') + 1;
    if (recordDestructuredUses(patternText, patternOffset, recordUse)) {
      usesDynamicVariables = true;
    }
    const closingBrace = /\}\s*=(?![=>])/.exec(match[0]);
    ranges.push({
      start: match.index,
      end: match.index + match[0].length,
      patternCloseIndex: match.index + (closingBrace?.index ?? match[0].indexOf('}')),
    });
  }
  return { usesDynamicVariables, ranges };
}

/**
 * Records member and literal bracket reads through each vars alias.
 * Reads where the alias name is a property of another object
 * (`other.vars.title`) are skipped; the direct CUTROOM pattern still
 * captures the genuine `__CUTROOM__.vars` case.
 *
 * @param text - Composition source text.
 * @param aliasNames - Alias identifiers known to hold the vars object.
 * @param recordUse - Recorder for static uses, shared with the caller.
 */
function extractAliasUses(
  text: string,
  aliasNames: ReadonlySet<string>,
  recordUse: RecordVariableUse,
): void {
  for (const aliasName of aliasNames) {
    const memberPattern = new RegExp(
      `\\b${escapeRegExpLiteral(aliasName)}\\s*(?:(?:\\?\\.\\s*|\\.\\s*)([A-Za-z_$][\\w$]*)|(?:\\?\\.\\s*)?\\[\\s*["']([^"']+)["']\\s*\\])`,
      'g',
    );
    for (const match of text.matchAll(memberPattern)) {
      if (isPrecededByMemberDot(text, match.index)) {
        continue;
      }
      recordUse(match[1] ?? match[2] ?? '', match.index);
    }
  }
}

/**
 * Judges one alias occurrence: static as a definition from a vars
 * source, as a member or literal read, or as the right-hand side of a
 * recorded alias or destructure assignment; dynamic when it escapes
 * (passed, returned, spread, computed, or reassigned from a non-source).
 * Property names on other objects and destructure pattern positions
 * are not reads of the alias object at all.
 *
 * @param text - Composition source text.
 * @param matchIndex - Offset of this alias occurrence.
 * @param aliasName - Alias identifier at the occurrence.
 * @param aliasNames - All known alias identifiers, for reassignment checks.
 * @param staticRanges - Recorded alias and destructure assignment ranges.
 * @param destructureRanges - Recorded destructure ranges with pattern spans.
 * @returns True when this occurrence may read variables opaquely.
 */
function aliasOccurrenceIsDynamic(
  text: string,
  matchIndex: number,
  aliasName: string,
  aliasNames: ReadonlySet<string>,
  staticRanges: readonly TextRange[],
  destructureRanges: readonly DestructureRange[],
): boolean {
  if (isPrecededByMemberDot(text, matchIndex)) {
    return false;
  }
  const insideDestructurePattern = destructureRanges.some(
    (range) => matchIndex >= range.start && matchIndex < range.patternCloseIndex,
  );
  if (insideDestructurePattern) {
    return false;
  }
  const suffix = text.slice(matchIndex + aliasName.length);
  const prefix = text.slice(0, matchIndex).trimEnd();
  // A declaration without an initializer (`let vars;`) binds the name
  // without reading the object, so it cannot be an opaque escape.
  if (suffixIsTerminator(suffix) && /(?:^|[^\w$])(?:const|let|var)$/.test(prefix)) {
    return false;
  }
  const assignmentMatch = /^\s*=(?![=>])\s*([^\n;]*)/.exec(suffix);
  if (assignmentMatch !== null) {
    return !isVarsSourceExpression(assignmentMatch[1] ?? '', aliasNames);
  }
  if (suffixIsDynamicBracketRead(suffix)) {
    return true;
  }
  if (suffixIsStaticMemberRead(suffix)) {
    return false;
  }
  if (suffixIsTerminator(suffix) && offsetInsideRanges(matchIndex, staticRanges)) {
    return false;
  }
  // An object-literal key (`{vars: 1}`) names a property, not the alias.
  if (suffix.trimStart().startsWith(':') && (prefix.endsWith('{') || prefix.endsWith(','))) {
    return false;
  }
  return true;
}

/**
 * Blanks every HTML comment (`<!-- ... -->`, plus an unterminated
 * comment running to end of text) with spaces, preserving offsets
 * and newlines, so structural scans over the masked copy never see
 * commented-out markup while line numbers stay aligned with the
 * original text.
 *
 * @param text - Composition source text.
 * @returns The masked text, the same length as the input.
 */
export function maskHtmlComments(text: string): string {
  const masked: string[] = [];
  for (let index = 0; index < text.length; index += 1) {
    masked.push(text.charAt(index));
  }
  const blankRange = (start: number, end: number): void => {
    for (let index = start; index < end && index < masked.length; index += 1) {
      if (masked[index] !== '\n') {
        masked[index] = ' ';
      }
    }
  };
  let searchFrom = 0;
  for (;;) {
    const commentStart = text.indexOf('<!--', searchFrom);
    if (commentStart === -1) {
      break;
    }
    const commentEnd = text.indexOf('-->', commentStart + 4);
    if (commentEnd === -1) {
      blankRange(commentStart, text.length);
      break;
    }
    blankRange(commentStart, commentEnd + 3);
    searchFrom = commentEnd + 3;
  }
  return masked.join('');
}

/**
 * Collects the CSS custom properties a composition defines itself:
 * actual declarations inside `<style>` blocks or `style` attributes
 * only (Codex R2 finding 5). A `--id:` sequence in script text,
 * prose, or a comment is not a CSS declaration and must never
 * suppress a `var(--id)` cue read.
 *
 * @param text - Comment-masked composition text.
 * @returns The locally defined custom property ids (without `--`).
 */
function locallyDefinedCssProperties(text: string): Set<string> {
  const properties = new Set<string>();
  const collectFrom = (cssText: string): void => {
    for (const match of cssText.matchAll(CSS_VAR_DEFINITION_PATTERN)) {
      properties.add(match[1] ?? '');
    }
  };
  for (const match of text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    collectFrom(match[1] ?? '');
  }
  for (const match of text.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    collectFrom(match[1] ?? match[2] ?? '');
  }
  return properties;
}

/**
 * Extracts every variable a composition reads directly: `data-var-*`
 * bindings, CSS `var(--id)` reads, `window.__CUTROOM__.vars` member
 * and literal bracket reads (optional chaining tolerated at every
 * hop), the documented `window.__hyperframes.getVariables()` reads
 * (destructured, direct member or literal, or through an alias assigned
 * from the call), and the same shapes through a `__CUTROOM__.vars`
 * alias. `data-composition-variables` declarations are the
 * composition's interface, not a read, and `data-variable-values`
 * keys set values for an embedded child composition, so neither
 * counts as a use by this block. Only computed or opaque access (a
 * non-literal bracket, a destructure rest or computed key, a vars
 * object passed, returned, or spread, a `getVariables()` call with
 * arguments) marks the composition dynamic, because then any declared
 * variable may be used and the unused check must stay silent. A
 * discarded alias (`const vars = getVariables()` with no read through
 * it) reads nothing, so it stays static and its declared variables
 * report as unused. Dynamic detection is independent of direct
 * reads, so an opaque escape beside a direct read still marks the
 * composition dynamic.
 *
 * Size reason (quality section 1): this stays one orchestrating
 * function because its phases share the first-use map and the dynamic
 * verdict depends on aliases and destructure ranges found by earlier
 * phases; the phases themselves live in the helpers above, each under
 * the size limit on its own.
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
  const commentMaskedText = maskHtmlComments(compositionText);
  const locallyDefined = locallyDefinedCssProperties(commentMaskedText);
  const declaredCueIds = new Set(
    compositionDeclaredVariables(commentMaskedText).map((variable) => variable.id),
  );
  for (const match of compositionText.matchAll(CSS_VAR_PATTERN)) {
    const id = match[1] ?? '';
    if (declaredCueIds.has(id) || !locallyDefined.has(id)) {
      recordUse(id, match.index);
    }
  }
  for (const match of compositionText.matchAll(CUTROOM_VARS_PATTERN)) {
    recordUse(match[1] ?? match[2] ?? '', match.index);
  }
  for (const match of compositionText.matchAll(GET_VARIABLES_DIRECT_PATTERN)) {
    recordUse(match[1] ?? match[2] ?? '', match.index);
  }

  const { aliasNames, ranges: aliasAssignmentRanges } = collectVarsAliases(compositionText);
  const destructured = extractDestructuredUses(compositionText, aliasNames, recordUse);
  extractAliasUses(compositionText, aliasNames, recordUse);
  const staticRanges: TextRange[] = [...aliasAssignmentRanges, ...destructured.ranges];

  let usesDynamicVariables = destructured.usesDynamicVariables;
  for (const match of compositionText.matchAll(GET_VARIABLES_CALL_PATTERN)) {
    if (
      sourceOccurrenceIsDynamic(
        compositionText,
        match.index,
        match.index + match[0].length,
        staticRanges,
      )
    ) {
      usesDynamicVariables = true;
    }
  }
  for (const match of compositionText.matchAll(GET_VARIABLES_WITH_ARGS_PATTERN)) {
    if ((match[1] ?? '').trim() !== '') {
      usesDynamicVariables = true;
    }
  }
  for (const match of compositionText.matchAll(CUTROOM_VARS_SOURCE_PATTERN)) {
    if (
      sourceOccurrenceIsDynamic(
        compositionText,
        match.index,
        match.index + match[0].length,
        staticRanges,
      )
    ) {
      usesDynamicVariables = true;
    }
  }
  for (const aliasName of aliasNames) {
    const aliasPattern = new RegExp(`\\b${escapeRegExpLiteral(aliasName)}\\b`, 'g');
    for (const match of compositionText.matchAll(aliasPattern)) {
      if (
        aliasOccurrenceIsDynamic(
          compositionText,
          match.index,
          aliasName,
          aliasNames,
          staticRanges,
          destructured.ranges,
        )
      ) {
        usesDynamicVariables = true;
      }
    }
  }

  const uses: CompositionVariableUse[] = [...firstOffsetById.entries()]
    .map(([id, offset]) => ({ id, line: lineAtOffset(compositionText, offset) }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return { uses, usesDynamicVariables };
}

/**
 * One render-dependent browser API a composition must never use
 * (task P5.02, constitution C3): unseeded randomness and wall-clock
 * reads make the same cue draw different frames on every render,
 * network calls make rendering depend on external state and break
 * offline rendering, and timers schedule work the frame seek cannot
 * see, so `blocks lint` refuses all of them (finding code
 * `CR-E6102`, registered by the P5.02 review fix) and blocks derive
 * values from the frame and the seeded runtime stream
 * `window.__CUTROOM_RUNTIME__.random(seed)` instead. The bare
 * `Date()` call form is the wall-clock read the task's "no `Date`"
 * bullet covers; it is reported as `Date()` and deduped against the
 * `new Date` form that also contains it.
 */
export type NondeterministicApi =
  | 'Math.random'
  | 'Date.now'
  | 'new Date'
  | 'Date()'
  | 'performance.now'
  | 'fetch'
  | 'setTimeout'
  | 'setInterval'
  | 'XMLHttpRequest'
  | 'WebSocket'
  | 'EventSource'
  | 'sendBeacon';

/**
 * One nondeterministic API use in a composition, with its 1-based
 * line so the finding points at the exact place to fix. `file` is
 * set only for uses in a referenced script, which the lint locates
 * in that script file instead of the composition.
 */
export interface NondeterministicCompositionUse {
  /** The API as written in the composition. */
  api: NondeterministicApi;
  /** 1-based line of the use. */
  line: number;
  /** Referenced script file, when the use is in one. */
  file?: string;
}

/**
 * One referenced script's source, handed to
 * {@link findNondeterministicCompositionUses} so network, timer, and
 * nondeterministic calls in `<script src="...">` files are linted
 * exactly like inline script code.
 */
export interface ReferencedCompositionScript {
  /** Absolute path of the script file, for finding locations. */
  file: string;
  /** Script source text. */
  text: string;
}

/**
 * The textual patterns for {@link findNondeterministicCompositionUses}.
 * Word boundaries keep longer identifiers that merely contain a
 * name (`myMath.random`, `update.now`) from matching, while a
 * member read on any object (`obj.Math.random`) still flags, since
 * the capability is what matters, not the receiver spelling.
 */
const NONDETERMINISTIC_API_PATTERNS: readonly {
  api: NondeterministicApi;
  pattern: RegExp;
}[] = [
  { api: 'Math.random', pattern: /\bMath\s*\.\s*random\b/g },
  { api: 'Date.now', pattern: /\bDate\s*\.\s*now\b/g },
  { api: 'new Date', pattern: /\bnew\s+Date\b/g },
  { api: 'Date()', pattern: /\bDate\s*\(/g },
  { api: 'performance.now', pattern: /\bperformance\s*\.\s*now\b/g },
  { api: 'fetch', pattern: /\bfetch\s*\(/g },
  { api: 'setTimeout', pattern: /\bsetTimeout\s*\(/g },
  { api: 'setInterval', pattern: /\bsetInterval\s*\(/g },
  { api: 'XMLHttpRequest', pattern: /\bXMLHttpRequest\b/g },
  { api: 'WebSocket', pattern: /\bWebSocket\s*\(/g },
  { api: 'EventSource', pattern: /\bEventSource\s*\(/g },
  { api: 'sendBeacon', pattern: /\bsendBeacon\s*\(/g },
];

/** Keywords after which a `/` opens a regex literal instead of division. */
const REGEX_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);

/**
 * Masks every non-code character of one JavaScript source (comments,
 * string and template-literal text, and regex literals) with spaces,
 * preserving offsets and newlines, so the API patterns below only
 * ever match executable code. Template interpolations stay code (the
 * text around `${...}` is masked), and a `/` opens a regex literal
 * only where an operand cannot precede it, so division keeps the
 * code after it scannable. This is a lexical mask, not a parser: it
 * knows nothing of scopes, and a regex after a closing brace (a
 * block end) reads as division. Both limits can only over-mask
 * exotic code, never invent a call.
 *
 * @param scriptText - JavaScript source to mask.
 * @returns The masked text, the same length as the input.
 */
function maskJavaScriptNonCode(scriptText: string): string {
  const masked: string[] = Array.from({ length: scriptText.length }, (_unused, index) =>
    scriptText.charAt(index),
  );
  const blank = (index: number): void => {
    if (masked[index] !== '\n') {
      masked[index] = ' ';
    }
  };
  // Frame stack: 'code' frames carry a brace depth (only the
  // interpolation frames opened by `${` ever pop on `}` at depth 0);
  // 'template' frames mask literal text.
  const frames: ('code' | 'template')[] = ['code'];
  const braceDepths: number[] = [0];
  let index = 0;
  let previousToken: 'operand' | 'operator' | 'start' = 'start';
  let currentWord = '';
  const finishWord = (): void => {
    if (currentWord !== '') {
      previousToken = REGEX_PREFIX_KEYWORDS.has(currentWord) ? 'operator' : 'operand';
      currentWord = '';
    }
  };
  while (index < masked.length) {
    const character = scriptText.charAt(index);
    if (frames[frames.length - 1] === 'template') {
      if (character === '\\') {
        blank(index);
        if (index + 1 < masked.length) {
          blank(index + 1);
        }
        index += 2;
        continue;
      }
      if (character === '`') {
        blank(index);
        frames.pop();
        braceDepths.pop();
        previousToken = 'operand';
        index += 1;
        continue;
      }
      if (character === '$' && scriptText.charAt(index + 1) === '{') {
        blank(index);
        blank(index + 1);
        frames.push('code');
        braceDepths.push(0);
        previousToken = 'operator';
        currentWord = '';
        index += 2;
        continue;
      }
      blank(index);
      index += 1;
      continue;
    }
    // Code frame.
    const nextCharacter = scriptText.charAt(index + 1);
    if (character === '/' && nextCharacter === '/') {
      finishWord();
      while (index < masked.length && scriptText.charAt(index) !== '\n') {
        blank(index);
        index += 1;
      }
      continue;
    }
    if (character === '/' && nextCharacter === '*') {
      finishWord();
      blank(index);
      blank(index + 1);
      index += 2;
      while (
        index < masked.length &&
        !(scriptText.charAt(index) === '*' && scriptText.charAt(index + 1) === '/')
      ) {
        blank(index);
        index += 1;
      }
      if (index < masked.length) {
        blank(index);
        blank(index + 1);
        index += 2;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      finishWord();
      const quote = character;
      blank(index);
      index += 1;
      while (index < masked.length) {
        const stringCharacter = scriptText.charAt(index);
        blank(index);
        index += 1;
        if (stringCharacter === '\\') {
          if (index < masked.length) {
            blank(index);
            index += 1;
          }
        } else if (stringCharacter === quote || stringCharacter === '\n') {
          break;
        }
      }
      previousToken = 'operand';
      continue;
    }
    if (character === '`') {
      finishWord();
      blank(index);
      frames.push('template');
      braceDepths.push(0);
      index += 1;
      continue;
    }
    if (character === '/' && previousToken !== 'operand') {
      // A regex literal: mask to its closing slash, honouring escapes
      // and character classes, then mask the flags.
      finishWord();
      blank(index);
      index += 1;
      let inClass = false;
      while (index < masked.length) {
        const regexCharacter = scriptText.charAt(index);
        blank(index);
        const wasEscape = regexCharacter === '\\';
        index += 1;
        if (regexCharacter === '\n') {
          break;
        }
        if (wasEscape) {
          if (index < masked.length) {
            blank(index);
            index += 1;
          }
        } else if (regexCharacter === '[') {
          inClass = true;
        } else if (regexCharacter === ']') {
          inClass = false;
        } else if (regexCharacter === '/' && !inClass) {
          break;
        }
      }
      while (index < masked.length && /[A-Za-z]/.test(scriptText.charAt(index))) {
        blank(index);
        index += 1;
      }
      previousToken = 'operand';
      continue;
    }
    if (character === '{') {
      finishWord();
      braceDepths[braceDepths.length - 1] = (braceDepths[braceDepths.length - 1] ?? 0) + 1;
      previousToken = 'operator';
      index += 1;
      continue;
    }
    if (character === '}') {
      finishWord();
      const depth = braceDepths[braceDepths.length - 1] ?? 0;
      if (depth === 0 && frames.length > 1) {
        blank(index);
        frames.pop();
        braceDepths.pop();
        previousToken = 'operator';
      } else {
        braceDepths[braceDepths.length - 1] = Math.max(0, depth - 1);
        previousToken = 'operand';
      }
      index += 1;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(character)) {
      currentWord += character;
      index += 1;
      continue;
    }
    finishWord();
    if (!/\s/.test(character)) {
      previousToken = '(),=:[]!&|?;+-*%~^<>'.includes(character) ? 'operator' : 'operand';
    }
    index += 1;
  }
  return masked.join('');
}

/** One `<script>` tag found in a composition, with its body range. */
interface CompositionScriptTag {
  /** Offset just past the opening tag. */
  contentStart: number;
  /** Offset where the closing tag starts. */
  contentEnd: number;
  /** Tag attributes, for the `src` check and extraction. */
  attributes: string;
}

/**
 * Finds every `<script>` tag body in one composition, in document
 * order. A `>` inside a quoted attribute value would end the opening
 * tag early for this scan; starter and registry compositions never
 * carry one, and the miss only skips that script body.
 *
 * @param compositionText - Composition source text.
 * @returns The script tag bodies with their attribute text.
 */
function compositionScriptTags(compositionText: string): CompositionScriptTag[] {
  const tags: CompositionScriptTag[] = [];
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  // HTML comments are masked first (Codex R2 finding 3): a
  // commented-out script tag is inert and must not be scanned. The
  // mask preserves offsets, so match ranges index the original text.
  const commentMaskedText = maskHtmlComments(compositionText);
  for (const match of commentMaskedText.matchAll(pattern)) {
    const openingTag = match[0].slice(0, match[0].indexOf('>') + 1);
    tags.push({
      contentStart: match.index + openingTag.length,
      contentEnd: match.index + openingTag.length + (match[2] ?? '').length,
      attributes: match[1] ?? '',
    });
  }
  return tags;
}

/**
 * One external script a composition references with
 * `<script src="...">`, at the 1-based line of its tag.
 */
export interface CompositionExternalScript {
  /** The `src` value exactly as written. */
  src: string;
  /** 1-based line of the opening tag. */
  line: number;
}

/**
 * Extracts the external script references of one composition, in
 * document order, so the lint can analyse referenced files and
 * refuse remote ones. References inside HTML comments do not count:
 * a commented-out tag is inert markup (Codex R2 finding 3), so the
 * scan runs on the comment-masked text.
 *
 * @param compositionText - Composition source text.
 * @returns The `src` references with their tag lines.
 */
export function compositionExternalScripts(compositionText: string): CompositionExternalScript[] {
  const references: CompositionExternalScript[] = [];
  for (const tag of compositionScriptTags(compositionText)) {
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag.attributes);
    if (srcMatch === null) {
      continue;
    }
    // The tag line is the line of its `<script` opener, found by
    // walking back from the body start over the opening tag itself.
    const openerStart = compositionText.lastIndexOf('<script', tag.contentStart);
    references.push({
      src: srcMatch[1] ?? srcMatch[2] ?? '',
      line: lineAtOffset(compositionText, openerStart === -1 ? tag.contentStart : openerStart),
    });
  }
  return references;
}

/**
 * Builds the executable-code mask of one whole composition: inline
 * script bodies pass through {@link maskJavaScriptNonCode} and
 * everything else (markup, prose, comments) is blanked, so banned
 * APIs mentioned in inert text never flag. A fragment with no
 * script tags at all is treated as bare script source, which keeps
 * the direct unit-test shape working; real compositions always
 * carry script tags.
 *
 * @param compositionText - Composition source text.
 * @returns The masked text, the same length as the input.
 */
function maskExecutableCompositionText(compositionText: string): string {
  const tags = compositionScriptTags(compositionText);
  if (tags.length === 0) {
    return maskJavaScriptNonCode(compositionText);
  }
  const masked: string[] = Array.from({ length: compositionText.length }, (_unused, index) =>
    compositionText.charAt(index) === '\n' ? '\n' : ' ',
  );
  for (const tag of tags) {
    if (/\bsrc\s*=/i.test(tag.attributes)) {
      continue;
    }
    const body = compositionText.slice(tag.contentStart, tag.contentEnd);
    const maskedBody = maskJavaScriptNonCode(body);
    for (let bodyIndex = 0; bodyIndex < maskedBody.length; bodyIndex += 1) {
      masked[tag.contentStart + bodyIndex] = maskedBody.charAt(bodyIndex);
    }
  }
  return masked.join('');
}

/**
 * Finds every nondeterministic, network, or timer API use in one
 * masked source, in document order. `new Date(...)` contains the
 * bare `Date()` call shape, so a `Date(` match inside a `new Date`
 * match is reported once, as `new Date`, never twice.
 *
 * @param sourceText - Original source, for line numbers.
 * @param maskedText - The same source with non-code blanked.
 * @param file - Referenced script file to attribute, when scanning one.
 * @returns The uses with their 1-based lines, in document order.
 */
function findUsesInMaskedSource(
  sourceText: string,
  maskedText: string,
  file?: string,
): NondeterministicCompositionUse[] {
  // Ranges covered by `new Date`, so the bare `Date(` pattern below
  // does not report the same call a second time.
  const newDateRanges = [...maskedText.matchAll(/\bnew\s+Date\b/g)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
  const usesWithOffsets: (NondeterministicCompositionUse & { offset: number })[] = [];
  for (const { api, pattern } of NONDETERMINISTIC_API_PATTERNS) {
    for (const match of maskedText.matchAll(pattern)) {
      if (
        api === 'Date()' &&
        newDateRanges.some((range) => match.index >= range.start && match.index < range.end)
      ) {
        continue;
      }
      usesWithOffsets.push({
        api,
        line: lineAtOffset(sourceText, match.index),
        offset: match.index,
        ...(file !== undefined ? { file } : {}),
      });
    }
  }
  usesWithOffsets.sort((left, right) => left.offset - right.offset);
  return usesWithOffsets.map(({ api, line, file: useFile }) => ({
    api,
    line,
    ...(useFile !== undefined ? { file: useFile } : {}),
  }));
}

/**
 * Finds every nondeterministic, network, or timer API use in one
 * composition: executable inline script code plus every referenced
 * script the caller supplies, each at its exact line. Inert text
 * (markup prose, HTML comments, and JS comments, strings, template
 * literal text, and regex literals) never flags, because only the
 * masked executable regions are scanned. Inline uses come first in
 * document order, then each referenced script's uses in the order
 * the caller supplied them.
 *
 * @param compositionText - Composition source text.
 * @param referencedScripts - Referenced local scripts to scan too.
 * @returns The uses with their 1-based lines.
 */
export function findNondeterministicCompositionUses(
  compositionText: string,
  referencedScripts: readonly ReferencedCompositionScript[] = [],
): NondeterministicCompositionUse[] {
  const uses = findUsesInMaskedSource(
    compositionText,
    maskExecutableCompositionText(compositionText),
  );
  for (const referenced of referencedScripts) {
    uses.push(
      ...findUsesInMaskedSource(
        referenced.text,
        maskJavaScriptNonCode(referenced.text),
        referenced.file,
      ),
    );
  }
  return uses;
}

/**
 * One read of the removed Cutroom vars path (`window.__CUTROOM__.vars`,
 * task P5.14), with its 1-based line so `blocks lint` can point at the
 * exact place to fix. Member reads, literal bracket reads, bare object
 * reads, and optional-chaining forms all count: each is one read.
 */
export interface CutroomVarsUse {
  /** 1-based line of the read in the composition text. */
  line: number;
}

/**
 * Finds every executable read of the removed Cutroom vars path in one
 * composition (task P5.14, one way only): `__CUTROOM__.vars` member,
 * literal bracket, bare-object, and optional-chaining reads in inline
 * scripts. Inert text never flags, because only the masked executable
 * regions are scanned (the same mask the nondeterminism scan uses), so
 * mentions in comments, strings, and prose stay silent. A read through
 * an alias (`const v = window.__CUTROOM__.vars`) still contains the
 * `__CUTROOM__.vars` expression itself, so it flags at that line; a
 * read through an alias of the whole context (`const c =
 * window.__CUTROOM__; c.vars`) has no such expression and is not
 * detected here.
 *
 * @param compositionText - Composition source text.
 * @returns One entry per read, in document order.
 */
export function findCutroomVarsUses(compositionText: string): CutroomVarsUse[] {
  const maskedText = maskExecutableCompositionText(compositionText);
  const uses: CutroomVarsUse[] = [];
  for (const match of maskedText.matchAll(CUTROOM_VARS_SOURCE_PATTERN)) {
    uses.push({ line: lineAtOffset(compositionText, match.index) });
  }
  return uses;
}

/** Variable types a HyperFrames declaration may carry into a manifest. */
const DECLARED_VARIABLE_TYPES: readonly string[] = ['string', 'number', 'boolean', 'enum', 'color'];

/**
 * Extracts the string form of a declared default for a string-like
 * manifest variable. HyperFrames `font` defaults may be `{name, source}`
 * objects and `image` defaults `{url, alt?, fit?}` objects, so the
 * `name` or `url` string is what a Cutroom `string` variable can carry;
 * a plain string default passes through unchanged.
 *
 * @param value - Declared default value, at the JSON boundary.
 * @param declaredType - HyperFrames type as written, such as `font`.
 * @returns The string default, or undefined when none can be extracted.
 */
function stringDefaultFromDeclaredValue(value: unknown, declaredType: string): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const nameValue = typeof record.name === 'string' ? record.name : undefined;
  const urlValue = typeof record.url === 'string' ? record.url : undefined;
  if (declaredType === 'image') {
    return urlValue ?? nameValue;
  }
  return nameValue ?? urlValue;
}

/**
 * Reads the `data-composition-variables` declarations of a composition
 * into manifest variables: HyperFrames types map straight across, the
 * label becomes the description, enum options become `values`, and an
 * unrecognised type falls back to `string`. Defaults are sanitised to
 * the mapped type (font and image object defaults keep their `name` or
 * `url` string, mismatched defaults are dropped, an enum default
 * outside its options is dropped) so the generated manifest never
 * fails this package's own default-type lint on a copied default.
 *
 * Size reason (quality section 1): this stays one function because its
 * loops are one mapping pass over the parsed declarations: the JSON
 * parse, per-entry type mapping, enum option collection, and default
 * sanitisation all describe the same entry, so splitting them would
 * thread one declaration record through several helpers.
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
      const labelValue = declaration.label;
      if (typeof labelValue === 'string' && labelValue.trim() !== '') {
        mutableVariable.description = labelValue;
      }
      const optionValues: string[] = [];
      if (variableType === 'enum' && Array.isArray(declaration.options)) {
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
      if (Object.hasOwn(declaration, 'default')) {
        const declaredTypeText = typeof typeValue === 'string' ? typeValue : '';
        const rawDefault: unknown = declaration.default;
        if (variableType === 'number') {
          if (typeof rawDefault === 'number') {
            mutableVariable.default = rawDefault;
          }
        } else if (variableType === 'boolean') {
          if (typeof rawDefault === 'boolean') {
            mutableVariable.default = rawDefault;
          }
        } else {
          const stringDefault = stringDefaultFromDeclaredValue(rawDefault, declaredTypeText);
          const enumDefaultAllowed =
            variableType !== 'enum' ||
            optionValues.length === 0 ||
            (stringDefault !== undefined && optionValues.includes(stringDefault));
          if (stringDefault !== undefined && enumDefaultAllowed) {
            mutableVariable.default = stringDefault;
          }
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
 * a fixed-length timeline. HyperFrames binds `data-var-text` without
 * script (task P5.14 removed the Cutroom vars path), so the script
 * records the duration only; the bound fallback text is what renders
 * until a host mount sets sample values.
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
    `    <div id="${compositionId}-title" class="clip" data-start="0" data-duration="2" data-track-index="1" style="unicode-bidi:isolate" data-var-text="title">Hello</div>`,
    '  </div>',
    '  <script>',
    '    // HyperFrames binds data-var-text above without script, so only the duration is set here.',
    '    // Cue variables reach a block only through HyperFrames native bindings (task P5.14).',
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
