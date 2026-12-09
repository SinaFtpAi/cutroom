/**
 * Generates the finding-code pages under `docs/findings/` from the
 * registry in `packages/core/src/findings/registry.ts` (task P1.03).
 *
 * Run as `node scripts/gen-findings-docs.mjs`. The registry is TypeScript
 * source that Node cannot import on every supported version, so this
 * script reads it with the TypeScript compiler API already in the root
 * devDependencies and extracts the `FINDINGS` and `FINDING_CODE_RANGES`
 * literals. Anything but plain string-literal entries fails loudly
 * instead of silently dropping a code from the docs: a core test checks
 * that every code used in package sources has a registry entry and a
 * generated page. Re-running the script rewrites every page, removes
 * pages for codes that left the registry, and is byte-identical when
 * the registry did not change.
 */
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

/** Finding codes look like `CR-E1101`: a severity letter and four digits. */
const CODE_PATTERN = /^CR-[EWI]\d{4}$/;

/** Severity each code prefix stands for, matching the registry rule. */
const SEVERITY_BY_PREFIX = { E: 'error', W: 'warning', I: 'info' };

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
 * Reads a string literal value from a registry node.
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
 * Reads a property name (`severity`, a quoted code, and so on).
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
 * @param {object} sourceFile - Parsed `registry.ts`.
 * @param {string} name - Declaration name to find, for example `FINDINGS`.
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
 * Extracts the string fields of one registry entry object.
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
    actualKeys.some((key, i) => key !== wantedKeys[i])
  ) {
    throw new Error(
      `${label} must have exactly the fields ${wantedKeys.join(', ')} in registry.ts`,
    );
  }
  return fields;
}

/**
 * Extracts and validates the `FINDINGS` registry object.
 *
 * @param {object} initializer - Initializer of the `FINDINGS` declaration.
 * @returns {Map<string, {severity: string, title: string, hint: string}>} Entries by code.
 */
function extractFindings(initializer) {
  const registryNode = unwrapExpression(initializer);
  if (!ts.isObjectLiteralExpression(registryNode)) {
    throw new Error('FINDINGS must be a plain object literal in registry.ts');
  }
  const findings = new Map();
  for (const property of registryNode.properties) {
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
  return findings;
}

/**
 * Extracts and validates the `FINDING_CODE_RANGES` array.
 *
 * @param {object} initializer - Initializer of the ranges declaration.
 * @returns {Array<{range: string, category: string}>} Ranges in declared order.
 */
function extractRanges(initializer) {
  const arrayNode = unwrapExpression(initializer);
  if (!ts.isArrayLiteralExpression(arrayNode)) {
    throw new Error('FINDING_CODE_RANGES must be a plain array literal in registry.ts');
  }
  const ranges = [];
  const seenDigits = new Set();
  for (const element of arrayNode.elements) {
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
  return ranges;
}

/**
 * Finds the documented range for one code: the first digit picks the
 * category, and the displayed label keeps the code's own prefix.
 *
 * @param {string} code - Finding code such as `CR-W5101`.
 * @param {Array<{range: string, category: string}>} ranges - Documented ranges.
 * @returns {{label: string, category: string}} Display label and category.
 */
function rangeForCode(code, ranges) {
  const digit = code[4];
  const range = ranges.find((item) => item.range[1] === digit);
  if (range === undefined) {
    throw new Error(`no documented code range covers ${code} in registry.ts`);
  }
  return { label: `${code[3]}${digit}xxx`, category: range.category };
}

/**
 * Renders one finding page.
 *
 * @param {string} code - Finding code the page documents.
 * @param {{severity: string, title: string, hint: string}} entry - Registry entry.
 * @param {Array<{range: string, category: string}>} ranges - Documented ranges.
 * @returns {string} Page content with a trailing newline.
 */
function renderFindingPage(code, entry, ranges) {
  const range = rangeForCode(code, ranges);
  return [
    `# ${code}: ${entry.title}`,
    '',
    `- Severity: ${entry.severity}`,
    `- Code range: \`${range.label}\` (${range.category})`,
    '',
    '## How to fix it',
    '',
    entry.hint,
    '',
  ].join('\n');
}

/**
 * Renders the `docs/findings/README.md` index page.
 *
 * @param {Map<string, {severity: string, title: string, hint: string}>} findings - Registry entries.
 * @param {Array<{range: string, category: string}>} ranges - Documented ranges.
 * @returns {string} Index content with a trailing newline.
 */
function renderIndex(findings, ranges) {
  const lines = [
    '# Finding codes',
    '',
    'Every problem Cutroom reports to a user or an agent has a code from the',
    'finding registry in `packages/core/src/findings/registry.ts`. These pages',
    'are generated by `node scripts/gen-findings-docs.mjs`; edit the registry,',
    'not these pages.',
    '',
    '## Code ranges',
    '',
    'The letter fixes the severity (`E` error, `W` warning, `I` info) and the',
    'first digit fixes the category. The ranges below apply to all three',
    'prefixes:',
    '',
  ];
  for (const range of ranges) {
    lines.push(`- \`${range.range}\`: ${range.category}`);
  }
  lines.push('', '## Codes', '');
  for (const code of [...findings.keys()].sort()) {
    const entry = findings.get(code);
    lines.push(`- [\`${code}\`](${code}.md): ${entry.title} (${entry.severity})`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * CLI entry point: regenerate every finding page from the registry and
 * remove pages whose code left the registry. Prints one summary line on
 * success; on any registry problem it prints the problem and sets a
 * non-zero exit code instead of throwing a stack trace.
 *
 * @returns {void}
 */
function main() {
  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  try {
    const registryPath = join(repoRoot, 'packages', 'core', 'src', 'findings', 'registry.ts');
    const sourceText = readFileSync(registryPath, 'utf8');
    const sourceFile = ts.createSourceFile(registryPath, sourceText, ts.ScriptTarget.Latest, true);
    const parseErrors = sourceFile.parseDiagnostics ?? [];
    if (parseErrors.length > 0) {
      throw new Error(
        `cannot parse registry.ts: ${ts.flattenDiagnosticMessageText(parseErrors[0].messageText, ' ')}`,
      );
    }

    const findings = extractFindings(findInitializer(sourceFile, 'FINDINGS'));
    const ranges = extractRanges(findInitializer(sourceFile, 'FINDING_CODE_RANGES'));

    const docsDirectory = join(repoRoot, 'docs', 'findings');
    mkdirSync(docsDirectory, { recursive: true });
    for (const name of readdirSync(docsDirectory)) {
      if (/^CR-[EWI]\d{4}\.md$/.test(name) && !findings.has(name.slice(0, -3))) {
        unlinkSync(join(docsDirectory, name));
      }
    }
    for (const code of [...findings.keys()].sort()) {
      writeFileSync(
        join(docsDirectory, `${code}.md`),
        renderFindingPage(code, findings.get(code), ranges),
      );
    }
    writeFileSync(join(docsDirectory, 'README.md'), renderIndex(findings, ranges));
    console.log(`generated ${findings.size} finding pages and README.md in docs/findings/`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`finding docs generation failed: ${message}`);
    console.error(
      'Fix: keep FINDINGS and FINDING_CODE_RANGES in packages/core/src/findings/registry.ts ' +
        'as plain string-literal object and array entries.',
    );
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
