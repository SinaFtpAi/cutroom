import { findMissingKeys } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';

/**
 * Message catalogue of the takes station (task P10.06): every
 * user-visible string of the picks port comes from here in English
 * and Persian, so a key missing in either language fails the parity
 * test in `test/takes.test.ts`. Like the player and timeline
 * catalogues this lives beside its component under the task's Files
 * scope; folding it into the shell catalogue is one move at
 * integration time. Persian copy follows constitution C8: correct
 * ZWNJ and no em dash or en dash in user-visible text.
 */

/**
 * The English takes catalogue. Its keys are the
 * {@link TakesMessageKey} union.
 */
export const takesEnglishMessages = {
  'takes.title': 'Takes',
  'takes.line': 'Line {id}',
  'takes.optional': 'Optional',
  'takes.agentPick': "Agent's pick",
  'takes.takeNumber': 'Take {number}',
  'takes.useTake': 'Use this take',
  'takes.currentTake': 'Current take',
  'takes.changed': 'Changed',
  'takes.noTakes': 'No take found for this line.',
  'takes.noteLabel': 'Note for this line',
  'takes.noteAdd': 'Add note',
  'takes.noteSaveFailedTitle': 'That did not work.',
  'takes.noteSaveFailedHint': 'Your note was not saved. Check the connection and try again.',
  'takes.changeFailedTitle': 'That take was not changed.',
  'takes.changeFailedHint': 'Your take choice was not saved. Check the connection and try again.',
} as const;

/**
 * One takes message key: a key of the English catalogue.
 */
export type TakesMessageKey = keyof typeof takesEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const takesPersianMessages: Record<TakesMessageKey, string> = {
  'takes.title': 'برداشت‌ها',
  'takes.line': 'خط {id}',
  'takes.optional': 'اختیاری',
  'takes.agentPick': 'پیشنهاد عامل',
  'takes.takeNumber': 'برداشت {number}',
  'takes.useTake': 'استفاده از این برداشت',
  'takes.currentTake': 'برداشت فعلی',
  'takes.changed': 'تغییر کرده',
  'takes.noTakes': 'برای این خط برداشتی پیدا نشد.',
  'takes.noteLabel': 'یادداشت برای این خط',
  'takes.noteAdd': 'افزودن یادداشت',
  'takes.noteSaveFailedTitle': 'انجام نشد.',
  'takes.noteSaveFailedHint': 'یادداشت شما ذخیره نشد. اتصال را بررسی کنید و دوباره تلاش کنید.',
  'takes.changeFailedTitle': 'این برداشت تغییر نکرد.',
  'takes.changeFailedHint': 'انتخاب برداشت شما ذخیره نشد. اتصال را بررسی کنید و دوباره تلاش کنید.',
};

/**
 * Both takes catalogues by language.
 */
export const takesCatalogues: Record<AppLanguage, Record<TakesMessageKey, string>> = {
  en: takesEnglishMessages,
  fa: takesPersianMessages,
};

/**
 * The keys present in one takes catalogue but missing in another,
 * sorted, reusing the shell catalogue rule.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingTakesKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The takes catalogue text for one key in one language, with
 * `{slot}` placeholders filled from `slots` (a missing slot stays
 * visible as written, so a forgotten value is obvious in review).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateTakes(
  language: AppLanguage,
  key: TakesMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = takesCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(/\{\w+\}/gu, (placeholder) => {
    const name = placeholder.slice(1, -1);
    return slots[name] ?? placeholder;
  });
}
