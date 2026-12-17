import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Contract tests for D-50 / task P15.03: every key in an example config
 * under `deploy/`, every field in the preset JSON Schema, and the
 * application `CUTROOM_*` variables advertised in `deploy/` must be read
 * by production code. The negative tests prove that a new unread key or
 * variable fails loudly.
 *
 * The checker module is loaded through the package's own dependency
 * layout because the repository root does not depend on `yaml` directly.
 */

/** Repository root, derived from this test file location (`scripts/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Narrowed `yaml` parser loaded from the schema package dependency. */
interface YamlParser {
  parse: (text: string) => unknown;
}

/** Deployment and install-script variables read outside the app process. */
const DEPLOY_OPERATOR_ENV_VARS: ReadonlySet<string> = new Set([
  // Bundled PostgreSQL role secrets set in compose and consumed by the
  // runbook's psql role-creation SQL, never by application code.
  'CUTROOM_APP_DB_PASSWORD',
  'CUTROOM_MIGRATOR_DB_PASSWORD',
  // Compose image selector and image-layout/unit paths used by deploy scripts.
  'CUTROOM_IMAGE',
  'CUTROOM_RELEASE',
  'CUTROOM_SYSTEMD_DIR',
  // Slice quota and timer helpers rendered and read by systemd units/scripts.
  'CUTROOM_SLICE_DAY_CPU_QUOTA',
  'CUTROOM_SLICE_DAY_MEMORY_MAX',
  'CUTROOM_SLICE_NIGHT_CPU_QUOTA',
  'CUTROOM_SLICE_NIGHT_MEMORY_MAX',
  'CUTROOM_SLICE_DRY_RUN',
  'CUTROOM_SLICE_ENV',
]);

/**
 * Loads the `yaml` parser from the schema package's dependency.
 *
 * @returns The parser object.
 */
function loadYamlParser(): YamlParser {
  const schemaRequire = createRequire(join(repoRoot, 'packages', 'schema', 'package.json'));
  const loaded: unknown = schemaRequire('yaml');
  if (typeof loaded !== 'object' || loaded === null) {
    throw new Error('yaml package must export a parser object');
  }
  const parse = (loaded as Record<string, unknown>).parse;
  if (typeof parse !== 'function') {
    throw new Error('yaml package must export a parse function');
  }
  return { parse: parse as YamlParser['parse'] };
}

/**
 * Recursively collects files under a directory in sorted order.
 *
 * @param directory - Directory to walk.
 * @param predicate - Filter applied to absolute file paths.
 * @returns Sorted absolute file paths.
 */
function collectFiles(directory: string, predicate: (filePath: string) => boolean): string[] {
  const skipped = new Set(['node_modules', 'dist', 'coverage', '.git', '.venv']);
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (skipped.has(entry.name)) {
        continue;
      }
      files.push(...collectFiles(entryPath, predicate));
    } else if (entry.isFile() && predicate(entryPath)) {
      files.push(entryPath);
    }
  }
  return files.sort();
}

/**
 * Collects TypeScript source files under every package's `src` directory.
 *
 * @param root - Repository root.
 * @returns Sorted absolute paths.
 */
function collectPackageSourceFiles(root: string): string[] {
  return collectFiles(join(root, 'packages'), (filePath) => {
    const relativePath = relative(root, filePath).split('\\').join('/');
    return (
      relativePath.split('/').includes('src') &&
      (filePath.endsWith('.ts') || filePath.endsWith('.tsx'))
    );
  });
}

/**
 * Collects identifier and string tokens from TypeScript source files,
 * skipping comments through the TypeScript syntax tree.
 *
 * @param filePaths - Source files to scan.
 * @returns All identifier/string tokens present in the files.
 */
function collectSourceTokens(filePaths: readonly string[]): Set<string> {
  const tokens = new Set<string>();
  for (const filePath of filePaths) {
    if (filePath.includes('direction-fixture-')) {
      continue;
    }
    let text: string;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        continue;
      }
      throw error;
    }
    const sourceFile = ts.createSourceFile(
      filePath,
      text,
      ts.ScriptTarget.Latest,
      true,
      filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) {
        tokens.add(node.text);
      } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        tokens.add(node.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return tokens;
}

/**
 * Collects Python production source text (excluding tests).
 *
 * @param root - Repository root.
 * @returns Concatenated Python source text.
 */
function collectPythonSourceText(root: string): string {
  const files = collectFiles(
    join(root, 'py'),
    (filePath) =>
      filePath.endsWith('.py') &&
      !relative(root, filePath)
        .split('\\')
        .join('/')
        .split('/')
        .some((segment) => segment === 'tests' || segment === 'test'),
  );
  return files.map((filePath) => readFileSync(filePath, 'utf8')).join('\n');
}

/**
 * Collects every key path declared in a parsed YAML value. Arrays keep
 * the parent path so keys inside list entries still carry their parent.
 *
 * @param value - Parsed YAML value.
 * @param prefix - Key path prefix for recursion.
 * @param paths - Collected key paths.
 * @returns All declared key paths.
 */
function collectConfigPaths(value: unknown, prefix = '', paths = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectConfigPaths(item, prefix, paths);
    }
    return paths;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const path = prefix === '' ? key : `${prefix}.${key}`;
      paths.add(path);
      collectConfigPaths(child, path, paths);
    }
  }
  return paths;
}

/**
 * Collects every property key recursively from a JSON Schema value.
 *
 * @param value - Parsed JSON Schema value.
 * @param keys - Collected property keys.
 * @returns All declared property keys.
 */
function collectSchemaPropertyKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSchemaPropertyKeys(item, keys);
    }
    return keys;
  }
  if (typeof value !== 'object' || value === null) {
    return keys;
  }
  const record = value as Record<string, unknown>;
  const properties = record.properties;
  if (typeof properties === 'object' && properties !== null && !Array.isArray(properties)) {
    for (const [key, child] of Object.entries(properties as Record<string, unknown>)) {
      keys.add(key);
      collectSchemaPropertyKeys(child, keys);
    }
  }
  for (const [key, child] of Object.entries(record)) {
    if (key !== 'properties') {
      collectSchemaPropertyKeys(child, keys);
    }
  }
  return keys;
}

/**
 * Finds config key paths in one example YAML document whose leaf key is
 * absent from the production source tokens.
 *
 * @param yamlText - Example YAML text.
 * @param parser - YAML parser.
 * @param sourceTokens - Tokens present in production source.
 * @returns Sorted key paths not consumed by production code.
 */
function findUnconsumedConfigKeys(
  yamlText: string,
  parser: YamlParser,
  sourceTokens: ReadonlySet<string>,
): string[] {
  const document = parser.parse(yamlText);
  const missing: string[] = [];
  for (const keyPath of [...collectConfigPaths(document)].sort()) {
    const leafKey = keyPath.split('.').at(-1) ?? keyPath;
    if (!sourceTokens.has(leafKey)) {
      missing.push(keyPath);
    }
  }
  return missing;
}

/**
 * Finds property keys in a parsed JSON Schema that no production source
 * token reads.
 *
 * @param schemaValue - Parsed JSON Schema value.
 * @param sourceTokens - Tokens present in production source.
 * @returns Sorted unconsumed schema keys.
 */
function findUnconsumedSchemaKeys(
  schemaValue: unknown,
  sourceTokens: ReadonlySet<string>,
): string[] {
  return [...collectSchemaPropertyKeys(schemaValue)].filter((key) => !sourceTokens.has(key)).sort();
}

/**
 * Collects `CUTROOM_*` environment variable names from deploy text using
 * a word boundary so shell variables like `ETC_CUTROOM_DIR` and JS
 * properties like `__CUTROOM_RUNTIME__` do not match.
 *
 * @param deployText - Text from files under `deploy/`.
 * @returns Sorted unique variable names.
 */
function collectDeployEnvVars(deployText: string): string[] {
  const names = new Set<string>();
  for (const match of deployText.matchAll(/(?<![A-Za-z0-9_])CUTROOM_[A-Z0-9_]+/gu)) {
    names.add(match[0]);
  }
  return [...names].sort();
}

/**
 * Finds advertised deploy environment variables that are not read by
 * production TypeScript/Python code or the deployment operator scripts
 * explicitly listed in the allowlist.
 *
 * @param deployText - Text from files under `deploy/`.
 * @param sourceTokens - Tokens present in production TypeScript sources.
 * @param pythonSourceText - Concatenated production Python source text.
 * @param operatorVars - Deployment-only variables consumed by scripts and runbooks.
 * @returns Sorted unread variable names.
 */
function findUnreadDeployEnvVars(
  deployText: string,
  sourceTokens: ReadonlySet<string>,
  pythonSourceText: string,
  operatorVars: ReadonlySet<string>,
): string[] {
  const missing: string[] = [];
  for (const name of collectDeployEnvVars(deployText)) {
    if (operatorVars.has(name)) {
      continue;
    }
    const inTypeScript = [...sourceTokens].some((token) => token === name);
    if (!inTypeScript && !new RegExp(`\\b${name}\\b`, 'u').test(pythonSourceText)) {
      missing.push(name);
    }
  }
  return missing;
}

describe('configuration key coverage (P15.03 / D-50)', () => {
  it('reads every example config key under deploy/ in production source', () => {
    const parser = loadYamlParser();
    const sourceTokens = collectSourceTokens(collectPackageSourceFiles(repoRoot));
    const examples = collectFiles(join(repoRoot, 'deploy'), (filePath) =>
      /\.example\.(?:ya?ml)$/u.test(filePath),
    );
    expect(examples.length).toBeGreaterThan(0);
    for (const examplePath of examples) {
      const missing = findUnconsumedConfigKeys(
        readFileSync(examplePath, 'utf8'),
        parser,
        sourceTokens,
      );
      expect(missing, relative(repoRoot, examplePath)).toEqual([]);
    }
  });

  it('reads every preset schema field in production source', () => {
    const sourceTokens = collectSourceTokens(collectPackageSourceFiles(repoRoot));
    const schema = JSON.parse(
      readFileSync(join(repoRoot, 'schemas', 'preset.schema.json'), 'utf8'),
    ) as unknown;
    expect(findUnconsumedSchemaKeys(schema, sourceTokens)).toEqual([]);
  });

  it('reads every CUTROOM_* variable advertised under deploy/', () => {
    const sourceTokens = collectSourceTokens(collectPackageSourceFiles(repoRoot));
    const deployFiles = collectFiles(join(repoRoot, 'deploy'), () => true);
    const deployText = deployFiles.map((filePath) => readFileSync(filePath, 'utf8')).join('\n');
    const pythonSourceText = collectPythonSourceText(repoRoot);
    expect(
      findUnreadDeployEnvVars(deployText, sourceTokens, pythonSourceText, DEPLOY_OPERATOR_ENV_VARS),
    ).toEqual([]);
  });

  it('flags a fake unread example key and a fake unread deploy variable', () => {
    const parser = loadYamlParser();
    const sourceTokens = collectSourceTokens(collectPackageSourceFiles(repoRoot));
    const fakeConfig = ['version: 1', 'unread_fake_config_key: true', ''].join('\n');
    expect(findUnconsumedConfigKeys(fakeConfig, parser, sourceTokens)).toEqual([
      'unread_fake_config_key',
    ]);

    const fakeSchema: unknown = { properties: { unread_fake_schema_field: { type: 'string' } } };
    expect(findUnconsumedSchemaKeys(fakeSchema, sourceTokens)).toEqual([
      'unread_fake_schema_field',
    ]);

    const fakeEnv = 'CUTROOM_FAKE_UNREAD_VARIABLE=1\n';
    expect(
      findUnreadDeployEnvVars(
        fakeEnv,
        sourceTokens,
        collectPythonSourceText(repoRoot),
        DEPLOY_OPERATOR_ENV_VARS,
      ),
    ).toEqual(['CUTROOM_FAKE_UNREAD_VARIABLE']);
  });
});
