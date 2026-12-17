import js from '@eslint/js';
import importX from 'eslint-plugin-import-x';
import tseslint from 'typescript-eslint';

/**
 * Package dependency tiers from `plan/architecture.md` section 2, lowest first.
 * A package may import Cutwright packages from strictly lower tiers only (R-06):
 * `schema` <- `core` <- (`media`, `text`, `bridge`, `db`, `extension-api`) <-
 * (`graphics`, `takes`, `qa`) <- `render` <- `nodes` <- `agents` <- `learn` <-
 * `server` <- (`cli`, `mcp`). `extension-api` sits in the third tier because it
 * depends only on `schema` and `core`.
 */
const PACKAGE_TIERS = [
  ['schema'],
  ['core'],
  ['media', 'text', 'bridge', 'db', 'extension-api'],
  ['graphics', 'takes', 'qa'],
  ['render'],
  ['nodes'],
  ['agents'],
  ['learn'],
  ['server'],
  ['cli', 'mcp'],
];

/**
 * Packages outside the tier stack, each with the only packages it may
 * import. No other package may import them. `app` is the browser bundle of
 * the factory web app (was `preview`, D-27): it talks to the server API only,
 * so it may import `schema` (API types) and nothing else (section 2).
 */
const ISOLATED_PACKAGES = {
  app: ['schema'],
};

const ALL_PACKAGES = [...PACKAGE_TIERS.flat(), ...Object.keys(ISOLATED_PACKAGES)];

/**
 * Returns the Cutwright packages that `packageName` may import: every package
 * in a strictly lower tier, or the fixed list of an isolated package.
 *
 * @param {string} packageName - Package directory name under `packages/`.
 * @returns {string[]} Allowed package directory names.
 */
function allowedPackagesFor(packageName) {
  if (Object.hasOwn(ISOLATED_PACKAGES, packageName)) {
    return ISOLATED_PACKAGES[packageName];
  }
  const tierIndex = PACKAGE_TIERS.findIndex((tier) => tier.includes(packageName));
  return PACKAGE_TIERS.slice(0, tierIndex).flat();
}

/**
 * Returns the Cutwright packages that `packageName` must never import.
 *
 * That is every other package it is not allowed to import: the same and
 * higher tiers, and every isolated package.
 *
 * @param {string} packageName - Package directory name under `packages/`.
 * @returns {string[]} Forbidden package directory names.
 */
function forbiddenPackagesFor(packageName) {
  const allowedPackages = new Set(allowedPackagesFor(packageName));
  return ALL_PACKAGES.filter(
    (candidate) => candidate !== packageName && !allowedPackages.has(candidate),
  );
}

/**
 * Builds the `no-restricted-imports` rule value for one package.
 *
 * The rule matches the published `@cutwright/<name>` specifier and the
 * relative specifiers that would escape to a sibling package directory,
 * so the direction cannot be bypassed with `../../core/...` imports.
 *
 * @param {string} packageName - Package directory name under `packages/`.
 * @returns {[string, object]} ESLint rule severity and options.
 */
function directionRuleFor(packageName) {
  const allowedPackages = allowedPackagesFor(packageName);
  const allowedText =
    allowedPackages.length > 0
      ? allowedPackages.map((candidate) => `@cutwright/${candidate}`).join(', ')
      : 'no other @cutwright package';
  return [
    'error',
    {
      patterns: forbiddenPackagesFor(packageName).map((forbiddenPackage) => {
        // Relative escapes up to eight `../` levels (for example a file
        // nested in `src/a/b/` reaching a sibling package with
        // `../../../../<pkg>/...`) must not bypass the direction rule.
        const relativeEscapes = Array.from({ length: 7 }, (_, index) => {
          const prefix = '../'.repeat(index + 2);
          return [`${prefix}${forbiddenPackage}`, `${prefix}${forbiddenPackage}/**`];
        }).flat();
        return {
          group: [
            `@cutwright/${forbiddenPackage}`,
            `@cutwright/${forbiddenPackage}/**`,
            ...relativeEscapes,
            `**/packages/${forbiddenPackage}/**`,
          ],
          message:
            `@cutwright/${packageName} may only import ${allowedText} ` +
            `(plan/architecture.md section 2); @cutwright/${forbiddenPackage} is not below it.`,
        };
      }),
    },
  ];
}

const directionBlocks = ALL_PACKAGES.map((packageName) => ({
  files: [`packages/${packageName}/**/*.{ts,tsx,mts,cts}`],
  rules: {
    'no-restricted-imports': directionRuleFor(packageName),
  },
}));

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/.venv/**',
      '**/dist/**',
      '**/coverage/**',
      '.cutwright/**',
      '.cutwright-agent/**',
      'playwright-report/**',
      'test-results/**',
      // Direction fixtures deliberately import a forbidden package. They are
      // linted only as copies under a real package path by the direction
      // test in `scripts/test/direction.test.ts`.
      'scripts/test/fixtures/**',
      // Vendored upstream Three.js browser bundles carried inside built-in 3D blocks.
      'blocks/**/assets/three/**',
    ],
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        console: 'readonly',
        process: 'readonly',
      },
    },
    rules: js.configs.recommended.rules,
  },
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      'import-x': importX,
    },
    rules: {
      // Required by `plan/quality.md` section 1 (several already come from
      // the strict presets; they are stated explicitly so the bar cannot
      // drift when a preset relaxes a rule).
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      'import-x/no-default-export': 'error',
      'import-x/no-cycle': 'error',
      'import-x/no-duplicates': 'error',
      // Workspace packages export their TypeScript source directly and are
      // resolved by `tsc` (NodeNext), not by a Node resolver, so this rule
      // would only report false positives for `@cutwright/*` specifiers.
      'import-x/no-unresolved': 'off',
      'no-console': 'error',
    },
  },
  {
    // The strict presets above also match `.js` files. Plain JavaScript
    // has no type information, so the type-checked rules are disabled for
    // it; the `@eslint/js` recommended rules from the first block remain.
    files: ['**/*.{js,mjs,cjs}'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    // The CLI renderer is the one place allowed to write to the console.
    files: ['packages/cli/**/*.{ts,tsx,mts,cts}'],
    rules: {
      'no-console': 'off',
    },
  },
  {
    // The takepick page script runs in the browser, not in Node.
    files: ['py/tools/takepick/src/takepick/page/**/*.js', 'packages/takes/src/app/page/**/*.js'],
    languageOptions: {
      globals: {
        document: 'readonly',
        window: 'readonly',
        localStorage: 'readonly',
        fetch: 'readonly',
      },
    },
  },
  {
    // Block helper libraries run in the browser (HyperFrames Chromium) and
    // optionally export via CommonJS for unit tests.
    files: ['blocks/**/*.js'],
    languageOptions: {
      globals: {
        document: 'readonly',
        window: 'readonly',
        module: 'readonly',
      },
    },
  },
  ...directionBlocks,
  {
    // Tool config files must use a default export to be loaded by their
    // tools; application code still may not (rule above).
    files: ['**/{vitest,playwright}.config.{ts,tsx,mts,cts}'],
    rules: {
      'import-x/no-default-export': 'off',
    },
  },
);
