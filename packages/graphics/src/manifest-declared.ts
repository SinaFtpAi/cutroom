import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import type { BlockManifest, BlockVariable } from '@cutwright/schema';

import { USAGE_FINDING_CODE } from './manifest-load.js';
import {
  CUTWRIGHT_VARS_SOURCE_PATTERN,
  lineAtOffset,
  maskExecutableCompositionText,
} from './manifest-text.js';

/** `data-composition-variables='[...]'` declarations on the root element. */
const DECLARED_VARIABLES_PATTERN = /\bdata-composition-variables\s*=\s*(["'])([\s\S]*?)\1/g;

/**
 * One read of the removed Cutwright vars path (`window.__CUTWRIGHT__.vars`,
 * task P5.14), with its 1-based line so `blocks lint` can point at the
 * exact place to fix. Member reads, literal bracket reads, bare object
 * reads, and optional-chaining forms all count: each is one read.
 */
export interface CutwrightVarsUse {
  /** 1-based line of the read in the composition text. */
  line: number;
}

/**
 * Finds every executable read of the removed Cutwright vars path in one
 * composition (task P5.14, one way only): `__CUTWRIGHT__.vars` member,
 * literal bracket, bare-object, and optional-chaining reads in inline
 * scripts. Inert text never flags, because only the masked executable
 * regions are scanned (the same mask the nondeterminism scan uses), so
 * mentions in comments, strings, and prose stay silent. A read through
 * an alias (`const v = window.__CUTWRIGHT__.vars`) still contains the
 * `__CUTWRIGHT__.vars` expression itself, so it flags at that line; a
 * read through an alias of the whole context (`const c =
 * window.__CUTWRIGHT__; c.vars`) has no such expression and is not
 * detected here.
 *
 * @param compositionText - Composition source text.
 * @returns One entry per read, in document order.
 */
export function findCutwrightVarsUses(compositionText: string): CutwrightVarsUse[] {
  const maskedText = maskExecutableCompositionText(compositionText);
  const uses: CutwrightVarsUse[] = [];
  for (const match of maskedText.matchAll(CUTWRIGHT_VARS_SOURCE_PATTERN)) {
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
 * `name` or `url` string is what a Cutwright `string` variable can carry;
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
 * script (task P5.14 removed the Cutwright vars path), so the script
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
