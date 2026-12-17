import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Finding, Logger, Locks, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CREDITS_MEMORY_MB as INDEX_CREDITS_MEMORY_MB,
  CreditsParamsSchema as IndexCreditsParamsSchema,
  DEFAULT_ALLOWED_LICENCES as INDEX_DEFAULT_ALLOWED_LICENCES,
  buildCreditsText as indexBuildCreditsText,
  checkAssetSources as indexCheckAssetSources,
  createCreditsNode as indexCreateCreditsNode,
  creditsNode as indexCreditsNode,
  isLicenceAllowed as indexIsLicenceAllowed,
  normalizeLicence as indexNormalizeLicence,
} from '../src/index.js';
import {
  CREDITS_MEMORY_MB,
  CreditsParamsSchema,
  DEFAULT_ALLOWED_LICENCES,
  buildCreditsText,
  checkAssetSources,
  createCreditsNode,
  creditsNode,
  isLicenceAllowed,
  normalizeLicence,
} from '../src/credits.js';
import type { AssetSourceParams, CreditsParams, UsedAssetParams } from '../src/credits.js';

/**
 * Tests for the `credits` node kind and its asset-source QA check
 * (task P6.10, F-59): every asset the edit uses must carry a source
 * record (url, author, licence, credit line), the licence must be one
 * the preset allows (default CC0, CC BY and own work), and the node
 * writes the final `credits.txt` from the records. An asset without a
 * record, or with a licence the preset does not allow, fails with a
 * finding that names the exact fix.
 */

/** One used SFX asset, as the compiler would list it from the edit. */
const CLICK_ASSET: UsedAssetParams = { path: 'sound/sfx/click-soft.mp3', kind: 'sfx' };
/** The fetched record the sound command writes for that asset. */
const CLICK_RECORD: AssetSourceParams = {
  path: 'sound/sfx/click-soft.mp3',
  kind: 'sfx',
  url: 'https://freesound.org/people/Kinoton/sounds/351256',
  author: 'Kinoton',
  licence: 'cc0',
  credit: '"Click Soft" by Kinoton is marked with CC0 1.0.',
  licenceUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
};

/** Per-test scratch folder, removed after each test. */
let tempDirectory = '';

beforeEach(() => {
  tempDirectory = mkdtempSync(join(tmpdir(), 'cutwright-credits-'));
});

afterEach(() => {
  rmSync(tempDirectory, { recursive: true, force: true });
});

/**
 * Fake locks that resolve immediately, for node contexts in tests.
 */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

/**
 * Builds a node context with captured findings and real temp folders.
 *
 * @param params - Validated credits params for the context.
 * @returns The context plus the findings its sink captured.
 */
async function fakeContext(
  params: CreditsParams,
): Promise<{ context: NodeContext<CreditsParams>; findings: Finding[] }> {
  const findings: Finding[] = [];
  // Node log lines are not under test here; the findings sink is.
  const record = (): void => undefined;
  const log: Logger = { debug: record, info: record, warn: record, error: record };
  await mkdir(join(tempDirectory, 'tmp'), { recursive: true });
  await mkdir(join(tempDirectory, 'out'), { recursive: true });
  const context: NodeContext<CreditsParams> = {
    params,
    inputs: {},
    tmpDir: join(tempDirectory, 'tmp'),
    outDir: join(tempDirectory, 'out'),
    rate: { num: 30, den: 1 },
    log,
    signal: new AbortController().signal,
    findings: {
      add: (findingToAdd: Finding): void => {
        findings.push(findingToAdd);
      },
    },
    locks: fakeLocks,
  };
  return { context, findings };
}

/**
 * Runs a closure expected to throw a `CutwrightError` and returns it.
 *
 * @param run - Call expected to throw, or the rejected promise.
 * @returns The thrown error.
 */
async function thrownError(run: (() => unknown) | Promise<unknown>): Promise<CutwrightError> {
  try {
    await (typeof run === 'function' ? run() : run);
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to throw, but it returned');
}

describe('normalizeLicence', () => {
  it('maps spelled-out licences onto Openverse licence codes', () => {
    expect(normalizeLicence('CC0')).toBe('cc0');
    expect(normalizeLicence('CC0 1.0')).toBe('cc0');
    expect(normalizeLicence('cc0 1.0 universal')).toBe('cc0');
    expect(normalizeLicence('CC BY')).toBe('by');
    expect(normalizeLicence('CC BY 4.0')).toBe('by');
    expect(normalizeLicence('CC-BY-3.0')).toBe('by');
    expect(normalizeLicence('by')).toBe('by');
    expect(normalizeLicence('CC BY-SA 4.0')).toBe('by-sa');
    expect(normalizeLicence('CC BY-NC 4.0')).toBe('by-nc');
    expect(normalizeLicence('CC BY-ND 4.0')).toBe('by-nd');
    expect(normalizeLicence('PDM')).toBe('pdm');
    expect(normalizeLicence('Public Domain Mark')).toBe('pdm');
  });

  it('maps own-work spellings onto own and keeps unknown text distinct', () => {
    expect(normalizeLicence('own')).toBe('own');
    expect(normalizeLicence('Own work')).toBe('own');
    expect(normalizeLicence('made locally')).toBe('own');
    expect(normalizeLicence('all rights reserved')).toBe('all-rights-reserved');
    expect(normalizeLicence('')).toBe('');
    expect(normalizeLicence('  ')).toBe('');
  });

  it('allows CC0, CC BY and own work by default, nothing else', () => {
    expect(DEFAULT_ALLOWED_LICENCES).toEqual(['cc0', 'by', 'own']);
    expect(isLicenceAllowed('CC0 1.0')).toBe(true);
    expect(isLicenceAllowed('CC BY 4.0')).toBe(true);
    expect(isLicenceAllowed('own')).toBe(true);
    expect(isLicenceAllowed('CC BY-SA 4.0')).toBe(false);
    expect(isLicenceAllowed('pdm')).toBe(false);
    expect(isLicenceAllowed('CC BY 4.0', ['cc0'])).toBe(false);
    expect(isLicenceAllowed('CC BY-SA 4.0', ['cc0', 'by-sa'])).toBe(true);
  });
});

describe('CreditsParamsSchema', () => {
  it('defaults the allowed licences and keeps sources empty', () => {
    const params = CreditsParamsSchema.parse({ assets: [CLICK_ASSET] });
    expect(params.allowedLicences).toEqual(['cc0', 'by', 'own']);
    expect(params.sources).toEqual([]);
  });

  it('rejects an unknown asset kind and an empty asset path', () => {
    expect(() =>
      CreditsParamsSchema.parse({ assets: [{ path: 'x.mp3', kind: 'video' }] }),
    ).toThrow();
    expect(() => CreditsParamsSchema.parse({ assets: [{ path: '', kind: 'sfx' }] })).toThrow();
    expect(() =>
      CreditsParamsSchema.parse({ assets: [], sources: [{ path: 'x.mp3', bogus: 1 }] }),
    ).toThrow();
  });
});

describe('checkAssetSources', () => {
  it('passes a fetched CC0 record with url, author and credit', () => {
    expect(checkAssetSources([CLICK_ASSET], [CLICK_RECORD])).toEqual([]);
  });

  it('fails an asset with no source record and names the fix', () => {
    const findings = checkAssetSources([CLICK_ASSET], []);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe('CR-E7006');
    expect(findings[0]?.message).toContain('sound/sfx/click-soft.mp3');
    expect(findings[0]?.hint).toContain('asset_sources');
    expect(findings[0]?.hint).toContain('cutwright sound fetch');
  });

  it('fails a record that omits licence, author or credit for its licence', () => {
    const noLicence = checkAssetSources([CLICK_ASSET], [{ ...CLICK_RECORD, licence: undefined }]);
    expect(noLicence.map((item) => item.code)).toEqual(['CR-E7006']);
    expect(noLicence[0]?.message).toContain('licence');

    const byRecord: AssetSourceParams = {
      path: 'audio/music/bed.mp3',
      kind: 'music',
      licence: 'CC BY 4.0',
      url: 'https://example.org/bed',
    };
    const incomplete = checkAssetSources(
      [{ path: 'audio/music/bed.mp3', kind: 'music' }],
      [byRecord],
    );
    expect(incomplete.map((item) => item.code)).toEqual(['CR-E7006']);
    expect(incomplete[0]?.message).toContain('author');
    expect(incomplete[0]?.message).toContain('credit');
  });

  it('accepts an own-work record with no url, author or credit', () => {
    const ownRecord: AssetSourceParams = {
      path: 'audio/music/bed.mp3',
      kind: 'music',
      licence: 'own',
    };
    expect(
      checkAssetSources([{ path: 'audio/music/bed.mp3', kind: 'music' }], [ownRecord]),
    ).toEqual([]);
  });

  it('fails a licence the preset does not allow and names the allowed set', () => {
    const saRecord: AssetSourceParams = { ...CLICK_RECORD, licence: 'CC BY-SA 4.0' };
    const findings = checkAssetSources([CLICK_ASSET], [saRecord]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe('CR-E7007');
    expect(findings[0]?.message).toContain('by-sa');
    expect(findings[0]?.message).toContain('sound/sfx/click-soft.mp3');
    expect(findings[0]?.hint).toContain('cc0');
    expect(findings[0]?.hint).toContain('by');
    expect(findings[0]?.hint).toContain('own');
    // The fix must name the real mechanism (the allowedLicences the
    // check runs with), not a preset key that does not exist.
    expect(findings[0]?.hint).toContain('allowedLicences');
    expect(findings[0]?.hint).toContain('by-sa');
    expect(findings[0]?.hint).not.toContain('preset allowedLicences list');
  });

  it('honours a preset allowed-licence list, case-insensitively', () => {
    const saRecord: AssetSourceParams = { ...CLICK_RECORD, licence: 'CC BY-SA 4.0' };
    expect(checkAssetSources([CLICK_ASSET], [saRecord], ['CC0', 'BY-SA'])).toEqual([]);
    const strict = checkAssetSources([CLICK_ASSET], [CLICK_RECORD], ['by']);
    expect(strict.map((item) => item.code)).toEqual(['CR-E7007']);
  });

  it('matches a record by file stem when the asset path differs', () => {
    const stemRecord: AssetSourceParams = { ...CLICK_RECORD, path: 'click-soft' };
    expect(checkAssetSources([CLICK_ASSET], [stemRecord])).toEqual([]);
    expect(checkAssetSources([{ path: 'click-soft', kind: 'sfx' }], [CLICK_RECORD])).toEqual([]);
  });

  it('rejects a same-stem record of another kind (P6.10 fix round)', () => {
    // An own-work image record must not satisfy an SFX asset that
    // merely shares its stem: QA would pass a disallowed asset and
    // credits.txt would print the image author's credit.
    const imageRecord: AssetSourceParams = {
      path: 'click-soft',
      kind: 'image',
      licence: 'own',
    };
    const findings = checkAssetSources([CLICK_ASSET], [imageRecord]);
    expect(findings.map((item) => item.code)).toEqual(['CR-E7006']);
    expect(findings[0]?.data).toMatchObject({ reason: 'no-source-record' });
    expect(buildCreditsText([CLICK_ASSET], [imageRecord])).toBe('');
  });

  it('rejects an exact-path record of another kind (P6.10 fix round)', () => {
    const imageRecord: AssetSourceParams = { ...CLICK_RECORD, kind: 'image' };
    const findings = checkAssetSources([CLICK_ASSET], [imageRecord]);
    expect(findings.map((item) => item.code)).toEqual(['CR-E7006']);
  });

  it('rejects a same-filename record from another folder (P6.10 fix round)', () => {
    const otherFolderRecord: AssetSourceParams = {
      ...CLICK_RECORD,
      path: 'other-author/click-soft.mp3',
    };
    const findings = checkAssetSources([CLICK_ASSET], [otherFolderRecord]);
    expect(findings.map((item) => item.code)).toEqual(['CR-E7006']);
    expect(findings[0]?.data).toMatchObject({ reason: 'no-source-record' });
  });

  it('still matches a record that carries no kind (P6.10 fix round)', () => {
    const kindlessRecord: AssetSourceParams = { ...CLICK_RECORD, kind: undefined };
    expect(checkAssetSources([CLICK_ASSET], [kindlessRecord])).toEqual([]);
  });

  it('checks the same path once per kind, not once per path (P6.10 fix round)', () => {
    const findings = checkAssetSources(
      [
        { path: 'shared.mp3', kind: 'sfx' },
        { path: 'shared.mp3', kind: 'music' },
        { path: 'shared.mp3', kind: 'sfx' },
      ],
      [{ ...CLICK_RECORD, path: 'shared.mp3', kind: 'sfx' }],
    );
    expect(findings.map((item) => item.code)).toEqual(['CR-E7006']);
    expect(findings[0]?.data).toMatchObject({ kind: 'music', reason: 'no-source-record' });
  });

  it('reports every bad asset at once, sorted by path', () => {
    const findings = checkAssetSources(
      [
        { path: 'z-last.mp3', kind: 'music' },
        { path: 'a-first.mp3', kind: 'sfx' },
      ],
      [],
    );
    expect(findings.map((item) => item.code)).toEqual(['CR-E7006', 'CR-E7006']);
    expect(findings[0]?.message).toContain('a-first.mp3');
    expect(findings[1]?.message).toContain('z-last.mp3');
  });
});

describe('buildCreditsText', () => {
  it('writes one sorted credit line per matched record', () => {
    const musicRecord: AssetSourceParams = {
      path: 'audio/music/bed.mp3',
      kind: 'music',
      url: 'https://example.org/bed',
      author: 'Example Composer',
      licence: 'CC BY 4.0',
      credit: '"Bed" by Example Composer is licensed under CC BY 4.0.',
    };
    const text = buildCreditsText(
      [{ path: 'audio/music/bed.mp3', kind: 'music' }, CLICK_ASSET],
      [CLICK_RECORD, musicRecord],
    );
    expect(text).toBe(
      [
        'audio/music/bed.mp3 | "Bed" by Example Composer is licensed under CC BY 4.0. | source: https://example.org/bed',
        'sound/sfx/click-soft.mp3 | "Click Soft" by Kinoton is marked with CC0 1.0. | source: https://freesound.org/people/Kinoton/sounds/351256',
        '',
      ].join('\n'),
    );
  });

  it('credits own work without a source line and omits unmatched assets', () => {
    const text = buildCreditsText(
      [
        { path: 'audio/music/bed.mp3', kind: 'music' },
        { path: 'sound/sfx/missing.mp3', kind: 'sfx' },
      ],
      [{ path: 'audio/music/bed.mp3', kind: 'music', licence: 'own' }],
    );
    expect(text).toBe('audio/music/bed.mp3 | own work\n');
  });

  it('is empty when no asset has a record', () => {
    expect(buildCreditsText([CLICK_ASSET], [])).toBe('');
    expect(buildCreditsText([], [])).toBe('');
  });
});

describe('credits node kind', () => {
  it('declares the planned report port and light resources', () => {
    expect(creditsNode.kind).toBe('credits');
    expect(creditsNode.version).toBe('1');
    expect(creditsNode.inputs).toEqual({});
    expect(creditsNode.outputs).toEqual({ credits: 'report' });
    expect(creditsNode.deterministic).toBe(true);
    expect(creditsNode.resources).toEqual({ memoryMb: 128 });
    expect(CREDITS_MEMORY_MB).toBe(128);
  });

  it('re-exports the same values from the package index', () => {
    expect(indexCreditsNode).toBe(creditsNode);
    expect(indexCreateCreditsNode).toBe(createCreditsNode);
    expect(IndexCreditsParamsSchema).toBe(CreditsParamsSchema);
    expect(indexBuildCreditsText).toBe(buildCreditsText);
    expect(indexCheckAssetSources).toBe(checkAssetSources);
    expect(indexIsLicenceAllowed).toBe(isLicenceAllowed);
    expect(indexNormalizeLicence).toBe(normalizeLicence);
    expect(INDEX_CREDITS_MEMORY_MB).toBe(CREDITS_MEMORY_MB);
    expect(INDEX_DEFAULT_ALLOWED_LICENCES).toBe(DEFAULT_ALLOWED_LICENCES);
  });

  it('writes credits.txt with the fetched credit and stamps it', async () => {
    const params = CreditsParamsSchema.parse({ assets: [CLICK_ASSET], sources: [CLICK_RECORD] });
    const { context, findings } = await fakeContext(params);
    const assets = await creditsNode.execute(context);
    expect(findings).toEqual([]);
    const text = readFileSync(join(tempDirectory, 'tmp', 'credits.txt'), 'utf8');
    expect(text).toContain('"Click Soft" by Kinoton is marked with CC0 1.0.');
    expect(text).toContain('source: https://freesound.org/people/Kinoton/sounds/351256');
    expect(assets.credits.type).toBe('report');
    expect(assets.credits.path).toBe(join(tempDirectory, 'tmp', 'credits.txt'));
    expect(assets.credits.producedBy).toEqual({
      node: 'credits',
      kind: 'credits',
      kindVersion: '1',
      inputs: [],
    });
    expect(assets.credits.bytes).toBe(Buffer.byteLength(text));
  });

  it('fails QA for an asset with no record, with the fix in the hint', async () => {
    const params = CreditsParamsSchema.parse({ assets: [CLICK_ASSET] });
    const { context, findings } = await fakeContext(params);
    const error = await thrownError(creditsNode.execute(context));
    expect(error.finding.code).toBe('CR-E7006');
    expect(error.finding.hint).toContain('asset_sources');
    expect(findings.map((item) => item.code)).toContain('CR-E7006');
  });

  it('fails QA for a disallowed licence even when the record is complete', async () => {
    const params = CreditsParamsSchema.parse({
      assets: [CLICK_ASSET],
      sources: [{ ...CLICK_RECORD, licence: 'by-nc' }],
    });
    const { context } = await fakeContext(params);
    const error = await thrownError(creditsNode.execute(context));
    expect(error.finding.code).toBe('CR-E7007');
    expect(error.finding.message).toContain('by-nc');
  });

  it('writes an empty credits file when the edit uses no assets', async () => {
    const params = CreditsParamsSchema.parse({ assets: [] });
    const { context } = await fakeContext(params);
    const assets = await creditsNode.execute(context);
    expect(readFileSync(assets.credits.path, 'utf8')).toBe('');
  });

  it('never leaves a partial credits file behind on failure', async () => {
    const params = CreditsParamsSchema.parse({
      assets: [CLICK_ASSET],
      sources: [{ ...CLICK_RECORD, licence: 'by-nc' }],
    });
    const { context } = await fakeContext(params);
    writeFileSync(join(tempDirectory, 'tmp', 'credits.txt'), 'stale\n');
    await thrownError(creditsNode.execute(context));
    expect(readFileSync(join(tempDirectory, 'tmp', 'credits.txt'), 'utf8')).toBe('stale\n');
  });
});
