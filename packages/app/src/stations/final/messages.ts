import { findMissingKeys } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';

/**
 * Message catalogue of the final station (task P10.09, F-116,
 * design spec `final` page): every user-visible string of the
 * full-resolution player section, stills strip, QA and judge
 * reports, cover and reopen note form comes from here in English
 * and Persian, so a key missing in either language fails the parity
 * test in `test/final.test.ts`. Like the other station catalogues
 * this lives beside its component under the task's Files scope;
 * folding it into the shell catalogue is one move at integration
 * time. Persian copy follows constitution C8: correct ZWNJ and no
 * em dash or en dash.
 */

/**
 * The English final catalogue. Its keys are the
 * {@link FinalMessageKey} union.
 */
export const finalEnglishMessages = {
  'final.title': 'Final',
  'final.subtitle':
    'Full resolution player, checks and judge results, cover. Approving final is the one confirmation.',
  'final.playerTitle': 'Full resolution player',
  'final.fullResolution': 'Full resolution',
  'final.stillsTitle': 'Stills at cuts',
  'final.noStills': 'No stills yet.',
  'final.stillFrame': 'Frame {frame}',
  'final.checksTitle': 'Checks',
  'final.exportQa': 'Export QA',
  'final.cueQa': 'Cue QA',
  'final.judge': 'Judge',
  'final.qaPass': 'pass',
  'final.qaFail': 'fail',
  'final.exportQaEmpty': 'Export QA has not run yet.',
  'final.cueQaEmpty': 'Cue QA has not run yet.',
  'final.judgeEmpty': 'The judge has not scored this draft yet.',
  'final.judgeClear': 'The judge found no problems.',
  'final.judgeScore': 'Judge score {score}',
  'final.judgeScoreMax': 'Judge score {score} of {max}',
  'final.coverTitle': 'Cover',
  'final.coverEmpty': 'No cover yet.',
  'final.coverFrame': 'Frame {frame}',
  'final.coverAlt': 'Cover image',
  'final.reopenNote': 'Note to reopen a station',
  'final.note.hint': 'A note at final names the station it reopens.',
  'final.note.stationLabel': 'Station to reopen',
  'final.note.chooseStation': 'Choose a station',
  'final.note.textLabel': 'Note text',
  'final.note.submit': 'Add note',
  'final.note.added': 'Note added to {station}.',
  'final.note.failedTitle': 'The note could not be added.',
  'final.note.failedHint': 'Try again. If it keeps failing, check the station is approved.',
  'final.note.noStations': 'No earlier station to reopen yet.',
} as const;

/**
 * One final message key: a key of the English catalogue.
 */
export type FinalMessageKey = keyof typeof finalEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const finalPersianMessages: Record<FinalMessageKey, string> = {
  'final.title': 'نهایی',
  'final.subtitle':
    'پخش‌کننده‌ی وضوح کامل، نتیجه‌های بررسی و داور، و کاور. تأیید نهایی تنها تأییدی است که پرسش می‌پرسد.',
  'final.playerTitle': 'پخش‌کننده‌ی وضوح کامل',
  'final.fullResolution': 'وضوح کامل',
  'final.stillsTitle': 'تصویرهای ثابت در برش‌ها',
  'final.noStills': 'هنوز تصویر ثابتی نیست.',
  'final.stillFrame': 'فریم {frame}',
  'final.checksTitle': 'بررسی‌ها',
  'final.exportQa': 'بررسی کیفی خروجی',
  'final.cueQa': 'بررسی کیفی نشانه‌ها',
  'final.judge': 'داور',
  'final.qaPass': 'قبول',
  'final.qaFail': 'رد',
  'final.exportQaEmpty': 'بررسی کیفی خروجی هنوز اجرا نشده است.',
  'final.cueQaEmpty': 'بررسی کیفی نشانه‌ها هنوز اجرا نشده است.',
  'final.judgeEmpty': 'داور هنوز این پیش‌نویس را نمره نداده است.',
  'final.judgeClear': 'داور مشکلی پیدا نکرد.',
  'final.judgeScore': 'نمره‌ی داور {score}',
  'final.judgeScoreMax': 'نمره‌ی داور {score} از {max}',
  'final.coverTitle': 'کاور',
  'final.coverEmpty': 'هنوز کاوری نیست.',
  'final.coverFrame': 'فریم {frame}',
  'final.coverAlt': 'تصویر کاور',
  'final.reopenNote': 'یادداشت برای باز کردن دوباره‌ی ایستگاه',
  'final.note.hint': 'یادداشت در ایستگاه نهایی، ایستگاهی را نام می‌برد که دوباره باز می‌شود.',
  'final.note.stationLabel': 'ایستگاهی که دوباره باز شود',
  'final.note.chooseStation': 'یک ایستگاه انتخاب کنید',
  'final.note.textLabel': 'متن یادداشت',
  'final.note.submit': 'افزودن یادداشت',
  'final.note.added': 'یادداشت به {station} افزوده شد.',
  'final.note.failedTitle': 'افزودن یادداشت انجام نشد.',
  'final.note.failedHint': 'دوباره تلاش کنید. اگر باز هم نشد، تأیید ایستگاه را بررسی کنید.',
  'final.note.noStations': 'هنوز ایستگاه پیشینی برای باز کردن دوباره نیست.',
};

/**
 * Both final catalogues by language.
 */
export const finalCatalogues: Record<AppLanguage, Record<FinalMessageKey, string>> = {
  en: finalEnglishMessages,
  fa: finalPersianMessages,
};

/**
 * The keys present in one final catalogue but missing in another,
 * sorted, reusing the shell catalogue rule.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingFinalKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The final catalogue text for one key in one language, with
 * `{slot}` placeholders filled from `slots` (a missing slot stays
 * visible as written, so a forgotten value is obvious in review).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateFinal(
  language: AppLanguage,
  key: FinalMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = finalCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(
    /\{(\w+)\}/gu,
    (placeholder, name: string) => slots[name] ?? placeholder,
  );
}
