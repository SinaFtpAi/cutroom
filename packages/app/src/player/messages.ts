import { findMissingKeys } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

/**
 * Message catalogue of the player (task P10.04): every user-visible
 * string of the transport, the range controls and the safe-zone
 * guides comes from here in English and Persian, so a key missing
 * in either language fails the parity test in `test/player.test.ts`.
 *
 * Like the station catalogue (`src/station/messages.ts`) this lives
 * beside its component because the task's Files scope is
 * `packages/app/src/player/**`; folding these keys into the shell
 * catalogue is one move at integration time. Persian copy follows
 * constitution C8: correct ZWNJ and no em dash or en dash.
 */

/**
 * The English player catalogue. Its keys are the
 * {@link PlayerMessageKey} union.
 */
export const playerEnglishMessages = {
  'player.title': 'Player',
  'player.play': 'Play',
  'player.pause': 'Pause',
  'player.stepBack': 'Previous frame',
  'player.stepForward': 'Next frame',
  'player.stepBackLarge': 'Back 10 frames',
  'player.stepForwardLarge': 'Forward 10 frames',
  'player.setIn': 'Set range start here',
  'player.setOut': 'Set range end here',
  'player.clearRange': 'Clear range',
  'player.loopRange': 'Loop range playback',
  'player.safeZones': 'Show safe zones',
  'player.frameNow': 'Frame {frame}',
  'player.seconds': '{seconds} s',
  'player.rangeNone': 'No range selected.',
  'player.rangeSet': 'Frames {start} to {end}',
  'player.rangeStartSeconds': 'Range start in seconds',
  'player.rangeEndSeconds': 'Range end in seconds',
  'player.rangeSecondsInvalid': 'Range start must be before range end.',
  'player.rangeSecondsInvalidHint': 'Enter both times in seconds.',
  'player.rate': 'Rate {num}/{den}',
  'player.safeZone.action-safe': 'Action safe',
  'player.safeZone.title-safe': 'Title safe',
  'player.shortcutsHint':
    'Shortcuts: Space play or pause, arrow keys step one frame, Shift with arrow keys steps 10 frames, I sets the range start, O sets the range end.',
} as const;

/**
 * One player message key: a key of the English catalogue.
 */
export type PlayerMessageKey = keyof typeof playerEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const playerPersianMessages: Record<PlayerMessageKey, string> = {
  'player.title': 'پخش‌کننده',
  'player.play': 'پخش',
  'player.pause': 'توقف',
  'player.stepBack': 'فریم قبلی',
  'player.stepForward': 'فریم بعدی',
  'player.stepBackLarge': '۱۰ فریم عقب',
  'player.stepForwardLarge': '۱۰ فریم جلو',
  'player.setIn': 'آغاز بازه اینجا',
  'player.setOut': 'پایان بازه اینجا',
  'player.clearRange': 'پاک کردن بازه',
  'player.loopRange': 'پخش حلقه‌ای بازه',
  'player.safeZones': 'نمایش ناحیه‌های امن',
  'player.frameNow': 'فریم {frame}',
  'player.seconds': '{seconds} ثانیه',
  'player.rangeNone': 'بازه‌ای انتخاب نشده است.',
  'player.rangeSet': 'فریم {start} تا {end}',
  'player.rangeStartSeconds': 'آغاز بازه بر حسب ثانیه',
  'player.rangeEndSeconds': 'پایان بازه بر حسب ثانیه',
  'player.rangeSecondsInvalid': 'آغاز بازه باید پیش از پایان بازه باشد.',
  'player.rangeSecondsInvalidHint': 'هر دو زمان را بر حسب ثانیه وارد کنید.',
  'player.rate': 'نرخ {num}/{den}',
  'player.safeZone.action-safe': 'ناحیه امن کنش',
  'player.safeZone.title-safe': 'ناحیه امن عنوان',
  'player.shortcutsHint':
    'میانبرها: فاصله پخش یا توقف، کلیدهای جهت‌دار یک فریم و با Shift ده فریم، I آغاز بازه و O پایان بازه.',
};

/**
 * Both player catalogues by language.
 */
export const playerCatalogues: Record<AppLanguage, Record<PlayerMessageKey, string>> = {
  en: playerEnglishMessages,
  fa: playerPersianMessages,
};

/**
 * The keys present in one player catalogue but missing in another,
 * sorted, reusing the shell catalogue rule.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingPlayerKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The player catalogue text for one key in one language, with
 * `{slot}` placeholders filled from `slots` (a missing slot stays
 * visible as written, so a forgotten value is obvious in review).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translatePlayer(
  language: AppLanguage,
  key: PlayerMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = playerCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(/\{\w+\}/gu, (placeholder) => {
    const name = placeholder.slice(1, -1);
    return slots[name] ?? placeholder;
  });
}

/**
 * The message key of one safe-zone guide's label.
 *
 * @param kind - The guide kind.
 * @returns The catalogue key.
 */
export function safeZoneMessageKey(kind: 'action-safe' | 'title-safe'): PlayerMessageKey {
  return kind === 'action-safe' ? 'player.safeZone.action-safe' : 'player.safeZone.title-safe';
}
