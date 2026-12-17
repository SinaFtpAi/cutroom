import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { BlockManifestSchema } from '@cutwright/schema';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * Contract test for the built-in story caption block manifest (task
 * P3.06): `blocks/captions/story/block.yaml` must validate against
 * `BlockManifestSchema`, and the composition it names must be the
 * HyperFrames page that reads its variables natively (task P5.14)
 * and mounts its lines in an rtl container.
 */

/**
 * Absolute URL of the story caption block folder at the repository root.
 */
const BLOCK_DIR = new URL('../../../blocks/captions/story/', import.meta.url);

/**
 * Reads one text file from the story caption block folder.
 *
 * @param fileName - File inside the block folder.
 * @returns The file content.
 */
function readBlockFile(fileName: string): string {
  return readFileSync(new URL(fileName, BLOCK_DIR), 'utf8');
}

/**
 * Tests for `blocks/captions/story/block.yaml` and its composition.
 */
describe('story caption block manifest', () => {
  it('validates against BlockManifestSchema', () => {
    const raw: unknown = parse(readBlockFile('block.yaml'));
    const manifest = BlockManifestSchema.parse(raw);
    expect(manifest.name).toBe('captions/story');
    expect(manifest.layer).toEqual(['full']);
    expect(manifest.composition).toBe('index.html');
    expect(manifest.duration.default).toBe('until_segment_end');
    expect(manifest.variables.map((variable) => variable.id)).toEqual(['lines_html']);
    expect(manifest.variables[0]?.type).toBe('string');
  });

  it('ships the composition and stylesheet the manifest names', () => {
    expect(existsSync(new URL('index.html', BLOCK_DIR))).toBe(true);
    expect(existsSync(new URL('style.css', BLOCK_DIR))).toBe(true);
    const indexHtml = readBlockFile('index.html');
    expect(indexHtml).toContain('href="style.css"');
    expect(indexHtml).toContain('data-composition-id="captions-story"');
    expect(indexHtml).toContain('data-no-timeline');
  });

  it('loads its own pinned Vazirmatn ExtraBold block-relative', () => {
    // A server-root font path breaks the HyperFrames preview and fails
    // blocks lint, so the block carries the pinned file beside it.
    const styleCss = readBlockFile('style.css');
    expect(styleCss).toContain("url('assets/fonts/Vazirmatn-ExtraBold.ttf')");
    expect(styleCss).not.toContain("url('/assets/");
    const pins = JSON.parse(
      readFileSync(new URL('../../../scripts/fonts.json', import.meta.url), 'utf8'),
    ) as { files: { file: string; sha256: string }[] };
    const pinned = pins.files.find((entry) => entry.file === 'Vazirmatn-ExtraBold.ttf');
    expect(pinned).toBeDefined();
    const fontBytes = readFileSync(new URL('assets/fonts/Vazirmatn-ExtraBold.ttf', BLOCK_DIR));
    expect(createHash('sha256').update(fontBytes).digest('hex')).toBe(pinned?.sha256);
    expect(existsSync(new URL('assets/fonts/OFL.txt', BLOCK_DIR))).toBe(true);
  });

  it('mounts rtl caption lines and reads native HyperFrames variables', () => {
    // Task P5.14: lines_html arrives through the host mount's
    // data-variable-values and is read back with getVariables(); the
    // removed Cutwright vars path must not appear anywhere in the block.
    const indexHtml = readBlockFile('index.html');
    expect(indexHtml).toContain('id="caption-root"');
    expect(indexHtml).toContain('dir="rtl"');
    expect(indexHtml).toContain('getVariables');
    expect(indexHtml).toContain('lines_html');
    expect(indexHtml).not.toContain('__CUTWRIGHT__.vars');
  });

  it('styles caption lines, bdi runs and highlight tones', () => {
    const styleCss = readBlockFile('style.css');
    expect(styleCss).toContain('.caption-line');
    expect(styleCss).toContain('@font-face');
    expect(styleCss).toContain('Vazirmatn');
    expect(styleCss).toContain("[data-tone='blue']");
  });

  it('styles the lines_html wrapper as a centred caption stack', () => {
    // captionLinesToHtml wraps the lines in span.caption-lines; without a
    // flex stack on the wrapper itself the host gap and per-line centring
    // never reach the lines the shipped mount script inserts.
    const styleCss = readBlockFile('style.css');
    expect(styleCss).toMatch(/\.caption-lines\s*\{[^}]*display:\s*flex/);
    expect(styleCss).toMatch(/\.caption-lines\s*\{[^}]*align-items:\s*center/);
    expect(styleCss).toMatch(/\.caption-lines\s*\{[^}]*gap:\s*10px/);
  });
});
