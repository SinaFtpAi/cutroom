import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import {
  STATION_WRITABLE_FILES,
  confirmFinding,
  parseStationScope,
  resolveScopedPath,
  stationToolWriteFinding,
  stationWriteFinding,
} from '../src/scope.js';

describe('MCP scope', () => {
  it('parses a station name and refuses an unknown one with CR-E8001', () => {
    expect(parseStationScope('captions')).toBe('captions');
    try {
      parseStationScope('editor');
      expect.unreachable('an unknown station must throw');
    } catch (error) {
      expect(error).toBeInstanceOf(CutwrightError);
      expect((error as CutwrightError).finding.code).toBe('CR-E8001');
    }
  });

  it('allows a path inside the edit and refuses an escaped one', () => {
    const scope = { editDir: '/work/edit' };
    expect(resolveScopedPath(scope, 'renders/final.mp4', '/work/edit')).toBe(
      '/work/edit/renders/final.mp4',
    );
    expect(() => resolveScopedPath(scope, '../other', '/work/edit')).toThrowError(CutwrightError);
    // A sibling whose name starts with the edit name is still outside it.
    expect(() =>
      resolveScopedPath({ editDir: '/work/edit' }, '/work/edit-two/a', '/'),
    ).toThrowError(CutwrightError);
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

  it('refuses a symlink inside the edit that points outside it', () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-mcp-scope-'));
    try {
      const editDir = join(scratchDir, 'edit');
      const outsideDir = join(scratchDir, 'outside');
      mkdirSync(editDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      // A link inside the edit naming a folder outside it: lexical
      // resolution stays inside the edit, so only a realpath guard
      // can refuse the escape, including for a not-yet-existing tail.
      symlinkSync(outsideDir, join(editDir, 'escape'), 'dir');
      const scope = { editDir };
      for (const candidate of [
        join(editDir, 'escape'),
        join(editDir, 'escape', 'secret.yaml'),
        join(editDir, 'escape', 'new', 'deep.yaml'),
      ]) {
        try {
          resolveScopedPath(scope, candidate, '/');
          expect.unreachable(`${candidate} must refuse as outside the edit`);
        } catch (error) {
          expect(error).toBeInstanceOf(CutwrightError);
          expect((error as CutwrightError).finding.code).toBe('CR-E8101');
        }
      }
      // A symlink to a folder inside the edit itself stays allowed
      // and resolves to the real inside path.
      const insideDir = join(editDir, 'real');
      mkdirSync(insideDir);
      symlinkSync(insideDir, join(editDir, 'alias'), 'dir');
      expect(resolveScopedPath(scope, join(editDir, 'alias', 'file.yaml'), '/')).toBe(
        join(realpathSync(insideDir), 'file.yaml'),
      );
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('matches station files through canonical paths and refuses escapes', () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-mcp-station-'));
    try {
      const editDir = join(scratchDir, 'edit');
      const outsideDir = join(scratchDir, 'outside');
      mkdirSync(editDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      // An alias of the edit folder itself: its edit.yaml is the real
      // station file, so the canonical check allows it.
      symlinkSync(editDir, join(scratchDir, 'alias'), 'dir');
      const scope = { editDir, station: 'captions' as const };
      expect(stationWriteFinding(scope, join(scratchDir, 'alias', 'edit.yaml'))).toBeUndefined();
      // A symlink escape to an outside folder refuses even when the
      // outside file carries a station file name.
      symlinkSync(outsideDir, join(editDir, 'escape'), 'dir');
      expect(stationWriteFinding(scope, join(editDir, 'escape', 'edit.yaml'))?.code).toBe(
        'CR-E8102',
      );
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('refuses every mutating tool while a station is set', () => {
    expect(
      stationToolWriteFinding({ editDir: '/work/edit', station: 'captions' }, 'run')?.code,
    ).toBe('CR-E8102');
    expect(stationToolWriteFinding({ station: 'captions' }, 'run')?.code).toBe('CR-E8102');
    expect(stationToolWriteFinding({ editDir: '/work/edit' }, 'run')).toBeUndefined();
    expect(stationToolWriteFinding({}, 'run')).toBeUndefined();
  });

  it('needs confirm: true for a mutating call', () => {
    expect(confirmFinding('run', undefined)?.code).toBe('CR-E8103');
    expect(confirmFinding('run', false)?.code).toBe('CR-E8103');
    expect(confirmFinding('run', true)).toBeUndefined();
  });
});
