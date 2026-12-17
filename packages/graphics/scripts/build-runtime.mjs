// Builds the single import-free Cutwright runtime bundle.
//
// D-49 split the runtime source into cohesive sibling modules, but a
// layer page copies one `runtime.js` file beside its blocks, so the
// build flattens the local module graph into `runtime/dist/index.js`
// without adding a bundler dependency. The script parses the entry
// barrel for its runtime re-exports, transpiles each reachable module
// with the repository's TypeScript compiler, strips local imports and
// export keywords, and writes one module exporting the public names.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const entryFile = resolve(scriptDirectory, '../runtime/src/index.ts');
const outDirectory = resolve(scriptDirectory, '../runtime/dist');
const outFile = resolve(outDirectory, 'index.js');

/**
 * Lists the local source files a module imports or re-exports.
 *
 * @param {string} fileName - Absolute source file path.
 * @param {string} sourceText - The module source text.
 * @returns {string[]} Absolute paths of local dependency modules.
 */
function localDependenciesOf(fileName, sourceText) {
  const sourceFile = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.ES2023,
    true,
    ts.ScriptKind.TS,
  );
  const dependencies = [];
  for (const statement of sourceFile.statements) {
    if (
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const specifier = statement.moduleSpecifier.text;
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
        continue;
      }
      const relativeFile = specifier.endsWith('.js') ? `${specifier.slice(0, -3)}.ts` : specifier;
      dependencies.push(resolve(dirname(fileName), relativeFile));
    }
  }
  return dependencies;
}

/**
 * Orders the entry module's local dependency graph so dependencies
 * come before the modules that use them.
 *
 * @param {string} entryPath - Absolute entry module path.
 * @returns {string[]} Absolute module paths in bundle order.
 */
function dependencyOrderOf(entryPath) {
  const order = [];
  const visiting = new Set();
  const visited = new Set();
  /** @param {string} filePath - Module being visited. */
  const visit = (filePath) => {
    if (visited.has(filePath)) {
      return;
    }
    if (visiting.has(filePath)) {
      throw new Error(`Circular local import while bundling the runtime: ${filePath}`);
    }
    visiting.add(filePath);
    for (const dependency of localDependenciesOf(filePath, readFileSync(filePath, 'utf8'))) {
      visit(dependency);
    }
    visiting.delete(filePath);
    visited.add(filePath);
    order.push(filePath);
  };
  visit(entryPath);
  return order;
}

/**
 * Collects the runtime export names of the entry barrel. Type-only
 * exports vanish at transpile time and are skipped here too.
 *
 * @param {string} fileName - Absolute entry module path.
 * @returns {string[]} Names to export from the flattened bundle.
 */
function runtimeExportNamesOf(fileName) {
  const sourceFile = ts.createSourceFile(
    fileName,
    readFileSync(fileName, 'utf8'),
    ts.ScriptTarget.ES2023,
    true,
    ts.ScriptKind.TS,
  );
  const names = [];
  for (const statement of sourceFile.statements) {
    if (
      !ts.isExportDeclaration(statement) ||
      statement.isTypeOnly ||
      statement.exportClause === undefined ||
      !ts.isNamedExports(statement.exportClause)
    ) {
      continue;
    }
    for (const element of statement.exportClause.elements) {
      if (!element.isTypeOnly) {
        names.push(element.name.text);
      }
    }
  }
  return names;
}

/**
 * Transpiles one module and removes its local imports and export
 * declarations, so the declarations share one flattened module scope.
 *
 * @param {string} fileName - Absolute module path.
 * @param {string} sourceText - The TypeScript module source.
 * @returns {string} The flattened module body.
 */
function flattenModule(fileName, sourceText) {
  const transpiled = ts.transpileModule(sourceText, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext,
      lib: ['lib.es2023.d.ts'],
      strict: true,
      skipLibCheck: true,
      verbatimModuleSyntax: true,
    },
    fileName,
    reportDiagnostics: false,
  }).outputText;
  const sourceFile = ts.createSourceFile(
    fileName,
    transpiled,
    ts.ScriptTarget.ES2023,
    true,
    ts.ScriptKind.JS,
  );
  const pieces = [];
  for (const statement of sourceFile.statements) {
    if (
      ts.isImportDeclaration(statement) ||
      ts.isExportDeclaration(statement) ||
      ts.isExportAssignment(statement)
    ) {
      continue;
    }
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    const exportModifier = modifiers?.find(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    );
    if (exportModifier !== undefined) {
      pieces.push(transpiled.slice(exportModifier.end, statement.end).trimStart());
    } else {
      pieces.push(transpiled.slice(statement.getStart(sourceFile), statement.end));
    }
  }
  return pieces.join('\n');
}

const order = dependencyOrderOf(entryFile);
const bodies = order.map((filePath) => flattenModule(filePath, readFileSync(filePath, 'utf8')));
const exportNames = runtimeExportNamesOf(entryFile);
const bundle = `${bodies.join('\n\n')}\n\nexport { ${exportNames.join(', ')} };\n`;

rmSync(outDirectory, { recursive: true, force: true });
mkdirSync(outDirectory, { recursive: true });
writeFileSync(outFile, bundle, 'utf8');
