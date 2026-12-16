import { findMissingKeys } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

/**
 * Message catalogue of the Issues page and the frame flag button (task
 * P13.09), in English and Persian. Like the other feature catalogues it
 * lives beside its page because the task's Files scope is
 * `packages/app/src/issues/**`; folding these keys into the shell
 * catalogue is one move at integration time. Persian copy follows
 * constitution C8: correct ZWNJ and no em dash or en dash.
 */

/**
 * The English issues catalogue. Its keys are the
 * {@link IssuesMessageKey} union.
 */
export const issuesEnglishMessages = {
  'issues.title': 'Issues',
  'issues.subtitle': 'Grouped by fingerprint. Each issue gets one verdict.',
  'issues.loadFailedTitle': 'The issues could not be loaded.',
  'issues.emptyTitle': 'There are no issues yet.',
  'issues.emptyBody': 'Failed runs, checks and person flags appear here.',
  'issues.ownerOnlyHint': 'Only an owner can record a verdict.',
  'issues.stateOpen': 'Open',
  'issues.stateFix': 'Fix',
  'issues.stateWontfix': "Won't fix",
  'issues.stateDuplicate': 'Duplicate',
  'issues.stateNeedsInfo': 'Needs info',
  'issues.stateFixed': 'Fixed',
  'issues.stateRegressed': 'Regressed',
  'issues.fingerprint': 'Fingerprint {fingerprint}',
  'issues.eventCount': '{count} events',
  'issues.firstSeen': 'First seen {date}',
  'issues.lastSeen': 'Last seen {date}',
  'issues.nearDuplicate': 'Near duplicate {fingerprint} ({percent}%)',
  'issues.affectedEdits': 'Affected edits',
  'issues.stillAlt': 'Still from the issue at frame {frame}',
  'issues.eventsTitle': 'Events',
  'issues.eventFrame': 'Frame {frame}',
  'issues.ideaHint': 'Idea issues need the owner verdict.',
  'issues.verdictTitle': 'Verdict',
  'issues.verdictFix': 'Fix',
  'issues.verdictWontfix': "Won't fix",
  'issues.verdictDuplicate': 'Duplicate of',
  'issues.verdictNeedsInfo': 'Needs info',
  'issues.noteLabel': 'Reason or note',
  'issues.notePlaceholder': 'Why this verdict, in plain words',
  'issues.duplicateOfLabel': 'Primary issue',
  'issues.duplicateOfPlaceholder': 'The issue this one repeats',
  'issues.duplicatePickOption': 'Choose a primary issue',
  'issues.selectPrimary': 'Select as primary',
  'issues.applyVerdict': 'Record verdict',
  'issues.verdictSaved': 'Verdict recorded.',
  'issues.reasonRequired': 'Write the reason for this verdict.',
  'issues.duplicateRequired': 'Choose a different primary issue for the duplicate verdict.',
  'issues.flagOpen': 'Flag a problem',
  'issues.flagKindLabel': 'What is wrong',
  'issues.flagKindWrong': 'Wrong',
  'issues.flagKindMissing': 'Missing',
  'issues.flagKindSlowed': 'Too slow',
  'issues.flagKindConflict': 'Conflict',
  'issues.flagKindDeadWeight': 'Dead weight',
  'issues.flagKindIdea': 'Idea',
  'issues.flagKindCrash': 'Crash',
  'issues.flagTextLabel': 'What happened',
  'issues.flagTextPlaceholder': 'Describe the problem at this frame',
  'issues.flagSubmit': 'Flag this frame',
  'issues.flagTextRequired': 'Write what happened at this frame.',
  'issues.flagSaved': 'Flag saved. The issue loop has it.',
} as const;

/**
 * One issues message key: a key of the English catalogue.
 */
export type IssuesMessageKey = keyof typeof issuesEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const issuesPersianMessages: Record<IssuesMessageKey, string> = {
  'issues.title': 'مسئله‌ها',
  'issues.subtitle': 'گروه‌بندی بر اساس اثرانگشت. هر مسئله یک حکم می‌گیرد.',
  'issues.loadFailedTitle': 'بارگذاری مسئله‌ها ممکن نشد.',
  'issues.emptyTitle': 'هنوز مسئله‌ای نیست.',
  'issues.emptyBody': 'اجراهای ناموفق، بررسی‌ها و گزارش‌های افراد اینجا دیده می‌شوند.',
  'issues.ownerOnlyHint': 'فقط مالک می‌تواند حکم ثبت کند.',
  'issues.stateOpen': 'باز',
  'issues.stateFix': 'اصلاح',
  'issues.stateWontfix': 'اصلاح نمی‌شود',
  'issues.stateDuplicate': 'تکراری',
  'issues.stateNeedsInfo': 'نیاز به اطلاعات',
  'issues.stateFixed': 'اصلاح‌شده',
  'issues.stateRegressed': 'بازگشته',
  'issues.fingerprint': 'اثرانگشت {fingerprint}',
  'issues.eventCount': '{count} رخداد',
  'issues.firstSeen': 'نخستین بار {date}',
  'issues.lastSeen': 'آخرین بار {date}',
  'issues.nearDuplicate': 'نزدیک به تکراری {fingerprint} ({percent}٪)',
  'issues.affectedEdits': 'تدوین‌های اثرپذیرفته',
  'issues.stillAlt': 'تصویر ثابت مسئله در فریم {frame}',
  'issues.eventsTitle': 'رخدادها',
  'issues.eventFrame': 'فریم {frame}',
  'issues.ideaHint': 'مسئله‌های ایده به حکم مالک نیاز دارند.',
  'issues.verdictTitle': 'حکم',
  'issues.verdictFix': 'اصلاح',
  'issues.verdictWontfix': 'اصلاح نمی‌شود',
  'issues.verdictDuplicate': 'تکراری از',
  'issues.verdictNeedsInfo': 'نیاز به اطلاعات',
  'issues.noteLabel': 'دلیل یا یادداشت',
  'issues.notePlaceholder': 'دلیل این حکم را به زبان ساده بنویسید',
  'issues.duplicateOfLabel': 'مسئله‌ی اصلی',
  'issues.duplicateOfPlaceholder': 'مسئله‌ای که این یکی تکرار می‌کند',
  'issues.duplicatePickOption': 'مسئله‌ی اصلی را انتخاب کنید',
  'issues.selectPrimary': 'انتخاب به‌عنوان مسئله‌ی اصلی',
  'issues.applyVerdict': 'ضبط حکم',
  'issues.verdictSaved': 'حکم ثبت شد.',
  'issues.reasonRequired': 'دلیل این حکم را بنویسید.',
  'issues.duplicateRequired': 'برای حکم تکراری، مسئله‌ی اصلی دیگری انتخاب کنید.',
  'issues.flagOpen': 'گزارش مسئله',
  'issues.flagKindLabel': 'چه چیزی اشکال دارد',
  'issues.flagKindWrong': 'اشتباه',
  'issues.flagKindMissing': 'کم است',
  'issues.flagKindSlowed': 'کند است',
  'issues.flagKindConflict': 'تضاد',
  'issues.flagKindDeadWeight': 'بار اضافه',
  'issues.flagKindIdea': 'ایده',
  'issues.flagKindCrash': 'خرابی',
  'issues.flagTextLabel': 'چه اتفاقی افتاد',
  'issues.flagTextPlaceholder': 'مشکل این فریم را بنویسید',
  'issues.flagSubmit': 'گزارش این فریم',
  'issues.flagTextRequired': 'بنویسید در این فریم چه اتفاقی افتاد.',
  'issues.flagSaved': 'گزارش ذخیره شد و به چرخه‌ی مسئله‌ها رفت.',
};

/**
 * Both issues catalogues by language.
 */
export const issuesCatalogues: Record<AppLanguage, Record<IssuesMessageKey, string>> = {
  en: issuesEnglishMessages,
  fa: issuesPersianMessages,
};

/**
 * The keys present in one issues catalogue but missing in the other,
 * sorted, reusing the shell catalogue rule.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingIssuesKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The issues catalogue text for one key in one language, with `{slot}`
 * placeholders filled from `slots` (a missing slot stays visible as
 * written).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateIssues(
  language: AppLanguage,
  key: IssuesMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = issuesCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(/\{\w+\}/gu, (placeholder) => {
    const name = placeholder.slice(1, -1);
    return slots[name] ?? placeholder;
  });
}
