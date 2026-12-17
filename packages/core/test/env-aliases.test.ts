import { beforeEach, describe, expect, it } from 'vitest';

import { applyDeprecatedEnvAliases, resetDeprecatedEnvAliasWarnings } from '../src/env-aliases.js';

describe('applyDeprecatedEnvAliases', () => {
  beforeEach(() => {
    resetDeprecatedEnvAliasWarnings();
  });

  it('forwards legacy CUTROOM_* keys to CUTWRIGHT_* and warns once', () => {
    const env: Record<string, string | undefined> = {
      CUTROOM_FONTS_DIR: '/tmp/fonts',
    };
    const warnings: string[] = [];
    const first = applyDeprecatedEnvAliases(env, (msg) => warnings.push(msg));
    expect(first).toEqual(['CUTROOM_FONTS_DIR']);
    expect(env['CUTWRIGHT_FONTS_DIR']).toBe('/tmp/fonts');
    expect(warnings).toEqual([
      'warning: CUTROOM_FONTS_DIR is deprecated; use CUTWRIGHT_FONTS_DIR instead.\n',
    ]);

    const second = applyDeprecatedEnvAliases(env, (msg) => warnings.push(msg));
    expect(second).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it('preserves explicit CUTWRIGHT_* values over legacy CUTROOM_* values', () => {
    const env: Record<string, string | undefined> = {
      CUTROOM_FONTS_DIR: '/old/fonts',
      CUTWRIGHT_FONTS_DIR: '/new/fonts',
    };
    const warnings: string[] = [];
    const aliased = applyDeprecatedEnvAliases(env, (msg) => warnings.push(msg));
    expect(aliased).toEqual([]);
    expect(env['CUTWRIGHT_FONTS_DIR']).toBe('/new/fonts');
    expect(warnings).toHaveLength(1);
  });
});
