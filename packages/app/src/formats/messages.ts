import { findMissingKeys } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

/**
 * Message catalogue of the formats pages (task P10.14): every
 * user-visible string of the formats list, the format page, the hand
 * editor, the version history and its diff comes from here in English
 * and Persian, so a key missing in either language fails the parity
 * test in `test/formats.test.ts`. Like the station catalogues this
 * lives beside its pages under the task's Files scope; folding it into
 * the shell catalogues is one move at integration time. Persian copy
 * follows constitution C8: correct ZWNJ and no em dash or en dash.
 */

/**
 * The English formats catalogue. Its keys are the
 * {@link FormatsMessageKey} union.
 */
export const formatsEnglishMessages = {
  'formats.title': 'Formats',
  'formats.subtitle':
    'Preset, playbook, rubric, stations and golden set, each with its version history.',
  'formats.emptyTitle': 'There are no formats yet.',
  'formats.loadFailedTitle': 'The formats could not be loaded.',
  'formats.formatLoadFailedTitle': 'The format could not be loaded.',
  'formats.notFoundTitle': 'This format was not found.',
  'formats.open': 'Open format',
  'formats.backToFormats': 'All formats',
  'formats.heading': 'Format: {kind}',
  'formats.creatorLabel': 'Creator',
  'formats.presetTitle': 'Preset and stations',
  'formats.presetEmpty': 'No preset values yet.',
  'formats.sizeLabel': 'Size',
  'formats.fpsLabel': 'Frame rate',
  'formats.exportLabel': 'Export profile',
  'formats.loudnessLabel': 'Loudness',
  'formats.playbookTitle': 'Playbook',
  'formats.playbookEmpty': 'No playbook yet.',
  'formats.rubricTitle': 'Rubric',
  'formats.rubricEmpty': 'No rubric yet.',
  'formats.stationsTitle': 'Stations',
  'formats.stationsRequired': 'Keep at least one station.',
  'formats.goldenSetTitle': 'Golden set',
  'formats.goldenSetEmpty': 'No golden examples yet.',
  'formats.versionsTitle': 'Versions',
  'formats.versionsEmpty': 'No versions yet.',
  'formats.currentBadge': 'Current',
  'formats.undoNote':
    'Undo writes a new version that restores the earlier values. History is never rewritten.',
  'formats.versionLabel': 'v{number}',
  'formats.unknownAuthor': 'Author not recorded',
  'formats.viewDiff': 'View diff',
  'formats.hideDiff': 'Hide diff',
  'formats.viewDiffAria': 'View diff for version {version}',
  'formats.undoVersion': 'Undo',
  'formats.undoVersionAria': 'Undo version {version}',
  'formats.undoReason': 'Undo to version {version}.',
  'formats.diffTitle': 'Difference from version {version}',
  'formats.diffEmpty': 'No differences from the earlier version.',
  'formats.diffKindAdded': 'Added',
  'formats.diffKindRemoved': 'Removed',
  'formats.diffKindChanged': 'Changed',
  'formats.diffBefore': 'Before',
  'formats.diffAfter': 'After',
  'formats.editTitle': 'Edit by hand',
  'formats.playbookField': 'Playbook',
  'formats.rubricField': 'Rubric',
  'formats.goldenSetField': 'Golden set',
  'formats.stationsField': 'Stations',
  'formats.reasonLabel': 'Reason for this version',
  'formats.reasonRequired': 'Write a reason for this version.',
  'formats.saveVersion': 'Save new version',
  'formats.saving': 'Saving.',
  'formats.versionSaved': 'New version saved.',
  'formats.ownerOnlyHint': 'Only an owner can edit a format. You can read every version here.',
  'formats.askAgent': 'Ask agent to propose',
} as const;

/**
 * One formats message key: a key of the English catalogue.
 */
export type FormatsMessageKey = keyof typeof formatsEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const formatsPersianMessages: Record<FormatsMessageKey, string> = {
  'formats.title': 'قالب‌ها',
  'formats.subtitle':
    'قالب آماده، دستورالعمل، معیار داوری، ایستگاه‌ها و مجموعه‌ی نمونه، هر یک با تاریخچه‌ی نسخه‌ها.',
  'formats.emptyTitle': 'هنوز قالبی نیست.',
  'formats.loadFailedTitle': 'بارگذاری قالب‌ها ممکن نشد.',
  'formats.formatLoadFailedTitle': 'بارگذاری قالب ممکن نشد.',
  'formats.notFoundTitle': 'این قالب پیدا نشد.',
  'formats.open': 'باز کردن قالب',
  'formats.backToFormats': 'همه‌ی قالب‌ها',
  'formats.heading': 'قالب: {kind}',
  'formats.creatorLabel': 'سازنده',
  'formats.presetTitle': 'قالب آماده و ایستگاه‌ها',
  'formats.presetEmpty': 'هنوز مقدارهای قالب آماده نیست.',
  'formats.sizeLabel': 'اندازه',
  'formats.fpsLabel': 'نرخ فریم',
  'formats.exportLabel': 'نمایه‌ی خروجی',
  'formats.loudnessLabel': 'بلندی صدا',
  'formats.playbookTitle': 'دستورالعمل',
  'formats.playbookEmpty': 'هنوز دستورالعملی نیست.',
  'formats.rubricTitle': 'معیار داوری',
  'formats.rubricEmpty': 'هنوز معیار داوری نیست.',
  'formats.stationsTitle': 'ایستگاه‌ها',
  'formats.stationsRequired': 'دست‌کم یک ایستگاه نگه دارید.',
  'formats.goldenSetTitle': 'مجموعه‌ی نمونه',
  'formats.goldenSetEmpty': 'هنوز نمونه‌ای نیست.',
  'formats.versionsTitle': 'نسخه‌ها',
  'formats.versionsEmpty': 'هنوز نسخه‌ای نیست.',
  'formats.currentBadge': 'کنونی',
  'formats.undoNote':
    'بازگردانی نسخه‌ی تازه‌ای می‌نویسد که مقدارهای پیشین را برمی‌گرداند. تاریخچه هرگز بازنویسی نمی‌شود.',
  'formats.versionLabel': 'نسخه‌ی {number}',
  'formats.unknownAuthor': 'نویسنده ثبت نشده است',
  'formats.viewDiff': 'دیدن تفاوت',
  'formats.hideDiff': 'بستن تفاوت',
  'formats.viewDiffAria': 'دیدن تفاوت نسخه‌ی {version}',
  'formats.undoVersion': 'بازگردانی',
  'formats.undoVersionAria': 'بازگردانی نسخه‌ی {version}',
  'formats.undoReason': 'بازگردانی به نسخه‌ی {version}.',
  'formats.diffTitle': 'تفاوت با نسخه‌ی {version}',
  'formats.diffEmpty': 'با نسخه‌ی پیشین تفاوتی ندارد.',
  'formats.diffKindAdded': 'افزوده شد',
  'formats.diffKindRemoved': 'حذف شد',
  'formats.diffKindChanged': 'تغییر کرد',
  'formats.diffBefore': 'پیش از',
  'formats.diffAfter': 'پس از',
  'formats.editTitle': 'ویرایش دستی',
  'formats.playbookField': 'دستورالعمل',
  'formats.rubricField': 'معیار داوری',
  'formats.goldenSetField': 'مجموعه‌ی نمونه',
  'formats.stationsField': 'ایستگاه‌ها',
  'formats.reasonLabel': 'دلیل این نسخه',
  'formats.reasonRequired': 'دلیل این نسخه را بنویسید.',
  'formats.saveVersion': 'ذخیره‌ی نسخه‌ی تازه',
  'formats.saving': 'در حال ذخیره.',
  'formats.versionSaved': 'نسخه‌ی تازه ذخیره شد.',
  'formats.ownerOnlyHint':
    'فقط مالک می‌تواند قالب را ویرایش کند. شما می‌توانید همه‌ی نسخه‌ها را اینجا بخوانید.',
  'formats.askAgent': 'از عامل بخواهید پیشنهاد دهد',
};

/**
 * Both formats catalogues by language.
 */
export const formatsCatalogues: Record<AppLanguage, Record<FormatsMessageKey, string>> = {
  en: formatsEnglishMessages,
  fa: formatsPersianMessages,
};

/**
 * The keys present in one formats catalogue but missing in another,
 * sorted, reusing the shell catalogue rule.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingFormatsKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The formats catalogue text for one key in one language, with
 * `{slot}` placeholders filled from `slots` (a missing slot stays
 * visible as written, so a forgotten value is obvious in review).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateFormats(
  language: AppLanguage,
  key: FormatsMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = formatsCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(/\{\w+\}/gu, (placeholder) => {
    const name = placeholder.slice(1, -1);
    return slots[name] ?? placeholder;
  });
}
