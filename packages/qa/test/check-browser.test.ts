import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-check-test-'));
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
      'contrast-highlight': CHECK_CONTRAST_CODE,
      'persian-order': CHECK_PERSIAN_ORDER_CODE,
      'caption-overlap': CHECK_CAPTION_OVERLAP_CODE,
      'missing-font': CHECK_MISSING_FONT_CODE,
      'wrapped-caption': '',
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
    expect(result.framesAudited).toBe(9);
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

  it('keeps a wrapped two-line caption clean and records its line positions', async () => {
    const file = join(FIXTURE_ROOT, 'wrapped-caption', 'index.html');
    const result = await auditHtmlPage(file, {
      executablePath,
      safeZones: resolveExportSafeZones(undefined),
      frame: 0,
    });
    expect(result.findings).toEqual([]);
    const browser = await openCheckBrowser({ executablePath, staticRoot: FIXTURE_ROOT });
    try {
      const page = await browser.openPage('wrapped-caption/index.html', 'wrapped-caption', {
        width: 1080,
        height: 1920,
      });
      try {
        const snapshot = await page.snapshotAt(0);
        const caption = snapshot.elements.find((element) =>
          element.selector.includes('caption-line'),
        );
        const lineTops = new Set((caption?.runs ?? []).map((run) => Math.round(run.lineY)));
        expect(lineTops.size).toBeGreaterThanOrEqual(2);
      } finally {
        await page.close();
      }
    } finally {
      await browser.close();
    }
  }, 120_000);

  it('reports one contrast finding for a nested caption highlight', async () => {
    const result = await auditHtmlPage(join(FIXTURE_ROOT, 'contrast-highlight', 'index.html'), {
      executablePath,
      safeZones: resolveExportSafeZones(undefined),
      frame: 0,
    });
    const contrast = result.findings.filter((finding) => finding.code === CHECK_CONTRAST_CODE);
    expect(contrast).toHaveLength(1);
    expect(String(contrast[0]?.location?.selector)).toContain('caption-highlight');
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

  it('cleans up the browser child, static server and profile when the DevTools socket fails', async () => {
    const dir = scratchDir();
    const pidFile = join(dir, 'pid.txt');
    const profileFile = join(dir, 'profile.txt');
    const fakeChrome = join(dir, 'fake-chrome.mjs');
    writeFileSync(
      fakeChrome,
      `#!${process.execPath}\n` +
        `import { writeFileSync } from 'node:fs';\n` +
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
        `const profileArg = process.argv.find((arg) => arg.startsWith('--user-data-dir='));\n` +
        `writeFileSync(${JSON.stringify(profileFile)}, profileArg.slice('--user-data-dir='.length));\n` +
        `console.error('DevTools listening on ws://127.0.0.1:1/devtools/browser/dead');\n` +
        `setInterval(() => {}, 1000);\n`,
      { mode: 0o755 },
    );
    const profilesBefore = readdirSync(tmpdir()).filter((name) =>
      name.startsWith('cutwright-check-profile-'),
    );
    await expect(
      openCheckBrowser({
        executablePath: fakeChrome,
        staticRoot: FIXTURE_ROOT,
        timeoutMs: 5000,
      }),
    ).rejects.toMatchObject({ finding: { code: CHECK_BROWSER_FAILED_CODE } });
    const pid = Number(readFileSync(pidFile, 'utf8'));
    const deadline = Date.now() + 3000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
        await new Promise((resolveWait) => setTimeout(resolveWait, 25));
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
    const profileDir = readFileSync(profileFile, 'utf8');
    expect(existsSync(profileDir)).toBe(false);
    const profilesAfter = readdirSync(tmpdir()).filter((name) =>
      name.startsWith('cutwright-check-profile-'),
    );
    expect(profilesAfter.length).toBeLessThanOrEqual(profilesBefore.length);
  }, 30_000);

  it('cleans up the browser child, static server and profile when the DevTools socket URL is invalid', async () => {
    const dir = scratchDir();
    const pidFile = join(dir, 'pid-invalid-url.txt');
    const profileFile = join(dir, 'profile-invalid-url.txt');
    const fakeChrome = join(dir, 'fake-chrome-invalid-url.mjs');
    writeFileSync(
      fakeChrome,
      `#!${process.execPath}\n` +
        `import { writeFileSync } from 'node:fs';\n` +
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
        `const profileArg = process.argv.find((arg) => arg.startsWith('--user-data-dir='));\n` +
        `writeFileSync(${JSON.stringify(profileFile)}, profileArg.slice('--user-data-dir='.length));\n` +
        `console.error('DevTools listening on ws://127.0.0.1:99999/devtools/browser/dead');\n` +
        `setInterval(() => {}, 1000);\n` +
        `setTimeout(() => process.exit(0), 15000);\n`,
      { mode: 0o755 },
    );
    const profilesBefore = readdirSync(tmpdir()).filter((name) =>
      name.startsWith('cutwright-check-profile-'),
    );
    await expect(
      openCheckBrowser({
        executablePath: fakeChrome,
        staticRoot: FIXTURE_ROOT,
        timeoutMs: 5000,
      }),
    ).rejects.toMatchObject({ finding: { code: CHECK_BROWSER_FAILED_CODE } });
    const pid = Number(readFileSync(pidFile, 'utf8'));
    const deadline = Date.now() + 3000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
        await new Promise((resolveWait) => setTimeout(resolveWait, 25));
      } catch {
        alive = false;
        break;
      }
    }
    // A leaked child must not outlive this test run on a red run.
    if (alive) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // The fake browser already exited on its own timer.
      }
    }
    expect(alive).toBe(false);
    const profileDir = readFileSync(profileFile, 'utf8');
    expect(existsSync(profileDir)).toBe(false);
    const profilesAfter = readdirSync(tmpdir()).filter((name) =>
      name.startsWith('cutwright-check-profile-'),
    );
    expect(profilesAfter.length).toBeLessThanOrEqual(profilesBefore.length);
  }, 30_000);

  it('removes the temp profile when the static server cannot start', async () => {
    const dir = scratchDir();
    const profilesBefore = readdirSync(tmpdir()).filter((name) =>
      name.startsWith('cutwright-check-profile-'),
    );
    await expect(
      openCheckBrowser({
        executablePath,
        staticRoot: dir,
        runtimeScriptPath: dir,
      }),
    ).rejects.toThrow();
    const profilesAfter = readdirSync(tmpdir()).filter((name) =>
      name.startsWith('cutwright-check-profile-'),
    );
    expect(profilesAfter.length).toBeLessThanOrEqual(profilesBefore.length);
  }, 30_000);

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
