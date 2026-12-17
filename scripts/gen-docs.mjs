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
 * The generator stays in one module because task P11.11 names only
 * `scripts/gen-docs.mjs` and `node scripts/gen-docs.mjs` must run without a
 * build step.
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

import ts from 'typescript';

/** Finding codes look like `CR-E1101`: a severity letter and four digits. */
const CODE_PATTERN = /^CR-[EWI]\d{4}$/;

/** Severity each code prefix stands for, matching the registry rule. */
const SEVERITY_BY_PREFIX = { E: 'error', W: 'warning', I: 'info' };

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
 * Formats the value type of one schema property from its JSON Schema node.
 * The result is a short human label such as `string`, `object[]`,
 * `[number, number]`, `"auto" | object[]` or `const 1`.
 *
 * @param {Record<string, unknown>} schema - Property schema node.
 * @returns {string} Human-readable type label.
 */
function formatSchemaType(schema) {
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
    return isRecord(schema.items) ? `${formatSchemaType(schema.items)}[]` : 'array';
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
 * Removes `as` and `satisfies` wrappers so literal extraction sees the
 * array or object literal underneath a typed registry declaration.
 *
 * @param {object} node - Initializer expression from the registry source.
 * @returns {object} The innermost wrapped expression.
 */
function unwrapExpression(node) {
  let current = node;
  while (ts.isAsExpression(current) || ts.isSatisfiesExpression(current)) {
    current = current.expression;
  }
  return current;
}

/**
 * Reads a plain string literal text from a registry node.
 *
 * @param {object} node - Node expected to be a string literal.
 * @param {string} label - Name used in the error when it is not one.
 * @returns {string} The literal text.
 */
function stringLiteralValue(node, label) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  throw new Error(`${label} must be a plain string literal in registry.ts`);
}

/**
 * Reads a property name from a registry object entry.
 *
 * @param {object} property - Property assignment from a registry object.
 * @param {string} label - Name used in the error for other name kinds.
 * @returns {string} The property name text.
 */
function propertyNameText(property, label) {
  if (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) {
    return property.name.text;
  }
  throw new Error(`${label} has a property name that is not plain text`);
}

/**
 * Finds the initializer of one top-level registry declaration.
 *
 * @param {object} sourceFile - Parsed registry source.
 * @param {string} name - Declaration name, for example `FINDINGS`.
 * @returns {object} The declaration initializer expression.
 */
function findInitializer(sourceFile, name) {
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) {
      continue;
    }
    for (const declaration of statement.declarationList.declarations) {
      if (
        ts.isIdentifier(declaration.name) &&
        declaration.name.text === name &&
        declaration.initializer !== undefined
      ) {
        return declaration.initializer;
      }
    }
  }
  throw new Error(`registry.ts does not declare ${name} with an initializer`);
}

/**
 * Extracts the plain string fields of one registry object entry.
 *
 * @param {object} node - Expression expected to be an object literal.
 * @param {string[]} expectedKeys - Field names the entry must have exactly.
 * @param {string} label - Entry name used in errors.
 * @returns {Map<string, string>} Field values by field name.
 */
function extractStringFields(node, expectedKeys, label) {
  const objectNode = unwrapExpression(node);
  if (!ts.isObjectLiteralExpression(objectNode)) {
    throw new Error(`${label} must be a plain object literal in registry.ts`);
  }
  const fields = new Map();
  for (const property of objectNode.properties) {
    if (!ts.isPropertyAssignment(property)) {
      throw new Error(`${label} must use plain key and value pairs in registry.ts`);
    }
    const key = propertyNameText(property, label);
    if (fields.has(key)) {
      throw new Error(`${label} repeats the field ${key} in registry.ts`);
    }
    fields.set(key, stringLiteralValue(property.initializer, `${label}.${key}`));
  }
  const actualKeys = [...fields.keys()].sort();
  const wantedKeys = [...expectedKeys].sort();
  if (
    actualKeys.length !== wantedKeys.length ||
    actualKeys.some((key, index) => key !== wantedKeys[index])
  ) {
    throw new Error(
      `${label} must have exactly the fields ${wantedKeys.join(', ')} in registry.ts`,
    );
  }
  return fields;
}

/**
 * Parses the finding registry source into its finding entries and code
 * ranges. The registry is TypeScript source that Node cannot import on
 * every supported version, so it is read with the TypeScript compiler API
 * already in the root devDependencies.
 *
 * @param {string} registrySourceText - Contents of `registry.ts`.
 * @returns {{
 *   findings: Map<string, {severity: string, title: string, hint: string}>,
 *   ranges: Array<{range: string, category: string}>,
 * }} Parsed entries and ranges.
 */
function parseRegistrySource(registrySourceText) {
  const sourceFile = ts.createSourceFile(
    'registry.ts',
    registrySourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const parseErrors = sourceFile.parseDiagnostics ?? [];
  if (parseErrors.length > 0) {
    throw new Error(
      `cannot parse registry.ts: ${ts.flattenDiagnosticMessageText(parseErrors[0].messageText, ' ')}`,
    );
  }

  const findingsNode = unwrapExpression(findInitializer(sourceFile, 'FINDINGS'));
  if (!ts.isObjectLiteralExpression(findingsNode)) {
    throw new Error('FINDINGS must be a plain object literal in registry.ts');
  }
  const findings = new Map();
  for (const property of findingsNode.properties) {
    if (!ts.isPropertyAssignment(property)) {
      throw new Error('every FINDINGS entry must be a plain key and value pair in registry.ts');
    }
    const code = stringLiteralValue(property.name, 'a FINDINGS code');
    if (!CODE_PATTERN.test(code)) {
      throw new Error(`FINDINGS key ${code} is not a CR finding code`);
    }
    if (findings.has(code)) {
      throw new Error(`FINDINGS registers ${code} twice in registry.ts`);
    }
    const fields = extractStringFields(
      property.initializer,
      ['severity', 'title', 'hint'],
      `finding ${code}`,
    );
    const severity = fields.get('severity');
    const title = fields.get('title');
    const hint = fields.get('hint');
    if (severity !== SEVERITY_BY_PREFIX[code[3]]) {
      throw new Error(
        `finding ${code} has severity ${severity}, which does not match its code prefix`,
      );
    }
    if (title.trim() === '' || hint.trim() === '') {
      throw new Error(`finding ${code} needs a non-empty title and hint in registry.ts`);
    }
    findings.set(code, { severity, title, hint });
  }

  const rangesNode = unwrapExpression(findInitializer(sourceFile, 'FINDING_CODE_RANGES'));
  if (!ts.isArrayLiteralExpression(rangesNode)) {
    throw new Error('FINDING_CODE_RANGES must be a plain array literal in registry.ts');
  }
  const ranges = [];
  const seenDigits = new Set();
  for (const element of rangesNode.elements) {
    const fields = extractStringFields(element, ['range', 'category'], 'a code range');
    const range = fields.get('range');
    const category = fields.get('category');
    if (!/^E[0-9]xxx$/.test(range)) {
      throw new Error(`code range ${range} must look like E0xxx in registry.ts`);
    }
    if (category.trim() === '' || seenDigits.has(range[1])) {
      throw new Error(`code range ${range} is empty or repeats a digit in registry.ts`);
    }
    seenDigits.add(range[1]);
    ranges.push({ range, category });
  }
  return { findings, ranges };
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
    '- [Workspace reference](workspace.md): `cutroom.workspace.yaml` keys from `schemas/workspace.schema.json`.',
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
 * @param {string} repoRoot - Cutroom repository root.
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
    const match = /^- `([^`]+)` \(([^)]*)\): (.*)$/.exec(line);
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
