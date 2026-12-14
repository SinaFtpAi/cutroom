import { describe, expect, it } from 'vitest';

import { catalogues as shellCatalogues } from '../src/i18n/messages.js';
import { playerCatalogues } from '../src/player/messages.js';
import { progressCatalogues } from '../src/progress/messages.js';
import { queueCatalogues } from '../src/queue/messages.js';
import { stationCatalogues } from '../src/station/messages.js';
import { captionsCatalogues } from '../src/stations/captions/messages.js';
import { graphicsSoundCatalogues } from '../src/stations/graphics-sound/messages.js';
import { lookCatalogues } from '../src/stations/look/messages.js';
import { roughCutCatalogues } from '../src/stations/rough-cut/messages.js';
import { scriptCatalogues } from '../src/stations/script/messages.js';
import { takesCatalogues } from '../src/stations/takes/messages.js';
import { defaultTheme } from '../src/theme/theme.js';
import { timelineCatalogues } from '../src/timeline/messages.js';

/**
 * Phone, accessibility and polish checks (task P10.10): the default
 * theme keeps WCAG AA contrast, every catalogue avoids banned dashes
 * and Arabic letter forms, and the Persian copy uses the design
 * spec's standard action labels.
 */

/** Every message catalogue by module name, English and Persian. */
const ALL_CATALOGUES = [
  ['shell', shellCatalogues],
  ['station', stationCatalogues],
  ['player', playerCatalogues],
  ['timeline', timelineCatalogues],
  ['progress', progressCatalogues],
  ['queue', queueCatalogues],
  ['captions', captionsCatalogues],
  ['graphics-sound', graphicsSoundCatalogues],
  ['look', lookCatalogues],
  ['rough-cut', roughCutCatalogues],
  ['script', scriptCatalogues],
  ['takes', takesCatalogues],
] as const;

/**
 * The WCAG relative luminance of a hex colour.
 *
 * @param hex - `#rrggbb`.
 * @returns The relative luminance between 0 and 1.
 */
function luminance(hex: string): number {
  const channels = [1, 3, 5].map((index) => {
    const channel = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const [red = 0, green = 0, blue = 0] = channels;
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/**
 * The WCAG contrast ratio between two hex colours.
 *
 * @param first - One `#rrggbb` colour.
 * @param second - The other `#rrggbb` colour.
 * @returns The contrast ratio from 1 to 21.
 */
function contrastRatio(first: string, second: string): number {
  const lighter = Math.max(luminance(first), luminance(second));
  const darker = Math.min(luminance(first), luminance(second));
  return (lighter + 0.05) / (darker + 0.05);
}

describe('default theme contrast (design spec section 2.1)', () => {
  it('uses the P10.00 neutral token values', () => {
    expect(defaultTheme.tokens).toMatchObject({
      background: '#f7f8fa',
      surface: '#ffffff',
      text: '#171a20',
      muted: '#525c6b',
      primary: '#2456c8',
      onPrimary: '#ffffff',
      border: '#d5dbe4',
      danger: '#b3261e',
    });
  });

  it('keeps every text pair at WCAG AA 4.5:1 or better', () => {
    const { tokens } = defaultTheme;
    const pairs: [string, string, string][] = [
      ['text on background', tokens.text, tokens.background],
      ['text on surface', tokens.text, tokens.surface],
      ['muted on background', tokens.muted, tokens.background],
      ['muted on surface', tokens.muted, tokens.surface],
      ['primary on background', tokens.primary, tokens.background],
      ['onPrimary on primary', tokens.onPrimary, tokens.primary],
      ['danger on background', tokens.danger, tokens.background],
      ['danger on surface', tokens.danger, tokens.surface],
    ];
    for (const [label, foreground, background] of pairs) {
      expect(contrastRatio(foreground, background), label).toBeGreaterThanOrEqual(4.5);
    }
    // The focus ring and active control boundaries use the primary
    // token on the page canvas and need 3:1 (design spec section 2.1).
    expect(contrastRatio(tokens.primary, tokens.background)).toBeGreaterThanOrEqual(3);
  });
});

describe('catalogue copy review (persian-writing, design spec section 3)', () => {
  it('uses no em dash or en dash and no Arabic yeh or kaf in any language', () => {
    for (const [moduleName, catalogues] of ALL_CATALOGUES) {
      for (const language of ['en', 'fa'] as const) {
        for (const [key, text] of Object.entries(catalogues[language])) {
          expect(text, `${moduleName} ${language} ${key} dash`).not.toMatch(/[—–]/u);
          expect(text, `${moduleName} ${language} ${key} Arabic letter`).not.toMatch(/[يك]/u);
        }
      }
    }
  });

  it('uses Persian punctuation and no ASCII comma, semicolon or question mark in Persian copy', () => {
    for (const [moduleName, catalogues] of ALL_CATALOGUES) {
      for (const [key, text] of Object.entries(catalogues.fa)) {
        expect(text, `${moduleName} fa ${key}`).not.toMatch(/[,;?]/u);
      }
    }
  });

  it('uses the standard Persian labels for save, retry and cancel', () => {
    expect(shellCatalogues.fa['common.retry']).toBe('تلاش مجدد');
    expect(shellCatalogues.fa['projects.save']).toBe('ذخیره تغییرات');
    expect(scriptCatalogues.fa['script.editor.retry']).toBe('تلاش مجدد');
    expect(scriptCatalogues.fa['script.editor.save']).toBe('ذخیره تغییرات');
    expect(stationCatalogues.fa['station.cancel']).toBe('انصراف');
    expect(captionsCatalogues.fa['captions.save']).toBe('ذخیره تغییرات');
    expect(captionsCatalogues.fa['captions.cancel']).toBe('انصراف');
  });
});
