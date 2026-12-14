import { findMissingKeys } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

/**
 * Message catalogue of the Queue page (task P10.11): pool names,
 * queue position words and the owner actions, in English and
 * Persian. Job state words come from the progress catalogue
 * (`src/progress/messages.ts`), which the queue page imports, so
 * one state reads the same on every screen.
 *
 * Like the other feature catalogues this lives beside its page
 * because the task's Files scope is `packages/app/src/queue/**`;
 * folding these keys into the shell catalogue is one move at
 * integration time. Persian copy follows constitution C8:
 * correct ZWNJ and no em dash or en dash.
 */

/**
 * The English queue catalogue. Its keys are the
 * {@link QueueMessageKey} union.
 */
export const queueEnglishMessages = {
  'queue.title': 'Queue',
  'queue.empty': 'The queue is empty.',
  'queue.failedTitle': 'The queue could not be loaded.',
  'queue.pool.heavy': 'Heavy work',
  'queue.pool.render': 'Render',
  'queue.pool.light': 'Light work',
  'queue.pool.agent': 'Agents',
  'queue.position': 'Queue position {position}',
  'queue.eta': 'about {duration}',
  'queue.cancel': 'Cancel job',
  'queue.cancelling': 'Cancelling.',
  'queue.attempts': '{count} attempts',
  'queue.background': 'Background',
} as const;

/**
 * One queue message key: a key of the English catalogue.
 */
export type QueueMessageKey = keyof typeof queueEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const queuePersianMessages: Record<QueueMessageKey, string> = {
  'queue.title': 'صف',
  'queue.empty': 'صف خالی است.',
  'queue.failedTitle': 'بارگذاری صف ممکن نشد.',
  'queue.pool.heavy': 'کارهای سنگین',
  'queue.pool.render': 'رندر',
  'queue.pool.light': 'کارهای سبک',
  'queue.pool.agent': 'عامل‌ها',
  'queue.position': 'جایگاه در صف {position}',
  'queue.eta': 'حدود {duration}',
  'queue.cancel': 'لغو کار',
  'queue.cancelling': 'در حال لغو.',
  'queue.attempts': '{count} تلاش',
  'queue.background': 'پس‌زمینه',
};

/**
 * Both queue catalogues by language.
 */
export const queueCatalogues: Record<AppLanguage, Record<QueueMessageKey, string>> = {
  en: queueEnglishMessages,
  fa: queuePersianMessages,
};

/**
 * The keys present in one queue catalogue but missing in
 * another, sorted, reusing the shell catalogue rule.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingQueueKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The queue catalogue text for one key in one language, with
 * `{slot}` placeholders filled from `slots` (a missing slot
 * stays visible as written).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateQueue(
  language: AppLanguage,
  key: QueueMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = queueCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(/\{\w+\}/gu, (placeholder) => {
    const name = placeholder.slice(1, -1);
    return slots[name] ?? placeholder;
  });
}
