import { findMissingKeys } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import type { TimelineLaneKind } from './types.js';

/**
 * Message catalogue of the timeline (task P10.04): lane names, the
 * range note form and the note marks come from here in English and
 * Persian, so a key missing in either language fails the parity
 * test in `test/timeline.test.ts`. Like the player catalogue this
 * lives beside its component under the task's Files scope; folding
 * it into the shell catalogue is one move at integration time.
 * Persian copy follows constitution C8: correct ZWNJ and no em dash
 * or en dash in user-visible text.
 */

/**
 * The English timeline catalogue. Its keys are the
 * {@link TimelineMessageKey} union.
 */
export const timelineEnglishMessages = {
  'timeline.title': 'Timeline',
  'timeline.track': 'Timeline track',
  'timeline.lane.segments': 'Segments',
  'timeline.lane.shots': 'Shots',
  'timeline.lane.captions': 'Captions',
  'timeline.lane.cues': 'Cues',
  'timeline.lane.notes': 'Notes',
  'timeline.showLane': 'Show {lane}',
  'timeline.playhead': 'Playhead at frame {frame}',
  'timeline.selection': 'Selected range',
  'timeline.rangeNone': 'Select a range on the timeline to write a note.',
  'timeline.rangeReady': 'Frames {start} to {end} selected.',
  'timeline.noteTopic': 'Topic',
  'timeline.noteText': 'Note text',
  'timeline.noteAdd': 'Add note on range',
  'timeline.noteSaveFailedTitle': 'That did not work.',
  'timeline.noteSaveFailedHint': 'Your note was not saved. Check the connection and try again.',
  'timeline.topic.cut': 'Cut',
  'timeline.topic.look': 'Look',
  'timeline.topic.captions': 'Captions',
  'timeline.topic.graphics': 'Graphics',
  'timeline.topic.sound': 'Sound',
  'timeline.topic.other': 'Other',
  'timeline.noteMark': 'Note: {text}',
} as const;

/**
 * One timeline message key: a key of the English catalogue.
 */
export type TimelineMessageKey = keyof typeof timelineEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const timelinePersianMessages: Record<TimelineMessageKey, string> = {
  'timeline.title': 'خط زمانی',
  'timeline.track': 'مسیر خط زمانی',
  'timeline.lane.segments': 'بخش‌ها',
  'timeline.lane.shots': 'نماها',
  'timeline.lane.captions': 'زیرنویس‌ها',
  'timeline.lane.cues': 'نشانه‌ها',
  'timeline.lane.notes': 'یادداشت‌ها',
  'timeline.showLane': 'نمایش {lane}',
  'timeline.playhead': 'نشانگر پخش روی فریم {frame}',
  'timeline.selection': 'بازه انتخاب‌شده',
  'timeline.rangeNone': 'برای نوشتن یادداشت، یک بازه روی خط زمانی انتخاب کنید.',
  'timeline.rangeReady': 'فریم {start} تا {end} انتخاب شده است.',
  'timeline.noteTopic': 'موضوع',
  'timeline.noteText': 'متن یادداشت',
  'timeline.noteAdd': 'افزودن یادداشت روی بازه',
  'timeline.noteSaveFailedTitle': 'انجام نشد.',
  'timeline.noteSaveFailedHint': 'یادداشت شما ذخیره نشد. اتصال را بررسی کنید و دوباره تلاش کنید.',
  'timeline.topic.cut': 'برش',
  'timeline.topic.look': 'ظاهر',
  'timeline.topic.captions': 'زیرنویس',
  'timeline.topic.graphics': 'گرافیک',
  'timeline.topic.sound': 'صدا',
  'timeline.topic.other': 'دیگر',
  'timeline.noteMark': 'یادداشت: {text}',
};

/**
 * Both timeline catalogues by language.
 */
export const timelineCatalogues: Record<AppLanguage, Record<TimelineMessageKey, string>> = {
  en: timelineEnglishMessages,
  fa: timelinePersianMessages,
};

/**
 * The keys present in one timeline catalogue but missing in another,
 * sorted, reusing the shell catalogue rule.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingTimelineKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The timeline catalogue text for one key in one language, with
 * `{slot}` placeholders filled from `slots` (a missing slot stays
 * visible as written, so a forgotten value is obvious in review).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateTimeline(
  language: AppLanguage,
  key: TimelineMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = timelineCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(/\{\w+\}/gu, (placeholder) => {
    const name = placeholder.slice(1, -1);
    return slots[name] ?? placeholder;
  });
}

/**
 * The message key of a lane's label.
 *
 * @param lane - The lane kind.
 * @returns The catalogue key.
 */
export function timelineLaneMessageKey(lane: TimelineLaneKind): TimelineMessageKey {
  return `timeline.lane.${lane}` as TimelineMessageKey;
}
