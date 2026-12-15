import { findMissingKeys } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

/**
 * Message catalogue of the creator pages (task P10.14): every
 * user-visible string of the creators list and one creator's profile
 * and formats comes from here in English and Persian, so a key missing
 * in either language fails the parity test in `test/creators.test.ts`.
 * Like the formats catalogue this lives beside its pages under the
 * task's Files scope; folding it into the shell catalogues is one move
 * at integration time. Persian copy follows constitution C8: correct
 * ZWNJ and no em dash or en dash.
 */

/**
 * The English creators catalogue. Its keys are the
 * {@link CreatorsMessageKey} union.
 */
export const creatorsEnglishMessages = {
  'creators.title': 'Creators',
  'creators.subtitle': 'Creator pages hold the profile and its formats.',
  'creators.emptyTitle': 'There are no creators yet.',
  'creators.loadFailedTitle': 'The creators could not be loaded.',
  'creators.creatorLoadFailedTitle': 'The creator could not be loaded.',
  'creators.notFoundTitle': 'This creator was not found.',
  'creators.openFormats': 'Open formats',
  'creators.backToCreators': 'All creators',
  'creators.formatCountOne': '{count} format',
  'creators.formatCountMany': '{count} formats',
  'creators.profileTitle': 'Profile',
  'creators.profileEmpty': 'No profile text yet.',
  'creators.formatsTitle': 'Formats',
  'creators.formatsEmpty': 'No formats for this creator yet.',
  'creators.openFormat': 'Open format',
} as const;

/**
 * One creators message key: a key of the English catalogue.
 */
export type CreatorsMessageKey = keyof typeof creatorsEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const creatorsPersianMessages: Record<CreatorsMessageKey, string> = {
  'creators.title': 'سازندگان',
  'creators.subtitle': 'صفحه‌ی هر سازنده پروفایل و قالب‌های او را نگه می‌دارد.',
  'creators.emptyTitle': 'هنوز سازنده‌ای نیست.',
  'creators.loadFailedTitle': 'بارگذاری سازندگان ممکن نشد.',
  'creators.creatorLoadFailedTitle': 'بارگذاری سازنده ممکن نشد.',
  'creators.notFoundTitle': 'این سازنده پیدا نشد.',
  'creators.openFormats': 'باز کردن قالب‌ها',
  'creators.backToCreators': 'همه‌ی سازندگان',
  'creators.formatCountOne': '{count} قالب',
  'creators.formatCountMany': '{count} قالب',
  'creators.profileTitle': 'پروفایل',
  'creators.profileEmpty': 'هنوز متن پروفایلی نیست.',
  'creators.formatsTitle': 'قالب‌ها',
  'creators.formatsEmpty': 'هنوز قالبی برای این سازنده نیست.',
  'creators.openFormat': 'باز کردن قالب',
};

/**
 * Both creators catalogues by language.
 */
export const creatorsCatalogues: Record<AppLanguage, Record<CreatorsMessageKey, string>> = {
  en: creatorsEnglishMessages,
  fa: creatorsPersianMessages,
};

/**
 * The keys present in one creators catalogue but missing in another,
 * sorted, reusing the shell catalogue rule.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingCreatorsKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The creators catalogue text for one key in one language, with
 * `{slot}` placeholders filled from `slots` (a missing slot stays
 * visible as written, so a forgotten value is obvious in review).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateCreators(
  language: AppLanguage,
  key: CreatorsMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = creatorsCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(/\{\w+\}/gu, (placeholder) => {
    const name = placeholder.slice(1, -1);
    return slots[name] ?? placeholder;
  });
}
