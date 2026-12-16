import { findMissingKeys } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import type { CaptionDirectChange } from './types.js';

/**
 * Message catalogue of the captions station (task P10.07): every
 * user-visible string of the caption list, its inline editors, the
 * style picker, the lint findings shown as you type and the job log
 * comes from here in English and Persian, so a key missing in
 * either language fails the parity test in
 * `test/captions.test.ts`.
 *
 * Like the player, timeline and station catalogues this lives
 * beside its component under the task's Files scope; folding these
 * keys into the shell catalogue is one move at integration time.
 * Persian copy follows constitution C8: correct ZWNJ and no em dash
 * or en dash.
 */

/**
 * The English captions catalogue. Its keys are the
 * {@link CaptionMessageKey} union.
 */
export const captionsEnglishMessages = {
  'captions.title': 'Captions',
  'captions.empty': 'No captions yet.',
  'captions.frameRange': 'Frames {start} to {end}',
  'captions.seek': 'Show at frame {frame}',
  'captions.edit': 'Edit',
  'captions.save': 'Save',
  'captions.cancel': 'Cancel',
  'captions.textLabel': 'Caption text',
  'captions.highlights': 'Highlights',
  'captions.highlightPhrase': 'Highlight phrase',
  'captions.highlightTone': 'Highlight colour',
  'captions.addHighlight': 'Add highlight',
  'captions.removeHighlight': 'Remove highlight {text}',
  'captions.splitAfterWord': 'Split after word',
  'captions.split': 'Split chunk',
  'captions.splitInvalid': 'Split after a word inside this chunk.',
  'captions.mergeWithNext': 'Merge with next',
  'captions.style': 'Caption style',
  'captions.jobLogTitle': 'Render job log',
  'captions.jobEntry': '{kind} on {caption}: {range}',
  'captions.jobId': 'Job {jobId}',
  'captions.kind.caption-text': 'Text fix',
  'captions.kind.caption-highlight': 'Highlight fix',
  'captions.kind.caption-split': 'Chunk split',
  'captions.kind.caption-merge': 'Chunk merge',
  'captions.kind.caption-style': 'Style change',
  'captions.saving': 'Saving.',
  'captions.finding.thousands': 'Thousands separator in the Persian number "{match}".',
  'captions.finding.thousandsHint':
    'Remove the thousands separator from the number; write it without one, for example ۱۴۰۰.',
  'captions.finding.dash': '{name} in user-visible text.',
  'captions.finding.dashHint': 'Replace the dash with a hyphen or reword the sentence.',
  'captions.finding.dashName.em': 'Em dash',
  'captions.finding.dashName.en': 'En dash',
  'captions.finding.highlightMissing': 'Highlighted phrase "{match}" is not in the caption text.',
  'captions.finding.highlightMissingHint':
    'Set the highlight to a phrase that appears in the caption text, or remove it.',
  'captions.finding.latinRunSplit': 'Highlight splits the Latin run "{match}".',
  'captions.finding.latinRunSplitHint':
    'Keep the whole Latin run together and put the highlight on a span inside it.',
  'captions.actionFailedTitle': 'That did not work.',
} as const;

/**
 * One captions message key: a key of the English catalogue.
 */
export type CaptionMessageKey = keyof typeof captionsEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const captionsPersianMessages: Record<CaptionMessageKey, string> = {
  'captions.title': 'زیرنویس‌ها',
  'captions.empty': 'هنوز زیرنویسی نیست.',
  'captions.frameRange': 'فریم {start} تا {end}',
  'captions.seek': 'نمایش در فریم {frame}',
  'captions.edit': 'ویرایش',
  'captions.save': 'ذخیره تغییرات',
  'captions.cancel': 'انصراف',
  'captions.textLabel': 'متن زیرنویس',
  'captions.highlights': 'برجسته‌ها',
  'captions.highlightPhrase': 'عبارت برجسته',
  'captions.highlightTone': 'رنگ برجسته',
  'captions.addHighlight': 'افزودن برجسته',
  'captions.removeHighlight': 'برداشتن برجسته {text}',
  'captions.splitAfterWord': 'جدا کردن پس از واژه',
  'captions.split': 'جدا کردن تکه',
  'captions.splitInvalid': 'پس از یک واژه درون این تکه جدا کنید.',
  'captions.mergeWithNext': 'ادغام با بعدی',
  'captions.style': 'سبک زیرنویس',
  'captions.jobLogTitle': 'گزارش کارهای رندر',
  'captions.jobEntry': '{kind} روی {caption}: {range}',
  'captions.jobId': 'کار {jobId}',
  'captions.kind.caption-text': 'اصلاح متن',
  'captions.kind.caption-highlight': 'اصلاح برجسته',
  'captions.kind.caption-split': 'جدا کردن تکه',
  'captions.kind.caption-merge': 'ادغام تکه‌ها',
  'captions.kind.caption-style': 'تغییر سبک',
  'captions.saving': 'در حال ذخیره.',
  'captions.finding.thousands': 'جداکننده هزارگان در عدد فارسی «{match}» هست.',
  'captions.finding.thousandsHint':
    'جداکننده هزارگان را از عدد بردارید؛ برای نمونه ۱۴۰۰ را بی‌جداکننده بنویسید.',
  'captions.finding.dash': '{name} در متن نمایان هست.',
  'captions.finding.dashHint': 'خط تیره را با خط فاصله جایگزین کنید یا جمله را بازنویسی کنید.',
  'captions.finding.dashName.em': 'خط تیره بلند',
  'captions.finding.dashName.en': 'خط تیره کوتاه',
  'captions.finding.highlightMissing': 'عبارت برجسته «{match}» در متن زیرنویس نیست.',
  'captions.finding.highlightMissingHint':
    'برجسته را روی عبارتی بگذارید که در متن زیرنویس هست، یا آن را بردارید.',
  'captions.finding.latinRunSplit': 'برجسته، عبارت لاتین «{match}» را جدا می‌کند.',
  'captions.finding.latinRunSplitHint':
    'عبارت لاتین را کامل نگه دارید و برجسته را روی بخشی از آن بگذارید.',
  'captions.actionFailedTitle': 'انجام نشد.',
};

/**
 * Both captions catalogues by language.
 */
export const captionsCatalogues: Record<AppLanguage, Record<CaptionMessageKey, string>> = {
  en: captionsEnglishMessages,
  fa: captionsPersianMessages,
};

/**
 * The keys present in one captions catalogue but missing in another,
 * sorted, reusing the shell catalogue rule.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingCaptionsKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The captions catalogue text for one key in one language, with
 * `{slot}` placeholders filled from `slots` (a missing slot stays
 * visible as written, so a forgotten value is obvious in review).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateCaptions(
  language: AppLanguage,
  key: CaptionMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = captionsCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(/\{\w+\}/gu, (placeholder) => {
    const name = placeholder.slice(1, -1);
    return slots[name] ?? placeholder;
  });
}

/**
 * The message key of one direct-change kind's label, for the job log.
 *
 * @param kind - The direct-change kind.
 * @returns The catalogue key.
 */
export function captionKindMessageKey(kind: CaptionDirectChange['kind']): CaptionMessageKey {
  return `captions.kind.${kind}` as CaptionMessageKey;
}
