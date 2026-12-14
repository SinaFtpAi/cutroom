import { findMissingKeys } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';

/**
 * Message catalogue of the rough-cut station (task P10.08, split a):
 * every user-visible string of the strip and the cut nudge controls
 * comes from here in English and Persian, so a key missing in
 * either language fails the parity test in `test/stations.test.ts`.
 * Like the player and station catalogues this lives beside its
 * component under the task's Files scope; folding it into the shell
 * catalogue is one move at integration time. Persian copy follows
 * constitution C8: correct ZWNJ and no em dash or en dash.
 */

/**
 * The English rough-cut catalogue. Its keys are the
 * {@link RoughCutMessageKey} union.
 */
export const roughCutEnglishMessages = {
  'roughCut.title': 'Rough cut',
  'roughCut.segmentsTitle': 'Segments',
  'roughCut.shotsTitle': 'Shots',
  'roughCut.cutsTitle': 'Cut points',
  'roughCut.nudgeBack': 'Back 1 frame',
  'roughCut.nudgeForward': 'Forward 1 frame',
  'roughCut.nudgeBack10': 'Back 10 frames',
  'roughCut.nudgeForward10': 'Forward 10 frames',
  'roughCut.cutFrame': 'Frame {frame} cut point',
  'roughCut.changed': 'Changed',
  'roughCut.noShots': 'No shots yet.',
  'roughCut.nudgeFailedTitle': 'That nudge did not work.',
} as const;

/**
 * One rough-cut message key: a key of the English catalogue.
 */
export type RoughCutMessageKey = keyof typeof roughCutEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const roughCutPersianMessages: Record<RoughCutMessageKey, string> = {
  'roughCut.title': 'برش اولیه',
  'roughCut.segmentsTitle': 'بخش‌ها',
  'roughCut.shotsTitle': 'نماها',
  'roughCut.cutsTitle': 'نقطه‌های برش',
  'roughCut.nudgeBack': 'یک فریم عقب',
  'roughCut.nudgeForward': 'یک فریم جلو',
  'roughCut.nudgeBack10': '۱۰ فریم عقب',
  'roughCut.nudgeForward10': '۱۰ فریم جلو',
  'roughCut.cutFrame': 'برش روی فریم {frame}',
  'roughCut.changed': 'تغییر کرده',
  'roughCut.noShots': 'هنوز نمایی نیست.',
  'roughCut.nudgeFailedTitle': 'آن جابه‌جایی انجام نشد.',
};

/**
 * Both rough-cut catalogues by language.
 */
export const roughCutCatalogues: Record<AppLanguage, Record<RoughCutMessageKey, string>> = {
  en: roughCutEnglishMessages,
  fa: roughCutPersianMessages,
};

/**
 * The keys present in one rough-cut catalogue but missing in
 * another, sorted, reusing the shell catalogue rule.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingRoughCutKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The rough-cut catalogue text for one key in one language, with
 * `{slot}` placeholders filled from `slots` (a missing slot stays
 * visible as written, so a forgotten value is obvious in review).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateRoughCut(
  language: AppLanguage,
  key: RoughCutMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = roughCutCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(/\{\w+\}/gu, (placeholder) => {
    const name = placeholder.slice(1, -1);
    return slots[name] ?? placeholder;
  });
}
