import { REEL_SAFE_AREA } from '../cue-qa.js';
import type { CheckRect, ExportSafeZone } from './types.js';

/**
 * Export safe zones for the `cutroom check` browser audits (task
 * P7.01, feature F-53). The preset table lives here until P6.05's
 * `presets/base/exports.yaml` owns the delivery presets; the reel
 * numbers come from the Studio cue QA default already shared by
 * `@cutroom/qa` (`REEL_SAFE_AREA`), and the other presets keep the
 * same side margin and the platform's top bar and bottom caption band.
 */

/** Nine-by-sixteen delivery size shared by the vertical presets. */
const VERTICAL_SIZE = { width: 1080, height: 1920 } as const;

/** Story safe zone keeps the reel sides and moves the top edge down slightly. */
const STORY_SAFE_ZONE: CheckRect = Object.freeze({
  x: 60,
  y: 220,
  width: 960,
  height: 1400,
});

/** Reel safe zone shared with cue QA on the vertical delivery size. */
const REEL_ZONE: ExportSafeZone = Object.freeze({
  preset: 'reel',
  ...VERTICAL_SIZE,
  safe: REEL_SAFE_AREA,
});

/**
 * Built-in export preset safe zones, keyed by preset name. Values are
 * frozen so a caller cannot mutate the shared table.
 */
export const EXPORT_SAFE_ZONES: Readonly<Record<string, ExportSafeZone>> = Object.freeze({
  reel: REEL_ZONE,
  story: Object.freeze({ preset: 'story', ...VERTICAL_SIZE, safe: STORY_SAFE_ZONE }),
  shorts: Object.freeze({ preset: 'shorts', ...VERTICAL_SIZE, safe: REEL_SAFE_AREA }),
  feed45: Object.freeze({
    preset: 'feed45',
    width: 1080,
    height: 1350,
    safe: { x: 60, y: 120, width: 960, height: 1080 },
  }),
  square: Object.freeze({
    preset: 'square',
    width: 1080,
    height: 1080,
    safe: { x: 60, y: 90, width: 960, height: 900 },
  }),
  wide: Object.freeze({
    preset: 'wide',
    width: 1920,
    height: 1080,
    safe: { x: 96, y: 54, width: 1728, height: 972 },
  }),
  youtube: Object.freeze({
    preset: 'youtube',
    width: 1920,
    height: 1080,
    safe: { x: 96, y: 54, width: 1728, height: 972 },
  }),
});

/**
 * Resolves one export preset to its safe zone, falling back to the
 * reel preset for names outside the built-in table so a workspace's
 * custom export name still gets the base vertical safe area instead
 * of skipping the check.
 *
 * @param presetName - Export preset name.
 * @returns The matching safe zone, or the reel safe zone.
 */
export function safeZoneForPreset(presetName: string): ExportSafeZone {
  return EXPORT_SAFE_ZONES[presetName] ?? REEL_ZONE;
}

/** One export entry as written in `edit.yaml`: a name or an object naming a preset. */
export type ExportEntryLike = string | { readonly preset?: string };

/**
 * Resolves the safe zones a check must enforce from an edit's
 * `export` list. An absent or empty list audits the reel preset, so a
 * clean edit with no explicit export still gets the default vertical
 * safe zone. Duplicate names collapse, keeping the first occurrence
 * so findings never repeat for one preset.
 *
 * @param exportEntries - Export entries from the edit spec.
 * @returns One safe zone per distinct export preset, in edit order.
 */
export function resolveExportSafeZones(
  exportEntries: readonly ExportEntryLike[] | undefined,
): ExportSafeZone[] {
  const names: string[] = [];
  for (const entry of exportEntries ?? []) {
    const name = typeof entry === 'string' ? entry : entry.preset;
    if (typeof name === 'string' && name !== '' && !names.includes(name)) {
      names.push(name);
    }
  }
  const effectiveNames = names.length > 0 ? names : ['reel'];
  return effectiveNames.map((name) => safeZoneForPreset(name));
}

/**
 * Scales an export preset safe zone from its delivery pixel space into
 * one audited page's snapshot pixel space, so page elements and the
 * framing safe-zone fill guard compare against the same coordinates.
 *
 * @param zone - Export safe zone in output pixels.
 * @param width - Snapshot composition width in pixels.
 * @param height - Snapshot composition height in pixels.
 * @returns The safe rectangle in snapshot pixels.
 */
export function safeZoneInSnapshotSpace(
  zone: ExportSafeZone,
  width: number,
  height: number,
): CheckRect {
  const scaleX = zone.width > 0 ? width / zone.width : 1;
  const scaleY = zone.height > 0 ? height / zone.height : 1;
  return {
    x: zone.safe.x * scaleX,
    y: zone.safe.y * scaleY,
    width: zone.safe.width * scaleX,
    height: zone.safe.height * scaleY,
  };
}

/**
 * Tests whether one rectangle fits completely inside a safe zone, with
 * a one pixel tolerance so sub-pixel browser layout rounding does not
 * turn a flush edge into a false finding.
 *
 * @param rect - Element box in page pixels.
 * @param safe - Safe zone rectangle in the same pixel space.
 * @returns True when the box fits inside the safe zone.
 */
export function rectInsideSafeZone(rect: CheckRect, safe: CheckRect): boolean {
  const tolerance = 1;
  return (
    rect.x >= safe.x - tolerance &&
    rect.y >= safe.y - tolerance &&
    rect.x + rect.width <= safe.x + safe.width + tolerance &&
    rect.y + rect.height <= safe.y + safe.height + tolerance
  );
}
