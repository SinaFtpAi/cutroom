import { findMissingKeys } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';

/**
 * Message catalogue of the look station (task P10.08, split b):
 * every user-visible string of the stills strip and the grade
 * toggle comes from here in English and Persian, so a key missing
 * in either language fails the parity test in
 * `test/stations.test.ts`. Like the player catalogue this lives
 * beside its component under the task's Files scope; folding it
 * into the shell catalogue is one move at integration time.
 * Persian copy follows constitution C8: correct ZWNJ and no em
 * dash or en dash.
 */

/**
 * The English look catalogue. Its keys are the {@link LookMessageKey}
 * union.
 */
export const lookEnglishMessages = {
  'look.title': 'Look',
  'look.stillsTitle': 'Stills at cuts',
  'look.before': 'Before grade',
  'look.after': 'After grade',
  'look.stillFrame': 'Frame {frame}',
  'look.gradePreview': 'Grade preview',
  'look.noStills': 'No stills yet.',
} as const;

/**
 * One look message key: a key of the English catalogue.
 */
export type LookMessageKey = keyof typeof lookEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const lookPersianMessages: Record<LookMessageKey, string> = {
  'look.title': 'ظاهر',
  'look.stillsTitle': 'تصویرهای ثابت در برش‌ها',
  'look.before': 'پیش از درجه‌بندی',
  'look.after': 'پس از درجه‌بندی',
  'look.stillFrame': 'فریم {frame}',
  'look.gradePreview': 'پیش‌نمایش درجه',
  'look.noStills': 'هنوز تصویر ثابتی نیست.',
};

/**
 * Both look catalogues by language.
 */
export const lookCatalogues: Record<AppLanguage, Record<LookMessageKey, string>> = {
  en: lookEnglishMessages,
  fa: lookPersianMessages,
};

/**
 * The keys present in one look catalogue but missing in another,
 * sorted, reusing the shell catalogue rule.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingLookKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The look catalogue text for one key in one language, with
 * `{slot}` placeholders filled from `slots` (a missing slot stays
 * visible as written, so a forgotten value is obvious in review).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateLook(
  language: AppLanguage,
  key: LookMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = lookCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(/\{\w+\}/gu, (placeholder) => {
    const name = placeholder.slice(1, -1);
    return slots[name] ?? placeholder;
  });
}
