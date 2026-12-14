import { findMissingKeys } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

/**
 * Message catalogue of the progress bars (task P10.11): every
 * user-visible string of {@link ProgressBar}, the layer panel, the
 * station and edit aggregate bars and the upload bar, in English
 * and Persian, so a key missing in either language fails the
 * parity test in `test/progress.test.ts`.
 *
 * Like the station and player catalogues this lives beside its
 * components because the task's Files scope is
 * `packages/app/src/progress/**`; folding these keys into the
 * shell catalogue is one move at integration time. Persian copy
 * follows constitution C8: correct ZWNJ and no em dash or en dash.
 * Placeholders are filled by the caller with numbers already in
 * the language's digits.
 */

/**
 * The English progress catalogue. Its keys are the
 * {@link ProgressMessageKey} union.
 */
export const progressEnglishMessages = {
  'progress.state.queued': 'Queued',
  'progress.state.running': 'Running',
  'progress.state.done': 'Done',
  'progress.state.failed': 'Failed',
  'progress.state.cancelled': 'Cancelled',
  'progress.doneOfTotal': '{done} of {total}',
  'progress.doneOfTotalUnit': '{done} of {total} {unit}',
  'progress.unit.frames': 'frames',
  'progress.unit.seconds': 'seconds',
  'progress.unit.bytes': 'bytes',
  'progress.unit.steps': 'steps',
  'progress.eta': 'about {duration} left',
  'progress.elapsed': '{duration} elapsed',
  'progress.percent': '{percent}%',
  'progress.draftTitle': 'Draft progress',
  'progress.empty': 'No progress yet.',
  'progress.layer.base': 'Base',
  'progress.layer.matte': 'Matte',
  'progress.layer.captions': 'Captions',
  'progress.layer.graphics': 'Graphics',
  'progress.layer.composite': 'Composite',
  'progress.layer.mix': 'Mix',
  'progress.layer.encode': 'Encode',
  'progress.layer.qa': 'QA',
  'progress.upload.uploading': 'Uploading',
  'progress.upload.paused': 'Paused',
  'progress.upload.done': 'Done',
  'progress.upload.failed': 'Failed',
  'progress.upload.ready': 'Ready',
} as const;

/**
 * One progress message key: a key of the English catalogue.
 */
export type ProgressMessageKey = keyof typeof progressEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const progressPersianMessages: Record<ProgressMessageKey, string> = {
  'progress.state.queued': 'در صف',
  'progress.state.running': 'در حال اجرا',
  'progress.state.done': 'تمام شده',
  'progress.state.failed': 'ناموفق',
  'progress.state.cancelled': 'لغو شده',
  'progress.doneOfTotal': '{done} از {total}',
  'progress.doneOfTotalUnit': '{done} از {total} {unit}',
  'progress.unit.frames': 'فریم',
  'progress.unit.seconds': 'ثانیه',
  'progress.unit.bytes': 'بایت',
  'progress.unit.steps': 'گام',
  'progress.eta': 'حدود {duration} مانده است',
  'progress.elapsed': '{duration} گذشته است',
  'progress.percent': '{percent}%',
  'progress.draftTitle': 'پیشرفت پیش‌نویس',
  'progress.empty': 'هنوز پیشرفتی نیست.',
  'progress.layer.base': 'پایه',
  'progress.layer.matte': 'مات',
  'progress.layer.captions': 'زیرنویس‌ها',
  'progress.layer.graphics': 'گرافیک',
  'progress.layer.composite': 'ترکیب',
  'progress.layer.mix': 'میکس صدا',
  'progress.layer.encode': 'فشرده‌سازی',
  'progress.layer.qa': 'کنترل کیفیت',
  'progress.upload.uploading': 'در حال بارگذاری',
  'progress.upload.paused': 'متوقف شده',
  'progress.upload.done': 'تمام شده',
  'progress.upload.failed': 'ناموفق',
  'progress.upload.ready': 'آماده',
};

/**
 * Both progress catalogues by language.
 */
export const progressCatalogues: Record<AppLanguage, Record<ProgressMessageKey, string>> = {
  en: progressEnglishMessages,
  fa: progressPersianMessages,
};

/**
 * The keys present in one progress catalogue but missing in
 * another, sorted, reusing the shell catalogue rule.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingProgressKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The progress catalogue text for one key in one language, with
 * `{slot}` placeholders filled from `slots` (a missing slot stays
 * visible as written, so a forgotten value is obvious in review).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateProgress(
  language: AppLanguage,
  key: ProgressMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = progressCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(/\{\w+\}/gu, (placeholder) => {
    const name = placeholder.slice(1, -1);
    return slots[name] ?? placeholder;
  });
}
