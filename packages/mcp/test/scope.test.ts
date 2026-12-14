import { CutroomError } from '@cutroom/core';
import { describe, expect, it } from 'vitest';

import {
  STATION_WRITABLE_FILES,
  confirmFinding,
  parseStationScope,
  resolveScopedPath,
  stationWriteFinding,
} from '../src/scope.js';

describe('MCP scope', () => {
  it('parses a station name and refuses an unknown one with CR-E8001', () => {
    expect(parseStationScope('captions')).toBe('captions');
    try {
      parseStationScope('editor');
      expect.unreachable('an unknown station must throw');
    } catch (error) {
      expect(error).toBeInstanceOf(CutroomError);
      expect((error as CutroomError).finding.code).toBe('CR-E8001');
    }
  });

  it('allows a path inside the edit and refuses an escaped one', () => {
    const scope = { editDir: '/work/edit' };
    expect(resolveScopedPath(scope, 'renders/final.mp4', '/work/edit')).toBe(
      '/work/edit/renders/final.mp4',
    );
    expect(() => resolveScopedPath(scope, '../other', '/work/edit')).toThrowError(CutroomError);
    // A sibling whose name starts with the edit name is still outside it.
    expect(() =>
      resolveScopedPath({ editDir: '/work/edit' }, '/work/edit-two/a', '/'),
    ).toThrowError(CutroomError);
  });

  it('leaves every path alone when the server has no edit scope', () => {
    expect(resolveScopedPath({}, '/anywhere/a', '/')).toBe('/anywhere/a');
  });

  it('refuses a spec write outside the station files and allows the listed ones', () => {
    const scope = { editDir: '/work/edit', station: 'captions' as const };
    for (const relativePath of STATION_WRITABLE_FILES) {
      expect(stationWriteFinding(scope, `/work/edit/${relativePath}`)).toBeUndefined();
    }
    expect(stationWriteFinding(scope, '/work/edit/edit/other.json')?.code).toBe('CR-E8102');
  });

  it('needs confirm: true for a mutating call', () => {
    expect(confirmFinding('run', undefined)?.code).toBe('CR-E8103');
    expect(confirmFinding('run', false)?.code).toBe('CR-E8103');
    expect(confirmFinding('run', true)).toBeUndefined();
  });
});
