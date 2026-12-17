import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { FONTS_DIR_ENV_VAR, fontsDirFromEnv, resolveFontsDir } from '../src/index.js';

/**
 * Tests for the install fonts folder resolution (task P14.08 part c):
 * fonts become configuration, so lint, plan and run must honour
 * `CUTWRIGHT_FONTS_DIR` before falling back to the install checkout's
 * `assets/fonts`, exactly like the GPU lock path override.
 */
describe('fontsDirFromEnv', () => {
  it('treats an unset, empty or blank override as no override', () => {
    expect(fontsDirFromEnv({})).toBeUndefined();
    expect(fontsDirFromEnv({ [FONTS_DIR_ENV_VAR]: '' })).toBeUndefined();
    expect(fontsDirFromEnv({ [FONTS_DIR_ENV_VAR]: '   ' })).toBeUndefined();
  });

  it('trims a set override', () => {
    expect(fontsDirFromEnv({ [FONTS_DIR_ENV_VAR]: ' /opt/fonts ' })).toBe('/opt/fonts');
  });
});

describe('resolveFontsDir', () => {
  it('falls back to assets/fonts of the install root without an override', () => {
    expect(resolveFontsDir('/install/root', {})).toBe(join('/install/root', 'assets', 'fonts'));
  });

  it('prefers the CUTWRIGHT_FONTS_DIR override over the install folder', () => {
    const override = resolve('/elsewhere/fonts');
    expect(resolveFontsDir('/install/root', { [FONTS_DIR_ENV_VAR]: override })).toBe(override);
  });
});
