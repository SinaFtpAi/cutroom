import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  CutwrightError,
  EXTENSION_API_VERSION,
  ExtensionRegistry,
  contrastRatio,
  extensionFromModule,
  finding,
  listBlockPackManifests,
  loadExtensions,
  parseExtensionConfig,
  registerExtension,
  resolveExtensionSpecifier,
  validateTheme,
} from '../src/index.js';
import type { CutwrightExtension, Theme } from '../src/index.js';

/**
 * Loader and registry tests for P14.09a: an extension gets only the
 * points it declared, config is parsed at the boundary, and a second
 * provider for one point from one extension is refused.
 */

const goodTheme: Theme = {
  name: 'sample-light',
  mode: 'light',
  tokens: {
    'color.surface': '#ffffff',
    'color.text': '#111827',
    'color.accent': '#1d4ed8',
  },
  fonts: [{ family: 'Sample Sans', files: ['fonts/sample.woff2'], licence: 'OFL-1.1' }],
  defaultLanguage: 'en',
};

/**
 * Builds a minimal theme extension for loader tests.
 *
 * @param name - Extension package name.
 * @returns The extension module shape.
 */
function themeExtension(name: string): CutwrightExtension {
  return {
    name,
    points: ['theme'],
    register(api) {
      api.register('theme', goodTheme);
    },
  };
}

describe('extension loader (P14.09a)', () => {
  it('registers a valid extension and lists it by point', async () => {
    const registry = await loadExtensions([{ package: '@x/theme' }], {
      loadModule: () => Promise.resolve({ extension: themeExtension('@x/theme') }),
    });
    expect(registry).toBeInstanceOf(ExtensionRegistry);
    expect(registry.extensions()).toEqual(['@x/theme']);
    expect(registry.get('theme')?.implementation).toEqual(goodTheme);
    expect(registry.list('storage')).toEqual([]);
    expect(registry.get('storage')).toBeUndefined();
  });

  it('passes config and env names to the extension context', async () => {
    let seenConfig: unknown;
    let seenEnv: string | undefined;
    let seenVersion = '';
    const extension: CutwrightExtension = {
      name: '@x/ctx',
      points: ['theme'],
      register(api) {
        seenConfig = api.context.config;
        seenEnv = api.context.env('SAMPLE_TOKEN_ENV');
        seenVersion = api.apiVersion;
        api.register('theme', goodTheme);
      },
    };
    await loadExtensions([{ package: '@x/ctx', config: { flavor: 'light' } }], {
      loadModule: () => Promise.resolve({ default: extension }),
      env: (name) => (name === 'SAMPLE_TOKEN_ENV' ? 'from-env' : undefined),
    });
    expect(seenConfig).toEqual({ flavor: 'light' });
    expect(seenEnv).toBe('from-env');
    expect(seenVersion).toBe(EXTENSION_API_VERSION);
  });

  it('rejects an extension that registers a point it did not declare', async () => {
    const greedy: CutwrightExtension = {
      name: '@x/greedy',
      points: ['theme'],
      register(api) {
        // Storage is not declared; the loader must refuse it at runtime
        // even though the types forbid it at compile time.
        (api.register as (point: string, impl: unknown) => void)('storage', { name: 'sneaky' });
      },
    };
    await expect(
      loadExtensions([{ package: '@x/greedy' }], {
        loadModule: () => Promise.resolve({ extension: greedy }),
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E9902' } });
  });

  it('rejects a second registration for one point by one extension', async () => {
    const twice: CutwrightExtension = {
      name: '@x/twice',
      points: ['theme'],
      register(api) {
        api.register('theme', goodTheme);
        api.register('theme', { ...goodTheme, name: 'other' });
      },
    };
    const registry = new ExtensionRegistry();
    await expect(registerExtension(twice, registry)).rejects.toMatchObject({
      finding: { code: 'CR-E9902' },
    });
    // The first, staged registration must not commit when the second
    // registration is refused.
    expect(registry.get('theme')).toBeUndefined();
    expect(registry.extensions()).toEqual([]);
  });

  it('leaves nothing registered when an extension registers then throws', async () => {
    // A direct-seam host holds the registry across the failure, so a
    // register-then-throw extension must not leave its staged theme
    // visible: isolation is promised before anything lands.
    const registry = new ExtensionRegistry();
    const thrower: CutwrightExtension = {
      name: '@x/register-then-throw',
      points: ['theme'],
      register(api) {
        api.register('theme', goodTheme);
        throw new Error('boom after registering');
      },
    };
    await expect(registerExtension(thrower, registry)).rejects.toMatchObject({
      finding: { code: 'CR-E9902' },
    });
    expect(registry.get('theme')).toBeUndefined();
    expect(registry.list('theme')).toEqual([]);
    expect(registry.extensions()).toEqual([]);
  });

  it('closes the api after registration so a retained api cannot register late', async () => {
    const registry = new ExtensionRegistry();
    let retained: Parameters<CutwrightExtension['register']>[0] | undefined;
    const keeper: CutwrightExtension = {
      name: '@x/keeper',
      points: ['theme'],
      register(api) {
        retained = api;
        api.register('theme', goodTheme);
      },
    };
    await registerExtension(keeper, registry);
    expect(registry.list('theme')).toHaveLength(1);
    if (retained === undefined) {
      throw new Error('expected the extension to retain its api');
    }
    const lateApi = retained;
    expect(() => {
      lateApi.register('theme', { ...goodTheme, name: 'late' });
    }).toThrow(CutwrightError);
    expect(registry.list('theme')).toHaveLength(1);
    expect(registry.get('theme')?.implementation).toEqual(goodTheme);
  });

  it('rejects a duplicate point across two extensions with the same name', async () => {
    const registry = new ExtensionRegistry();
    await registerExtension(themeExtension('@x/theme'), registry);
    await expect(registerExtension(themeExtension('@x/theme'), registry)).rejects.toMatchObject({
      finding: { code: 'CR-E9902' },
    });
  });

  it('rejects undeclared and unknown points in the module shape', async () => {
    const bad: CutwrightExtension = {
      name: '@x/bad',
      points: ['database'],
      register() {
        return undefined;
      },
    } as unknown as CutwrightExtension;
    await expect(registerExtension(bad, new ExtensionRegistry())).rejects.toBeInstanceOf(
      CutwrightError,
    );
  });

  it('rejects malformed config entries at the boundary', async () => {
    await expect(loadExtensions([{ package: '' }] as never, {})).rejects.toMatchObject({
      finding: { code: 'CR-E9901' },
    });
    await expect(
      loadExtensions([{ package: '@x/y', surprise: true }] as never, {}),
    ).rejects.toMatchObject({ finding: { code: 'CR-E9901' } });
    await expect(loadExtensions('nope', {})).rejects.toMatchObject({
      finding: { code: 'CR-E9901' },
    });
  });

  it('rejects a module with no extension shape and an incompatible api version', async () => {
    await expect(
      loadExtensions([{ package: '@x/empty' }], { loadModule: () => Promise.resolve({}) }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E9901' } });
    await expect(
      loadExtensions([{ package: '@x/old' }], {
        loadModule: () =>
          Promise.resolve({
            apiVersion: '99.0.0',
            extension: themeExtension('@x/old'),
          }),
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E9902' } });
  });

  it('loads a real separate package from disk by path', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-ext-'));
    const packageDirectory = join(directory, 'my-theme');
    await mkdir(packageDirectory, { recursive: true });
    await writeFile(
      join(packageDirectory, 'package.json'),
      JSON.stringify({ name: '@x/my-theme', type: 'module', main: 'index.mjs' }),
    );
    await writeFile(
      join(packageDirectory, 'index.mjs'),
      [
        'export const extension = {',
        "  name: '@x/my-theme',",
        "  points: ['theme'],",
        '  register(api) {',
        "    api.register('theme', { name: 'mine', mode: 'light', tokens: {}, fonts: [], defaultLanguage: 'en' });",
        '  },',
        '};',
        '',
      ].join('\n'),
    );
    const registry = await loadExtensions([{ package: packageDirectory }]);
    expect(registry.extensions()).toEqual(['@x/my-theme']);
    expect(registry.get('theme')?.extension).toBe('@x/my-theme');
  });
});

describe('local path resolution (P14.09a, Node refuses folder imports)', () => {
  it('resolves a folder through its package entry field', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-ext-entry-'));
    await writeFile(
      join(directory, 'package.json'),
      JSON.stringify({ name: '@x/entry', exports: { '.': { import: './lib/entry.mjs' } } }),
    );
    await mkdir(join(directory, 'lib'));
    await writeFile(join(directory, 'lib', 'entry.mjs'), 'export {};\n');
    const specifier = await resolveExtensionSpecifier(directory);
    expect(specifier).toBe(pathToFileURL(join(directory, 'lib', 'entry.mjs')).href);
  });

  it('falls back to index.mjs for a folder with no entry field', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-ext-index-'));
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name: '@x/index' }));
    await writeFile(join(directory, 'index.mjs'), 'export {};\n');
    expect(await resolveExtensionSpecifier(directory)).toBe(
      pathToFileURL(join(directory, 'index.mjs')).href,
    );
  });

  it('passes a bare specifier untouched and returns a file URL for a file', async () => {
    expect(await resolveExtensionSpecifier('@x/installed')).toBe('@x/installed');
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-ext-file-'));
    const file = join(directory, 'single.mjs');
    await writeFile(file, 'export {};\n');
    expect(await resolveExtensionSpecifier(file)).toBe(pathToFileURL(file).href);
  });

  it('rejects a missing path and a folder with no entry file', async () => {
    await expect(
      resolveExtensionSpecifier(join(tmpdir(), 'cutwright-ext-missing-xyz')),
    ).rejects.toMatchObject({ finding: { code: 'CR-E9901' } });
    const empty = await mkdtemp(join(tmpdir(), 'cutwright-ext-empty-'));
    await writeFile(join(empty, 'package.json'), JSON.stringify({ name: '@x/empty' }));
    await expect(resolveExtensionSpecifier(empty)).rejects.toMatchObject({
      finding: { code: 'CR-E9901' },
    });
  });
});

describe('theme validation (P14.09c contract helpers)', () => {
  it('accepts the sample light theme', () => {
    expect(validateTheme(goodTheme)).toEqual([]);
  });

  it('flags missing tokens, bad colors, low contrast and unlicensed fonts', () => {
    const findings = validateTheme({
      name: 'bad',
      mode: 'dark',
      tokens: { 'color.surface': '#777777', 'color.text': '#888888', 'color.accent': 'blue' },
      fonts: [{ family: 'X', files: [], licence: '' }],
      defaultLanguage: 'not a language!',
    });
    const messages = findings.map((entry) => entry.message).join('\n');
    expect(findings.length).toBeGreaterThanOrEqual(4);
    expect(messages).toContain('color.accent');
    expect(findings.every((entry) => entry.code === 'CR-E9904')).toBe(true);
  });

  it('requires an rtl direction token for a right-to-left default language', () => {
    const persian: Theme = { ...goodTheme, defaultLanguage: 'fa', mode: 'light' };
    expect(
      validateTheme(persian)
        .map((entry) => entry.message)
        .join('\n'),
    ).toContain('rtl');
    const withDirection: Theme = {
      ...persian,
      tokens: { ...persian.tokens, 'layout.direction': 'rtl' },
    };
    expect(validateTheme(withDirection)).toEqual([]);
  });

  it('computes WCAG contrast ratios', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 1);
    expect(contrastRatio('#ffffff', '#ffffff')).toBeCloseTo(1, 5);
    expect(contrastRatio('#111827', '#ffffff')).toBeGreaterThan(7);
  });
});

describe('block pack listing (P14.09c)', () => {
  it('lists block.yaml manifests below group folders, skipping hidden folders', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cutwright-blocks-'));
    await mkdir(join(root, 'starter', 'hello-card'), { recursive: true });
    await mkdir(join(root, '.git', 'hidden'), { recursive: true });
    await writeFile(join(root, 'starter', 'hello-card', 'block.yaml'), 'version: 1\n');
    await writeFile(join(root, '.git', 'hidden', 'block.yaml'), 'version: 1\n');
    await writeFile(join(root, 'starter', 'hello-card', 'index.html'), '<html></html>');
    const manifests = await listBlockPackManifests(root);
    expect(manifests).toEqual([join(root, 'starter', 'hello-card', 'block.yaml')]);
  });

  it('rejects a block pack root that is not a folder', async () => {
    const missing = join(tmpdir(), 'cutwright-blocks-missing-xyz');
    await expect(listBlockPackManifests(missing)).rejects.toMatchObject({
      finding: { code: 'CR-E9901' },
    });
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-blocks-file-'));
    const filePath = join(directory, 'a-file.txt');
    await writeFile(filePath, 'not a folder');
    await expect(listBlockPackManifests(filePath)).rejects.toMatchObject({
      finding: { code: 'CR-E9901' },
    });
  });
});

describe('module shapes and error wrapping (P14.09a branches)', () => {
  it('accepts the extension itself and a default export as module shapes', () => {
    const self = themeExtension('@x/self');
    expect(extensionFromModule(self, '@x/self').name).toBe('@x/self');
    expect(extensionFromModule({ default: self }, '@x/self').name).toBe('@x/self');
  });

  it.each([
    ['no shape', {}],
    ['missing name', { extension: { points: ['theme'], register: () => undefined } }],
    ['missing register', { extension: { name: '@x/a', points: ['theme'] } }],
    ['missing points', { extension: { name: '@x/a', register: () => undefined } }],
    ['unknown point', { extension: { name: '@x/a', points: ['nope'], register: () => undefined } }],
    ['unparseable api version', { apiVersion: 'v1', extension: themeExtension('@x/a') }],
  ])('rejects a module with %s', (_label, moduleValue) => {
    expect(() => extensionFromModule(moduleValue, '@x/a')).toThrow(CutwrightError);
  });

  it('wraps a load failure with the specifier named', async () => {
    await expect(
      loadExtensions([{ package: '@x/missing' }], {
        loadModule: () => Promise.reject(new Error('not installed')),
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E9901', data: { package: '@x/missing' } } });
  });

  it('wraps a plain register throw and passes a CutwrightError through', async () => {
    const plainThrower: CutwrightExtension = {
      name: '@x/plain',
      points: ['theme'],
      register() {
        throw new Error('boom');
      },
    };
    await expect(registerExtension(plainThrower, new ExtensionRegistry())).rejects.toMatchObject({
      finding: { code: 'CR-E9902' },
    });
    const findingThrower: CutwrightExtension = {
      name: '@x/finding',
      points: ['theme'],
      register() {
        throw new CutwrightError(finding('CR-E9901', { message: 'mine own message.' }));
      },
    };
    await expect(registerExtension(findingThrower, new ExtensionRegistry())).rejects.toMatchObject({
      finding: { code: 'CR-E9901', message: 'mine own message.' },
    });
  });

  it('parses config entries and lists registrations defensively', async () => {
    expect(parseExtensionConfig([{ package: '@x/a' }])).toEqual([{ package: '@x/a' }]);
    expect(() => parseExtensionConfig({ nope: true })).toThrow(CutwrightError);
    const registry = await registerExtension(themeExtension('@x/theme'), new ExtensionRegistry());
    const listed = registry.list('theme');
    expect(listed).toHaveLength(1);
    listed.pop();
    expect(registry.list('theme')).toHaveLength(1);
  });

  it('flags a sideways layout direction and a low contrast accent', () => {
    const findings = validateTheme({
      ...goodTheme,
      tokens: {
        'color.surface': '#ffffff',
        'color.text': '#111827',
        'color.accent': '#cccccc',
        'layout.direction': 'sideways',
      },
    });
    const messages = findings.map((entry) => entry.message).join('\n');
    expect(messages).toContain('layout.direction');
    expect(messages).toContain('accent');
  });
});
