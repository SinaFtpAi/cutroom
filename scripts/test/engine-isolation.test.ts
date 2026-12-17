import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/** Repository root, derived from this test file location (`scripts/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * Engine and schema packages that must stay independent of the server and
 * database layers (D-53): local mode and server mode share the engine
 * without pulling either backend into it.
 */
const ENGINE_PACKAGES = ['core', 'nodes', 'media', 'render', 'graphics', 'text', 'schema'] as const;

/** Package specifiers these engine packages must never import or depend on. */
const FORBIDDEN_PACKAGES = ['@cutwright/server', '@cutwright/db'] as const;

/** Dependency blocks checked in every package.json under an engine package. */
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const;

/** Directories skipped while walking a package folder. */
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'coverage', '.venv']);

/**
 * Recursively collects files under a directory in sorted order.
 *
 * @param directory - Directory to walk.
 * @param predicate - Filter applied to absolute file paths.
 * @returns Sorted absolute paths.
 */
function collectFiles(directory: string, predicate: (filePath: string) => boolean): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) {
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
 * Whether a module specifier names a forbidden backend package.
 *
 * @param specifier - Module specifier or dependency name.
 * @returns True for a forbidden package or a deep import under it.
 */
function isForbiddenSpecifier(specifier: string): boolean {
  return FORBIDDEN_PACKAGES.some(
    (forbidden) => specifier === forbidden || specifier.startsWith(`${forbidden}/`),
  );
}

/**
 * Collects every module specifier an import or export statement names in
 * one TypeScript source text, including dynamic imports and requires.
 *
 * @param filePath - Source path used to pick the TypeScript parser mode.
 * @param text - TypeScript source text.
 * @returns Module specifiers in source order.
 */
function collectModuleSpecifiers(filePath: string, text: string): string[] {
  const sourceFile = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const specifiers: string[] = [];
  const addStringArgument = (node: ts.Node | undefined): void => {
    if (node !== undefined && ts.isStringLiteral(node)) {
      specifiers.push(node.text);
    }
  };
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      addStringArgument(node.moduleReference.expression);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      addStringArgument(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

/**
 * Lists every package.json under one engine package folder.
 *
 * @param packageName - Engine package directory name.
 * @returns Absolute package.json paths.
 */
function packageJsonPathsFor(packageName: string): string[] {
  return collectFiles(join(repoRoot, 'packages', packageName), (filePath) =>
    filePath.endsWith('package.json'),
  );
}

/**
 * Lists every TypeScript source file under an engine package's `src/`.
 *
 * @param packageName - Engine package directory name.
 * @returns Absolute source file paths.
 */
function sourcePathsFor(packageName: string): string[] {
  return collectFiles(join(repoRoot, 'packages', packageName), (filePath) => {
    const segments = relative(join(repoRoot, 'packages', packageName), filePath).split('\\');
    return (
      segments.includes('src') &&
      (filePath.endsWith('.ts') || filePath.endsWith('.tsx')) &&
      !filePath.endsWith('.d.ts')
    );
  });
}

describe('engine package isolation (D-53)', () => {
  it.each(ENGINE_PACKAGES)(
    'packages/%s declares no dependency on @cutwright/server or @cutwright/db',
    (packageName) => {
      const packageJsonPaths = packageJsonPathsFor(packageName);
      expect(packageJsonPaths.length, `packages/${packageName}/package.json`).toBeGreaterThan(0);
      const offenders: string[] = [];
      for (const packageJsonPath of packageJsonPaths) {
        const parsed = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as Record<string, unknown>;
        for (const field of DEPENDENCY_FIELDS) {
          const block = parsed[field];
          if (typeof block !== 'object' || block === null || Array.isArray(block)) {
            continue;
          }
          for (const dependency of Object.keys(block)) {
            if (isForbiddenSpecifier(dependency)) {
              offenders.push(`${relative(repoRoot, packageJsonPath)} ${field}: ${dependency}`);
            }
          }
        }
      }
      expect(offenders).toEqual([]);
    },
  );

  it.each(ENGINE_PACKAGES)(
    'packages/%s sources never import or export @cutwright/server or @cutwright/db',
    (packageName) => {
      const sourcePaths = sourcePathsFor(packageName);
      const offenders: string[] = [];
      for (const sourcePath of sourcePaths) {
        const text = readFileSync(sourcePath, 'utf8');
        for (const specifier of collectModuleSpecifiers(sourcePath, text)) {
          if (isForbiddenSpecifier(specifier)) {
            offenders.push(`${relative(repoRoot, sourcePath)}: ${specifier}`);
          }
        }
      }
      expect(offenders).toEqual([]);
    },
  );
});
