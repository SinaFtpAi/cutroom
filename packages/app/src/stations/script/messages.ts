import { findMissingKeys } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';

/**
 * Message catalogue of the script station (task P10.05, F-111,
 * design spec `script.*` namespace): every user-visible string of
 * the editor, the transcript panel and the read sheet comes from
 * here in English and Persian, so a key missing in either language
 * fails the parity test in `test/script.test.ts`.
 *
 * The task's Files scope is `packages/app/src/stations/script/**`,
 * so this catalogue lives beside the station instead of in the
 * shell catalogue (`src/i18n/messages.ts`), the same choice P10.03
 * made for the station frame; folding these keys into the main
 * catalogues is one move at integration time (see the task report).
 * Persian copy follows constitution C8: correct ZWNJ and no em dash
 * or en dash in user-visible text. The Persian rule messages name
 * the registered finding codes (CR-E5201, CR-E5202) the live checker
 * in `./persian.js` raises.
 */

/**
 * The English script catalogue. Its keys are the
 * {@link ScriptMessageKey} union.
 */
export const scriptEnglishMessages = {
  'script.editor.title': 'Script',
  'script.editor.addLine': 'Add line',
  'script.editor.removeLine': 'Remove line',
  'script.editor.optional': 'Optional',
  'script.editor.lineTextLabel': 'Text of line {number}',
  'script.editor.lineNumber': 'Line {number}',
  'script.editor.save': 'Save script',
  'script.editor.saved': 'Script saved.',
  'script.editor.retry': 'Retry',
  'script.editor.saveFailedTitle': 'The script could not be saved.',
  'script.editor.loadFailedTitle': 'The script could not be loaded.',
  'script.editor.loading': 'Loading script.',
  'script.editor.emptyLine': 'This line is empty. Write the spoken text or remove the line.',
  'script.editor.invalid': 'Check the lines. Every line needs text and its own number.',
  'script.editor.noLines': 'No script lines yet.',
  'script.persian.thousands.message': 'Thousands separator in a Persian number.',
  'script.persian.thousands.hint':
    'Remove the thousands separator from the Persian number so it does not render reversed.',
  'script.persian.dash.message': 'Em dash or en dash in the line.',
  'script.persian.dash.hint':
    'Replace the em dash or en dash with punctuation that fits the sentence.',
  'script.diff.missingWord': 'Not said: {word}',
  'script.diff.extraWord': 'Not in the script: {word}',
  'script.transcript.title': 'Spoken transcript',
  'script.transcript.none': 'No transcript yet. It appears here after intake.',
  'script.readSheet.open': 'Read sheet',
  'script.readSheet.back': 'Back to the editor',
  'script.readSheet.next': 'Next line',
  'script.readSheet.previous': 'Previous line',
  'script.readSheet.position': 'Line {current} of {total}',
  'script.readSheet.empty': 'No lines to read yet.',
  'script.readSheet.hint': 'Space or swipe to move on.',
  'script.view.editor': 'Editor',
} as const;

/**
 * One script message key: a key of the English catalogue.
 */
export type ScriptMessageKey = keyof typeof scriptEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const scriptPersianMessages: Record<ScriptMessageKey, string> = {
  'script.editor.title': 'متن',
  'script.editor.addLine': 'افزودن خط',
  'script.editor.removeLine': 'حذف خط',
  'script.editor.optional': 'اختیاری',
  'script.editor.lineTextLabel': 'متن خط {number}',
  'script.editor.lineNumber': 'خط {number}',
  'script.editor.save': 'ذخیره تغییرات',
  'script.editor.saved': 'متن ذخیره شد.',
  'script.editor.retry': 'تلاش مجدد',
  'script.editor.saveFailedTitle': 'ذخیره متن انجام نشد.',
  'script.editor.loadFailedTitle': 'بارگذاری متن ممکن نشد.',
  'script.editor.loading': 'در حال بارگذاری متن.',
  'script.editor.emptyLine': 'این خط خالی است. متن گفته‌شده را بنویسید یا خط را حذف کنید.',
  'script.editor.invalid': 'خط‌ها را بررسی کنید. هر خط باید متن و شماره خودش را داشته باشد.',
  'script.editor.noLines': 'هنوز خطی در متن نیست.',
  'script.persian.thousands.message': 'در یک عدد فارسی جداکننده هزارگان هست.',
  'script.persian.thousands.hint': 'جداکننده هزارگان را از عدد فارسی حذف کنید تا برعکس دیده نشود.',
  'script.persian.dash.message': 'خط تیره بلند در متن هست.',
  'script.persian.dash.hint': 'خط تیره بلند را با نشانه‌ای مناسب جمله جایگزین کنید.',
  'script.diff.missingWord': 'گفته نشده: {word}',
  'script.diff.extraWord': 'در متن نیست: {word}',
  'script.transcript.title': 'متن گفته‌شده',
  'script.transcript.none': 'هنوز متن گفته‌شده‌ای نیست. پس از دریافت فایل اینجا دیده می‌شود.',
  'script.readSheet.open': 'برگه خواندن',
  'script.readSheet.back': 'بازگشت به ویرایشگر',
  'script.readSheet.next': 'خط بعدی',
  'script.readSheet.previous': 'خط پیشین',
  'script.readSheet.position': 'خط {current} از {total}',
  'script.readSheet.empty': 'هنوز خطی برای خواندن نیست.',
  'script.readSheet.hint': 'با فاصله یا کشیدن انگشت جلو بروید.',
  'script.view.editor': 'ویرایشگر',
};

/**
 * Both script catalogues by language.
 */
export const scriptCatalogues: Record<AppLanguage, Record<ScriptMessageKey, string>> = {
  en: scriptEnglishMessages,
  fa: scriptPersianMessages,
};

/**
 * The keys present in one script catalogue but missing in another,
 * sorted. The parity test asserts this is empty in both directions.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingScriptKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The script catalogue text for one key in one language, with
 * `{slot}` placeholders filled from `slots` (a missing slot stays
 * visible as written, so a forgotten value is obvious in review
 * instead of silently blank).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateScript(
  language: AppLanguage,
  key: ScriptMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = scriptCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(
    /\{(\w+)\}/gu,
    (placeholder, name: string) => slots[name] ?? placeholder,
  );
}
