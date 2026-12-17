/**
 * Generates the reference pages under `docs/reference/` from the committed
 * JSON Schemas in `schemas/` and the finding registry in
 * `packages/core/src/findings/registry.ts` (task P11.11, feature F-71).
 *
 * Spec, workspace, cue, block and preset keys come from the schema
 * descriptions, including preset defaults annotated in the schema. The
 * finding reference comes from the registry's code entries and code ranges
 * and links each code to its generated page under `docs/findings/`.
 *
 * The schema rendering stays in this module so `node scripts/gen-docs.mjs`
 * runs without a build step; finding registry parsing and finding-page
 * rendering are shared with `scripts/gen-findings-docs.mjs` through
 * `scripts/findings-registry.mjs`.
 *
 * Run as `node scripts/gen-docs.mjs` to rewrite the pages, or
 * `node scripts/gen-docs.mjs --check` to fail when a committed page is
 * missing, stale or unexpected. Re-running the script without a schema or
 * registry change rewrites the same bytes. The docs test in
 * `scripts/test/docs.test.ts` also checks that every schema key and every
 * finding code appears in the generated pages, so a key or code cannot be
 * documented only in the generator's head.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseRegistrySource } from './findings-registry.mjs';

/**
 * User-file schemas rendered as generated reference pages: the schema kind
 * and file under `schemas/`, the page name under `docs/reference/`, and the
 * page title.
 */
const SCHEMA_PAGES = [
  {
    kind: 'edit',
    file: 'edit.schema.json',
    page: 'spec.md',
    title: 'Edit spec reference',
  },
  {
    kind: 'preset',
    file: 'preset.schema.json',
    page: 'preset.md',
    title: 'Preset reference',
  },
  {
    kind: 'workspace',
    file: 'workspace.schema.json',
    page: 'workspace.md',
    title: 'Workspace reference',
  },
  {
    kind: 'cues',
    file: 'cues.schema.json',
    page: 'cues.md',
    title: 'Cues reference',
  },
  {
    kind: 'block',
    file: 'block.schema.json',
    page: 'block.md',
    title: 'Block manifest reference',
  },
];

/**
 * Tests whether a value is a plain JSON object record.
 *
 * @param {unknown} value - Value to test.
 * @returns {boolean} True for a non-null, non-array object.
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Collapses whitespace in one schema description or registry string so it
 * renders safely on one Markdown list line and compares deterministically.
 *
 * @param {string} text - Text to normalise.
 * @returns {string} Single-line trimmed text.
 */
function normalizeText(text) {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Tests whether a type label is one atomic type name, optionally already
 * suffixed with array brackets. Union, enum, tuple and `const` labels are
 * not atomic and need parentheses before an array suffix.
 *
 * @param {string} label - Type label produced by {@link formatSchemaType}.
 * @returns {boolean} True when appending `[]` needs no parentheses.
 */
function isAtomicArrayItemType(label) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*(?:\[\])*$/.test(label);
}

/**
 * Formats the value type of one schema property from its JSON Schema node.
 * The result is a short human label such as `string`, `object[]`,
 * `[number, number]`, `(string | object)[]` or `const 1`.
 *
 * @param {Record<string, unknown>} schema - Property schema node.
 * @returns {string} Human-readable type label.
 */
export function formatSchemaType(schema) {
  if (schema.const !== undefined) {
    return `const ${JSON.stringify(schema.const)}`;
  }
  if (Array.isArray(schema.prefixItems)) {
    const parts = schema.prefixItems.map((item) =>
      isRecord(item) ? formatSchemaType(item) : 'unknown',
    );
    return `[${parts.join(', ')}]`;
  }
  if (Array.isArray(schema.enum)) {
    return schema.enum
      .map((value) => (typeof value === 'string' ? value : JSON.stringify(value)))
      .join(' | ');
  }
  for (const unionKey of ['anyOf', 'oneOf']) {
    if (Array.isArray(schema[unionKey])) {
      return schema[unionKey]
        .map((item) => (isRecord(item) ? formatSchemaType(item) : 'unknown'))
        .join(' | ');
    }
  }
  if (schema.type === 'array') {
    if (!isRecord(schema.items)) {
      return 'array';
    }
    const itemType = formatSchemaType(schema.items);
    return isAtomicArrayItemType(itemType) ? `${itemType}[]` : `(${itemType})[]`;
  }
  if (typeof schema.type === 'string') {
    return schema.type;
  }
  if (isRecord(schema.properties)) {
    return 'object';
  }
  return 'unknown';
}

/**
 * Collects one documented key entry per object property of a JSON Schema:
 * its dotted path (`segments[].shots[].at`), type, requiredness, description
 * and any annotated default. Every property must carry a description; a
 * missing description throws instead of emitting an undocumented row.
 *
 * @param {unknown} rootSchema - Parsed JSON Schema document.
 * @returns {Array<{
 *   path: string,
 *   type: string,
 *   required: boolean,
 *   description: string,
 *   defaultValue: string,
 * }>} Key entries in schema order.
 */
function collectSchemaEntries(rootSchema) {
  if (!isRecord(rootSchema)) {
    throw new Error('schema document must be a JSON object');
  }
  /** @type {Array<{path: string, type: string, required: boolean, description: string, defaultValue: string}>} */
  const entries = [];
  const seenPaths = new Set();

  /**
   * Records the required or optional properties of one object schema.
   *
   * @param {Record<string, unknown>} node - Schema node that may hold properties.
   * @param {string} prefix - Key path prefix for the node's properties.
   */
  const visitProperties = (node, prefix) => {
    if (!isRecord(node.properties)) {
      return;
    }
    const requiredKeys = new Set(
      Array.isArray(node.required) ? node.required.filter((key) => typeof key === 'string') : [],
    );
    for (const [key, propertySchema] of Object.entries(node.properties)) {
      if (!isRecord(propertySchema)) {
        continue;
      }
      const keyPath = prefix === '' ? key : `${prefix}.${key}`;
      if (seenPaths.has(keyPath)) {
        throw new Error(`schema key ${keyPath} appears more than once`);
      }
      seenPaths.add(keyPath);
      const rawDescription =
        typeof propertySchema.description === 'string' ? propertySchema.description : '';
      const description = normalizeText(rawDescription);
      if (description === '') {
        throw new Error(`schema key ${keyPath} has no description`);
      }
      entries.push({
        path: keyPath,
        type: formatSchemaType(propertySchema),
        required: requiredKeys.has(key),
        description,
        defaultValue:
          propertySchema.default === undefined ? '' : JSON.stringify(propertySchema.default),
      });
      visitChildren(propertySchema, keyPath);
    }
  };

  /**
   * Walks array items and union branches below one property schema, using a
   * `[]` suffix for arrays and the same path for union branches.
   *
   * @param {Record<string, unknown>} node - Property schema to descend into.
   * @param {string} prefix - Path of the node.
   */
  const visitChildren = (node, prefix) => {
    visitProperties(node, prefix);
    if (isRecord(node.items)) {
      visitChildren(node.items, `${prefix}[]`);
    }
    if (isRecord(node.additionalProperties)) {
      visitChildren(node.additionalProperties, `${prefix}[]`);
    }
    for (const unionKey of ['anyOf', 'oneOf', 'allOf']) {
      if (Array.isArray(node[unionKey])) {
        for (const branch of node[unionKey]) {
          if (isRecord(branch)) {
            visitChildren(branch, prefix);
          }
        }
      }
    }
    if (Array.isArray(node.prefixItems)) {
      for (const item of node.prefixItems) {
        if (isRecord(item)) {
          visitChildren(item, `${prefix}[]`);
        }
      }
    }
  };

  visitChildren(rootSchema, '');
  return entries;
}

/**
 * Renders one generated user-file schema page as Markdown.
 *
 * @param {{kind: string, file: string, page: string, title: string}} pageDef - Page definition.
 * @param {unknown} schema - Parsed JSON Schema document.
 * @returns {string} Markdown page content ending with a newline.
 */
function renderSchemaPage(pageDef, schema) {
  const rootDescription =
    isRecord(schema) && typeof schema.description === 'string'
      ? normalizeText(schema.description)
      : '';
  const lines = [
    `# ${pageDef.title}`,
    '',
    `Generated by \`node scripts/gen-docs.mjs\` from \`schemas/${pageDef.file}\`. Edit the schema, not this page.`,
    '',
  ];
  if (rootDescription !== '') {
    lines.push(rootDescription, '');
  }
  lines.push('## Keys', '');
  for (const entry of collectSchemaEntries(schema)) {
    const requiredLabel = entry.required ? 'required' : 'optional';
    const defaultSuffix = entry.defaultValue === '' ? '' : ` Default: \`${entry.defaultValue}\`.`;
    lines.push(
      `- \`${entry.path}\` (${entry.type}, ${requiredLabel}): ${entry.description}${defaultSuffix}`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Renders the finding reference page from parsed registry entries, grouping
 * codes by code range and linking each code to its generated docs page.
 *
 * @param {Map<string, {severity: string, title: string, hint: string}>} findings - Registry entries.
 * @param {Array<{range: string, category: string}>} ranges - Documented ranges.
 * @returns {string} Markdown page content ending with a newline.
 */
function renderFindingsPage(findings, ranges) {
  const lines = [
    '# Finding reference',
    '',
    'Generated by `node scripts/gen-docs.mjs` from the finding registry in `packages/core/src/findings/registry.ts`. Edit the registry, not this page.',
    '',
    'Every code starts with `CR-`. The letter fixes severity (`E` error, `W` warning, `I` info) and the first digit fixes category. Each code also has a page under [docs/findings](../findings/README.md).',
    '',
    '## Code ranges',
    '',
  ];
  for (const range of ranges) {
    lines.push(`- \`${range.range}\`: ${range.category}`);
  }
  lines.push('', '## Codes', '');
  const sortedCodes = [...findings.keys()].sort();
  const rangeDigits = new Set(ranges.map((range) => range.range[1]));
  for (const code of sortedCodes) {
    if (!rangeDigits.has(code[4])) {
      throw new Error(`no documented code range covers ${code} in registry.ts`);
    }
  }
  for (const range of ranges) {
    // Group by the code's category digit: the letter is its severity, so
    // W and I codes share the E range they fall in.
    const rangeCodes = sortedCodes.filter((code) => code[4] === range.range[1]);
    if (rangeCodes.length === 0) {
      continue;
    }
    lines.push(`### \`${range.range}\`: ${range.category}`, '');
    for (const code of rangeCodes) {
      const entry = findings.get(code);
      const title = normalizeText(entry.title);
      const hint = normalizeText(entry.hint);
      lines.push(
        `- \`${code}\` (${entry.severity}, [page](../findings/${code}.md)): **${title}**. ${hint}`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * Renders the `docs/reference/README.md` index page linking every generated
 * reference and the per-code finding pages.
 *
 * @returns {string} Index content ending with a newline.
 */
function renderReferenceIndex() {
  return [
    '# Reference',
    '',
    'These pages are generated by `node scripts/gen-docs.mjs` from the JSON Schemas in `schemas/` and the finding registry in `packages/core/src/findings/registry.ts`. Do not edit them by hand; change the schema or registry and run the generator.',
    '',
    '## User files',
    '',
    '- [Edit spec reference](spec.md): `edit.yaml` keys from `schemas/edit.schema.json`.',
    '- [Preset reference](preset.md): preset keys and annotated defaults from `schemas/preset.schema.json`.',
    '- [Workspace reference](workspace.md): `cutwright.workspace.yaml` keys from `schemas/workspace.schema.json`.',
    '- [Cues reference](cues.md): standalone cue list keys from `schemas/cues.schema.json`.',
    '- [Block manifest reference](block.md): `block.yaml` keys from `schemas/block.schema.json`.',
    '',
    '## Findings',
    '',
    '- [Finding reference](findings.md): every finding code, severity, title and fix hint from the registry.',
    '- [Finding pages](../findings/README.md): one generated page per finding code.',
    '',
  ].join('\n');
}

/**
 * Builds every generated reference page for one repository root.
 *
 * @param {string} repoRoot - Cutwright repository root.
 * @returns {Record<string, string>} Page text keyed by repo-relative path.
 */
export function renderReferenceDocs(repoRoot) {
  /** @type {Record<string, string>} */
  const pages = {};
  pages['docs/reference/README.md'] = renderReferenceIndex();
  for (const pageDef of SCHEMA_PAGES) {
    const schemaPath = join(repoRoot, 'schemas', pageDef.file);
    const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
    pages[`docs/reference/${pageDef.page}`] = renderSchemaPage(pageDef, schema);
  }
  const registryPath = join(repoRoot, 'packages', 'core', 'src', 'findings', 'registry.ts');
  const { findings, ranges } = parseRegistrySource(readFileSync(registryPath, 'utf8'));
  pages['docs/reference/findings.md'] = renderFindingsPage(findings, ranges);
  return pages;
}

/**
 * Lists every schema key path whose generated row is absent or stale in one
 * Markdown page. The pure coverage check fails whenever a schema gains a
 * key without a matching generated reference row.
 *
 * @param {unknown} schema - Parsed JSON Schema document.
 * @param {string} markdownText - Generated or candidate reference page text.
 * @returns {string[]} Sorted undocumented key paths.
 */
export function findUndocumentedSchemaKeys(schema, markdownText) {
  const rows = new Map();
  for (const line of markdownText.split(/\r?\n/)) {
    // Type labels can hold their own parentheses, such as `(string | object)[]`,
    // so match up to the requiredness marker instead of the first `)`.
    const match = /^- `([^`]+)` \((.*?), (?:required|optional)\): (.*)$/.exec(line);
    if (match !== null) {
      rows.set(match[1], match[3]);
    }
  }
  const missing = [];
  for (const entry of collectSchemaEntries(schema)) {
    const defaultSuffix = entry.defaultValue === '' ? '' : ` Default: \`${entry.defaultValue}\`.`;
    const expected = `${entry.description}${defaultSuffix}`;
    if (rows.get(entry.path) !== expected) {
      missing.push(entry.path);
    }
  }
  return missing.sort();
}

/**
 * Lists every registered finding code whose generated row is absent or stale
 * in one Markdown page. The pure coverage check fails whenever the registry
 * gains a code without a matching finding reference row.
 *
 * @param {string} registrySourceText - Contents of `registry.ts`.
 * @param {string} markdownText - Generated or candidate finding reference page text.
 * @returns {string[]} Sorted undocumented finding codes.
 */
export function findUndocumentedFindingCodes(registrySourceText, markdownText) {
  const { findings } = parseRegistrySource(registrySourceText);
  const rows = new Map();
  for (const line of markdownText.split(/\r?\n/)) {
    const match =
      /^- `(CR-[EWI]\d{4})` \((error|warning|info), \[page\]\(\.\.\/findings\/CR-[EWI]\d{4}\.md\)\): (.*)$/.exec(
        line,
      );
    if (match !== null) {
      rows.set(match[1], match[3]);
    }
  }
  const missing = [];
  for (const [code, entry] of findings) {
    const expected = `**${normalizeText(entry.title)}**. ${normalizeText(entry.hint)}`;
    if (rows.get(code) !== expected) {
      missing.push(code);
    }
  }
  return missing.sort();
}

/**
 * Collects every Markdown file below one directory, recursively, as sorted
 * absolute paths. A missing directory yields an empty list.
 *
 * @param {string} directory - Directory to walk.
 * @returns {string[]} Sorted Markdown file paths.
 */
function collectMarkdownFiles(directory) {
  if (!existsSync(directory)) {
    return [];
  }
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectMarkdownFiles(entryPath));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(entryPath);
    }
  }
  return files.sort();
}

/**
 * CLI entry point: rewrites every generated reference page and removes stale
 * pages under `docs/reference/`, or with `--check` verifies that the
 * committed pages match the generator output. Problems print a message and
 * set a non-zero exit code instead of throwing a stack trace.
 *
 * @returns {void}
 */
function main() {
  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const checkOnly = process.argv.includes('--check');
  try {
    const expected = renderReferenceDocs(repoRoot);
    const referenceDirectory = join(repoRoot, 'docs', 'reference');
    if (checkOnly) {
      const problems = [];
      for (const [relativePath, content] of Object.entries(expected)) {
        const absolutePath = join(repoRoot, relativePath);
        if (!existsSync(absolutePath)) {
          problems.push(`missing: ${relativePath}`);
        } else if (readFileSync(absolutePath, 'utf8') !== content) {
          problems.push(`stale: ${relativePath}`);
        }
      }
      for (const filePath of collectMarkdownFiles(referenceDirectory)) {
        const relativePath = relative(repoRoot, filePath).split('\\').join('/');
        if (expected[relativePath] === undefined) {
          problems.push(`unexpected: ${relativePath}`);
        }
      }
      if (problems.length > 0) {
        console.error('reference docs are out of date:');
        for (const problem of problems) {
          console.error(`- ${problem}`);
        }
        console.error('Run `node scripts/gen-docs.mjs` to regenerate them.');
        process.exitCode = 1;
        return;
      }
      console.log(`reference docs are up to date (${Object.keys(expected).length} files)`);
      return;
    }

    mkdirSync(referenceDirectory, { recursive: true });
    for (const filePath of collectMarkdownFiles(referenceDirectory)) {
      const relativePath = relative(repoRoot, filePath).split('\\').join('/');
      if (expected[relativePath] === undefined) {
        unlinkSync(filePath);
      }
    }
    for (const [relativePath, content] of Object.entries(expected)) {
      writeFileSync(join(repoRoot, relativePath), content);
    }
    console.log(`generated ${Object.keys(expected).length} reference pages in docs/reference/`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`reference docs generation failed: ${message}`);
    process.exitCode = 1;
  }
}

const invokedScriptPath = process.argv[1];
if (
  invokedScriptPath !== undefined &&
  resolve(invokedScriptPath) === fileURLToPath(import.meta.url)
) {
  main();
}
