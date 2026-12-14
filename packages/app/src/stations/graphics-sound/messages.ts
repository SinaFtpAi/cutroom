import { findMissingKeys } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import type { SoundLaneKind } from './types.js';

/**
 * Message catalogue of the graphics and sound station (task
 * P10.08, split c): every user-visible string of the cue list and
 * the music and SFX lanes comes from here in English and Persian,
 * so a key missing in either language fails the parity test in
 * `test/stations.test.ts`. Like the player catalogue this lives
 * beside its component under the task's Files scope; folding it
 * into the shell catalogue is one move at integration time.
 * Persian copy follows constitution C8: correct ZWNJ and no em
 * dash or en dash.
 */

/**
 * The English graphics-sound catalogue. Its keys are the
 * {@link GraphicsSoundMessageKey} union.
 */
export const graphicsSoundEnglishMessages = {
  'gs.title': 'Graphics and sound',
  'gs.cuesTitle': 'Cues',
  'gs.musicLane': 'Music',
  'gs.sfxLane': 'Sound effects',
  'gs.mute': 'Mute {lane}',
  'gs.solo': 'Solo {lane}',
  'gs.audible': 'Audible',
  'gs.silent': 'Silent',
  'gs.showCue': 'Show cue {label}',
  'gs.hideCue': 'Hide cue {label}',
  'gs.changed': 'Changed',
  'gs.noCues': 'No cues yet.',
  'gs.toggleFailedTitle': 'That change did not work.',
} as const;

/**
 * One graphics-sound message key: a key of the English catalogue.
 */
export type GraphicsSoundMessageKey = keyof typeof graphicsSoundEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const graphicsSoundPersianMessages: Record<GraphicsSoundMessageKey, string> = {
  'gs.title': 'گرافیک و صدا',
  'gs.cuesTitle': 'نشانه‌ها',
  'gs.musicLane': 'موسیقی',
  'gs.sfxLane': 'جلوه‌های صوتی',
  'gs.mute': 'بی‌صدا کردن {lane}',
  'gs.solo': 'فقط {lane}',
  'gs.audible': 'شنیده می‌شود',
  'gs.silent': 'بی‌صدا',
  'gs.showCue': 'نمایش نشانه {label}',
  'gs.hideCue': 'پنهان کردن نشانه {label}',
  'gs.changed': 'تغییر کرده',
  'gs.noCues': 'هنوز نشانه‌ای نیست.',
  'gs.toggleFailedTitle': 'آن تغییر انجام نشد.',
};

/**
 * Both graphics-sound catalogues by language.
 */
export const graphicsSoundCatalogues: Record<
  AppLanguage,
  Record<GraphicsSoundMessageKey, string>
> = {
  en: graphicsSoundEnglishMessages,
  fa: graphicsSoundPersianMessages,
};

/**
 * The keys present in one graphics-sound catalogue but missing in
 * another, sorted, reusing the shell catalogue rule.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingGraphicsSoundKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The graphics-sound catalogue text for one key in one language,
 * with `{slot}` placeholders filled from `slots` (a missing slot
 * stays visible as written, so a forgotten value is obvious in
 * review).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateGraphicsSound(
  language: AppLanguage,
  key: GraphicsSoundMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = graphicsSoundCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(/\{\w+\}/gu, (placeholder) => {
    const name = placeholder.slice(1, -1);
    return slots[name] ?? placeholder;
  });
}

/**
 * The message key of one sound lane's label.
 *
 * @param lane - The sound lane kind.
 * @returns The catalogue key.
 */
export function soundLaneMessageKey(lane: SoundLaneKind): GraphicsSoundMessageKey {
  return lane === 'music' ? 'gs.musicLane' : 'gs.sfxLane';
}
