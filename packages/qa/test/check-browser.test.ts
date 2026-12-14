import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CHECK_BLACK_EDGE_CODE,
  CHECK_BROWSER_FAILED_CODE,
  CHECK_CAPTION_OVERLAP_CODE,
  CHECK_CONTRAST_CODE,
  CHECK_MISSING_FONT_CODE,
  CHECK_PERSIAN_ORDER_CODE,
  CHECK_SAFE_ZONE_CODE,
  CHECK_TEXT_OVERFLOW_CODE,
  auditHtmlPage,
  openCheckBrowser,
  resolveChromeExecutable,
  resolveExportSafeZones,
  runPageAudits,
} from '../src/index.js';

/** Repository root, three folders above `packages/qa/test/`. */
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
/** Faulty fixture root. */
const FIXTURE_ROOT = join(repoRoot, 'tests', 'fixtures', 'faulty');
/** Scratch folders created by one test. */
const scratch: string[] = [];

afterAll(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Creates one scratch folder removed after the suite.
 *
 * @returns Absolute folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutroom-check-test-'));
  scratch.push(dir);
  return dir;
}

describe('check browser audits', () => {
  let executablePath: string;

  beforeAll(() => {
    const resolved = resolveChromeExecutable(process.env);
    if (resolved === undefined) {
      throw new Error('no Chrome was found for the check browser tests');
    }
    executablePath = resolved;
  });

  it('catches every faulty fixture with its code and passes the clean page', async () => {
    const expected: Readonly<Record<string, string>> = {
      'text-overflow': CHECK_TEXT_OVERFLOW_CODE,
      'safe-zone': CHECK_SAFE_ZONE_CODE,
      contrast: CHECK_CONTRAST_CODE,
      'persian-order': CHECK_PERSIAN_ORDER_CODE,
      'caption-overlap': CHECK_CAPTION_OVERLAP_CODE,
      'missing-font': CHECK_MISSING_FONT_CODE,
      clean: '',
    };
    const result = await runPageAudits({
      executablePath,
      staticRoot: FIXTURE_ROOT,
      pages: Object.keys(expected).map((label) => ({
        relativePath: `${label}/index.html`,
        label,
        width: 1080,
        height: 1920,
        frames: [0],
      })),
      safeZones: resolveExportSafeZones(undefined),
    });
    expect(result.framesAudited).toBe(7);
    for (const [page, code] of Object.entries(expected)) {
      const codes = result.findings
        .filter((finding) => finding.data?.page === page)
        .map((finding) => finding.code);
      if (code === '') {
        expect(codes, page).toEqual([]);
      } else {
        expect(codes, page).toContain(code);
      }
    }
  }, 120_000);

  it('writes a snapshot still and carries its path on the finding', async () => {
    const snapshotDir = scratchDir();
    const result = await auditHtmlPage(join(FIXTURE_ROOT, 'contrast', 'index.html'), {
      executablePath,
      safeZones: resolveExportSafeZones(undefined),
      snapshotDir,
      frame: 0,
      label: 'contrast',
    });
    const contrast = result.findings.find((finding) => finding.code === CHECK_CONTRAST_CODE);
    expect(contrast?.location?.frame).toBe(0);
    expect(contrast?.location?.selector).toBeTruthy();
    expect(typeof contrast?.data?.still).toBe('string');
    expect(existsSync(String(contrast?.data?.still))).toBe(true);
    expect(result.stills).toHaveLength(1);
  }, 120_000);

  it('refuses a missing browser executable with the browser finding code', async () => {
    await expect(
      openCheckBrowser({
        executablePath: join(scratchDir(), 'missing-chrome'),
        staticRoot: FIXTURE_ROOT,
      }),
    ).rejects.toMatchObject({
      finding: { code: CHECK_BROWSER_FAILED_CODE },
    });
    expect(CHECK_BLACK_EDGE_CODE).toBe('CR-E7601');
  });

  it('skips elements hidden by an ancestor opacity or visibility', async () => {
    const dir = scratchDir();
    const file = join(dir, 'hidden.html');
    writeFileSync(
      file,
      [
        '<!doctype html>',
        '<html><head><style>',
        'html, body { margin: 0; width: 1080px; height: 1920px; background: #000; }',
        '.box { position: absolute; left: 0; top: 0; width: 40px; height: 20px; overflow: hidden; white-space: nowrap; color: #fff; background: #000; font: 20px sans-serif; }',
        '.hidden { opacity: 0; }',
        '</style></head><body>',
        '<div class="hidden"><div class="box">This hidden box would overflow</div></div>',
        '</body></html>',
      ].join('\n'),
      'utf8',
    );
    const result = await auditHtmlPage(file, {
      executablePath,
      safeZones: resolveExportSafeZones(undefined),
      frame: 0,
    });
    expect(result.findings).toEqual([]);
  }, 120_000);
});
