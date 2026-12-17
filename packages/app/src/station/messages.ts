import type { NoteScope, NoteTopic, StationName, StationState } from '@cutwright/schema';

import { findMissingKeys } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

/**
 * Message catalogue of the station frame (task P10.03, design spec
 * section 7 `station.*`, `note.*` and `state.*` namespaces): every
 * user-visible string of the frame comes from here in English and
 * Persian, so a key missing in either language fails the parity test
 * in `test/station.test.ts`.
 *
 * The task's Files scope is `packages/app/src/station/**`, so this
 * catalogue lives beside the frame instead of in the shell catalogue
 * (`src/i18n/messages.ts`); folding these keys into the main
 * catalogues is one move at integration time (see the task report).
 * Persian copy follows constitution C8: correct ZWNJ and no em dash
 * or en dash in user-visible text.
 */

/**
 * The English station catalogue. Its keys are the
 * {@link StationMessageKey} union.
 */
export const stationEnglishMessages = {
  'station.name.script': 'Script',
  'station.name.takes': 'Takes',
  'station.name.rough-cut': 'Rough cut',
  'station.name.look': 'Look',
  'station.name.captions': 'Captions',
  'station.name.graphics-sound': 'Graphics and sound',
  'station.name.final': 'Final',
  'station.state.queued': 'Queued',
  'station.state.drafting': 'Drafting',
  'station.state.rendering': 'Rendering',
  'station.state.checking': 'Checking',
  'station.state.awaiting-approval': 'Awaiting approval',
  'station.state.approved': 'Approved',
  'station.state.changes-requested': 'Changes requested',
  'station.state.revising': 'Revising',
  'station.round': 'Round {count}',
  'station.hold.none': 'No one is holding this station.',
  'station.hold.mine': 'You are holding this station.',
  'station.hold.theirs': '{name} is reviewing this station.',
  'station.hold.expired': 'The hold by {name} has expired.',
  'station.hold.take': 'Take hold',
  'station.hold.takeOver': 'Take over hold',
  'station.hold.release': 'Release hold',
  'station.presence.alsoHere': 'Also here: {names}',
  'station.notice.holdTakenOver': '{name} took over this station.',
  'station.notice.holdExpired': 'The hold expired.',
  'station.notice.yourHoldExpired': 'Your hold expired. Take the hold again to keep working.',
  'station.notice.holdReleased': '{name} released this station.',
  'station.approve': 'Approve',
  'station.approveFinal': 'Approve final',
  'station.approveFinalConfirm': 'Confirm final approval',
  'station.approveFinalHint': 'Approving final marks the edit done and writes its final version.',
  'station.cancel': 'Cancel',
  'station.requestChanges': 'Request changes',
  'station.redo': 'Redo',
  'station.redoReasonLabel': 'Reason for redo',
  'station.redoReasonRequired': 'Write a one-line reason before redo.',
  'station.next': 'Next station',
  'station.changedRangesTitle': 'Changed ranges',
  'station.frameRange': 'Frames {start} to {end}',
  'station.frame': 'Frame {frame}',
  'station.notesTitle': 'Notes',
  'station.note.empty': 'No notes yet.',
  'station.note.open': 'Open',
  'station.note.resolved': 'Resolved',
  'station.note.add': 'Add note',
  'station.note.textLabel': 'Note text',
  'station.note.author': 'By {name}',
  'station.note.scope.range': 'Range',
  'station.note.scope.frame': 'Frame',
  'station.note.scope.caption': 'Caption line',
  'station.note.scope.take': 'Take',
  'station.note.scope.station': 'Whole station',
  'station.note.topic.cut': 'Cut',
  'station.note.topic.look': 'Look',
  'station.note.topic.captions': 'Captions',
  'station.note.topic.graphics': 'Graphics',
  'station.note.topic.sound': 'Sound',
  'station.note.topic.other': 'Other',
  'station.findingsTitle': 'Draft findings',
  'station.judgeTitle': 'Judge problems',
  'station.shortcutsHint':
    'Shortcuts: A approve, R request changes, N new note, Alt+ArrowRight next station.',
  'station.actionFailedTitle': 'That did not work.',
} as const;

/**
 * One station message key: a key of the English catalogue.
 */
export type StationMessageKey = keyof typeof stationEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const stationPersianMessages: Record<StationMessageKey, string> = {
  'station.name.script': 'متن',
  'station.name.takes': 'برداشت‌ها',
  'station.name.rough-cut': 'برش اولیه',
  'station.name.look': 'ظاهر',
  'station.name.captions': 'زیرنویس‌ها',
  'station.name.graphics-sound': 'گرافیک و صدا',
  'station.name.final': 'نهایی',
  'station.state.queued': 'در صف',
  'station.state.drafting': 'در حال پیش‌نویس',
  'station.state.rendering': 'در حال رندر',
  'station.state.checking': 'در حال بررسی',
  'station.state.awaiting-approval': 'در انتظار تایید',
  'station.state.approved': 'تایید شده',
  'station.state.changes-requested': 'تغییر خواسته شده',
  'station.state.revising': 'در حال اصلاح',
  'station.round': 'دور {count}',
  'station.hold.none': 'کسی قفل این ایستگاه را ندارد.',
  'station.hold.mine': 'شما قفل این ایستگاه را دارید.',
  'station.hold.theirs': '{name} در حال بررسی این ایستگاه است.',
  'station.hold.expired': 'مهلت قفل {name} تمام شده است.',
  'station.hold.take': 'گرفتن قفل ایستگاه',
  'station.hold.takeOver': 'تصاحب قفل ایستگاه',
  'station.hold.release': 'رها کردن قفل ایستگاه',
  'station.presence.alsoHere': 'حاضرین دیگر: {names}',
  'station.notice.holdTakenOver': '{name} قفل این ایستگاه را تصاحب کرد.',
  'station.notice.holdExpired': 'مهلت قفل تمام شد.',
  'station.notice.yourHoldExpired':
    'مهلت قفل شما تمام شد. برای ادامه کار دوباره قفل ایستگاه را بگیرید.',
  'station.notice.holdReleased': '{name} قفل این ایستگاه را رها کرد.',
  'station.approve': 'تایید',
  'station.approveFinal': 'تایید نهایی',
  'station.approveFinalConfirm': 'تایید نهایی را قطعی کنید',
  'station.approveFinalHint': 'تایید نهایی یعنی ویرایش تمام شده است و نسخه نهایی نوشته می‌شود.',
  'station.cancel': 'انصراف',
  'station.requestChanges': 'درخواست تغییر',
  'station.redo': 'از نو',
  'station.redoReasonLabel': 'دلیل از نو ساختن',
  'station.redoReasonRequired': 'پیش از از نو ساختن، دلیل را در یک خط بنویسید.',
  'station.next': 'ایستگاه بعدی',
  'station.changedRangesTitle': 'بازه‌های تغییر کرده',
  'station.frameRange': 'فریم {start} تا {end}',
  'station.frame': 'فریم {frame}',
  'station.notesTitle': 'یادداشت‌ها',
  'station.note.empty': 'هنوز یادداشتی نیست.',
  'station.note.open': 'باز',
  'station.note.resolved': 'حل شده',
  'station.note.add': 'افزودن یادداشت',
  'station.note.textLabel': 'متن یادداشت',
  'station.note.author': 'از {name}',
  'station.note.scope.range': 'بازه',
  'station.note.scope.frame': 'فریم',
  'station.note.scope.caption': 'خط زیرنویس',
  'station.note.scope.take': 'برداشت',
  'station.note.scope.station': 'کل ایستگاه',
  'station.note.topic.cut': 'برش',
  'station.note.topic.look': 'ظاهر',
  'station.note.topic.captions': 'زیرنویس',
  'station.note.topic.graphics': 'گرافیک',
  'station.note.topic.sound': 'صدا',
  'station.note.topic.other': 'دیگر',
  'station.findingsTitle': 'یافته‌های پیش‌نویس',
  'station.judgeTitle': 'مشکل‌های داور',
  'station.shortcutsHint':
    'میانبرها: A تایید، R درخواست تغییر، N یادداشت تازه، Alt+ArrowRight ایستگاه بعدی.',
  'station.actionFailedTitle': 'انجام نشد.',
};

/**
 * Both station catalogues by language.
 */
export const stationCatalogues: Record<AppLanguage, Record<StationMessageKey, string>> = {
  en: stationEnglishMessages,
  fa: stationPersianMessages,
};

/**
 * The keys present in one station catalogue but missing in another,
 * sorted. The parity test asserts this is empty in both directions.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingStationKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The station catalogue text for one key in one language, with
 * `{slot}` placeholders filled from `slots` (a missing slot stays
 * visible as written, so a forgotten value is obvious in review
 * instead of silently blank).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateStation(
  language: AppLanguage,
  key: StationMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = stationCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(
    /\{(\w+)\}/gu,
    (placeholder, name: string) => slots[name] ?? placeholder,
  );
}

/**
 * The message key of a station name's display label.
 *
 * @param name - The station name from the contract vocabulary.
 * @returns The catalogue key.
 */
export function stationNameMessageKey(name: StationName): StationMessageKey {
  return `station.name.${name}` as StationMessageKey;
}

/**
 * The message key of a station state label.
 *
 * @param state - The station state from the contract vocabulary.
 * @returns The catalogue key.
 */
export function stationStateMessageKey(state: StationState): StationMessageKey {
  return `station.state.${state}` as StationMessageKey;
}

/**
 * The message key of a note scope label.
 *
 * @param scope - The note scope from the contract vocabulary.
 * @returns The catalogue key.
 */
export function noteScopeMessageKey(scope: NoteScope): StationMessageKey {
  return `station.note.scope.${scope}` as StationMessageKey;
}

/**
 * The message key of a note topic label.
 *
 * @param topic - The note topic from the contract vocabulary.
 * @returns The catalogue key.
 */
export function noteTopicMessageKey(topic: NoteTopic): StationMessageKey {
  return `station.note.topic.${topic}` as StationMessageKey;
}
