import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  CutroomError,
  EXTENSION_API_VERSION,
  ExtensionRegistry,
  contrastRatio,
  listBlockPackManifests,
  loadExtensions,
  registerExtension,
  validateTheme,
} from '../src/index.js';
import type { CutroomExtension, Theme } from '../src/index.js';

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
function themeExtension(name: string): CutroomExtension {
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
    const extension: CutroomExtension = {
      name: '@x/ctx',
      points: ['theme'],
      register(api) {
        seenConfig = api.context.config;
        seenEnv = api.context.env('SAMPLE_TOKEN_ENV');
        seenVersion = api.apiVersion;
        api.register('theme', goodTheme);
      },
    };
    await loadExtensions(
      [{ package: '@x/ctx', config: { flavor: 'light' } }],
      {
        loadModule: () => Promise.resolve({ default: extension }),
        env: (name) => (name === 'SAMPLE_TOKEN_ENV' ? 'from-env' : undefined),
      },
    );
    expect(seenConfig).toEqual({ flavor: 'light' });
    expect(seenEnv).toBe('from-env');
    expect(seenVersion).toBe(EXTENSION_API_VERSION);
  });

  it('rejects an extension that registers a point it did not declare', async () => {
    const greedy: CutroomExtension = {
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
    const twice: CutroomExtension = {
      name: '@x/twice',
      points: ['theme'],
      register(api) {
        api.register('theme', goodTheme);
        api.register('theme', { ...goodTheme, name: 'other' });
      },
    };
    await expect(
      registerExtension(twice, new ExtensionRegistry()),
    ).rejects.toMatchObject({ finding: { code: 'CR-E9902' } });
  });

  it('rejects a duplicate point across two extensions with the same name', async () => {
    const registry = new ExtensionRegistry();
    await registerExtension(themeExtension('@x/theme'), registry);
    await expect(registerExtension(themeExtension('@x/theme'), registry)).rejects.toMatchObject({
      finding: { code: 'CR-E9902' },
    });
  });

  it('rejects undeclared and unknown points in the module shape', async () => {
    const bad: CutroomExtension = {
      name: '@x/bad',
      points: ['database'],
      register() {
        return undefined;
      },
    } as unknown as CutroomExtension;
    await expect(registerExtension(bad, new ExtensionRegistry())).rejects.toBeInstanceOf(
      CutroomError,
    );
  });

  it('rejects malformed config entries at the boundary', async () => {
    await expect(
      loadExtensions([{ package: '' }] as never, {}),
    ).rejects.toMatchObject({ finding: { code: 'CR-E9901' } });
    await expect(
      loadExtensions([{ package: '@x/y', surprise: true }] as never, {}),
    ).rejects.toMatchObject({ finding: { code: 'CR-E9901' } });
    await expect(loadExtensions('nope' as never, {})).rejects.toMatchObject({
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
    const directory = await mkdtemp(join(tmpdir(), 'cutroom-ext-'));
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
    const registry = await loadExtensions([{ package: pathToFileURL(packageDirectory).href }]);
    expect(registry.extensions()).toEqual(['@x/my-theme']);
    expect(registry.get('theme')?.extension).toBe('@x/my-theme');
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
    expect(validateTheme(persian).map((entry) => entry.message).join('\n')).toContain('rtl');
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
    const root = await mkdtemp(join(tmpdir(), 'cutroom-blocks-'));
    await mkdir(join(root, 'starter', 'hello-card'), { recursive: true });
    await mkdir(join(root, '.git', 'hidden'), { recursive: true });
    await writeFile(join(root, 'starter', 'hello-card', 'block.yaml'), 'version: 1\n');
    await writeFile(join(root, '.git', 'hidden', 'block.yaml'), 'version: 1\n');
    await writeFile(join(root, 'starter', 'hello-card', 'index.html'), '<html></html>');
    const manifests = await listBlockPackManifests(root);
    expect(manifests).toEqual([join(root, 'starter', 'hello-card', 'block.yaml')]);
  });

  it('rejects a block pack root that is not a folder', async () => {
    const missing = join(tmpdir(), 'cutroom-blocks-missing-xyz');
    await expect(listBlockPackManifests(missing)).rejects.toMatchObject({
      finding: { code: 'CR-E9901' },
    });
  });
});
