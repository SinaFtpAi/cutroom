import { findMissingKeys } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import type { ActionState } from './types.js';

/**
 * Message catalogue of the action cards and agent buttons (task
 * P12.09, design spec section 6): every user-visible string comes from
 * here in English and Persian, so a key missing in either language
 * fails the parity test in `test/actions-render.test.ts`.
 *
 * The task's Files scope is `packages/app/src/{command,actions}/**`,
 * so this catalogue lives beside the components instead of in the
 * shell catalogue (`src/i18n/messages.ts`), the same choice P10.03 and
 * P10.05 made; folding these keys into the main catalogues is one move
 * at integration time (see the task report). Persian copy follows
 * constitution C8: correct ZWNJ and no em dash or en dash in
 * user-visible text.
 */

/**
 * The English action catalogue. Its keys are the
 * {@link ActionMessageKey} union.
 */
export const actionEnglishMessages = {
  'actions.newProject.button': 'New project with the agent',
  'actions.addFormat.button': 'Add a format with the agent',
  'actions.proposeFormatChange.button': 'Ask the agent to propose a change',
  'actions.storyVersions.button': 'Make story versions with the agent',
  'actions.fixJudge.button': 'Fix what the judge flagged',
  'actions.importShoots.button': 'Import last week shoots with the agent',
  'actions.field.name': 'Project name',
  'actions.field.priority': 'Priority',
  'actions.field.creatorId': 'Creator ID',
  'actions.field.kind': 'Format kind',
  'actions.field.reason': 'Reason',
  'actions.field.formatId': 'Format ID',
  'actions.field.request': 'Request',
  'actions.field.count': 'Number of versions',
  'actions.field.sourceDir': 'Source folder',
  'actions.kind.reel': 'Reel',
  'actions.kind.story': 'Story',
  'actions.kind.youtube': 'YouTube',
  'actions.priority.urgent': 'Urgent',
  'actions.priority.high': 'High',
  'actions.priority.normal': 'Normal',
  'actions.priority.low': 'Low',
  'actions.start': 'Run',
  'actions.cancel': 'Cancel',
  'actions.error.nameRequired': 'Write a project name.',
  'actions.error.creatorRequired': 'Write a creator ID.',
  'actions.error.kindRequired': 'Choose a format kind.',
  'actions.error.formatRequired': 'Write a format ID.',
  'actions.error.countInvalid': 'Choose a number of versions from 1 to 10.',
  'actions.error.targetRequired': 'This action needs a target id from its page.',
  'actions.planTitle': 'Plan',
  'actions.planPending': 'Waiting for the plan.',
  'actions.planEmpty': 'No steps.',
  'actions.awaitingConfirmation': 'Waiting for your confirmation.',
  'actions.confirm': 'Confirm',
  'actions.progressTitle': 'Progress',
  'actions.progressSteps': '{done} of {total} steps',
  'actions.resultTitle': 'Result',
  'actions.resultFailed': 'The action did not finish.',
  'actions.versionsTitle': 'Changes',
  'actions.versionReasonFallback': 'Version {id}',
  'actions.undo': 'Undo',
  'actions.undone': 'Undone',
  'actions.undoFailedTitle': 'Undo did not work.',
  'actions.state.proposed': 'Proposed',
  'actions.state.queued': 'Queued',
  'actions.state.running': 'Running',
  'actions.state.done': 'Done',
  'actions.state.failed': 'Failed',
  'actions.state.cancelled': 'Cancelled',
} as const;

/**
 * One action message key: a key of the English catalogue.
 */
export type ActionMessageKey = keyof typeof actionEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const actionPersianMessages: Record<ActionMessageKey, string> = {
  'actions.newProject.button': 'پروژه تازه با عامل',
  'actions.addFormat.button': 'افزودن قالب با عامل',
  'actions.proposeFormatChange.button': 'درخواست پیشنهاد تغییر از عامل',
  'actions.storyVersions.button': 'ساختن نسخه‌های داستان با عامل',
  'actions.fixJudge.button': 'رفع مشکل‌های داور',
  'actions.importShoots.button': 'وارد کردن فیلم‌برداری‌های هفته با عامل',
  'actions.field.name': 'نام پروژه',
  'actions.field.priority': 'اولویت',
  'actions.field.creatorId': 'شناسه سازنده',
  'actions.field.kind': 'نوع قالب',
  'actions.field.reason': 'دلیل',
  'actions.field.formatId': 'شناسه قالب',
  'actions.field.request': 'درخواست',
  'actions.field.count': 'تعداد نسخه‌ها',
  'actions.field.sourceDir': 'پوشه منبع',
  'actions.kind.reel': 'ریل',
  'actions.kind.story': 'داستان',
  'actions.kind.youtube': 'یوتیوب',
  'actions.priority.urgent': 'فوری',
  'actions.priority.high': 'بالا',
  'actions.priority.normal': 'معمولی',
  'actions.priority.low': 'پایین',
  'actions.start': 'اجرا',
  'actions.cancel': 'انصراف',
  'actions.error.nameRequired': 'نام پروژه را بنویسید.',
  'actions.error.creatorRequired': 'شناسه سازنده را بنویسید.',
  'actions.error.kindRequired': 'نوع قالب را انتخاب کنید.',
  'actions.error.formatRequired': 'شناسه قالب را بنویسید.',
  'actions.error.countInvalid': 'تعداد نسخه‌ها را از ۱ تا ۱۰ انتخاب کنید.',
  'actions.error.targetRequired': 'این کار به شناسه هدف از صفحه خودش نیاز دارد.',
  'actions.planTitle': 'برنامه',
  'actions.planPending': 'در انتظار برنامه.',
  'actions.planEmpty': 'مرحله‌ای ندارد.',
  'actions.awaitingConfirmation': 'در انتظار تایید شما.',
  'actions.confirm': 'تایید',
  'actions.progressTitle': 'پیشرفت',
  'actions.progressSteps': '{done} از {total} مرحله',
  'actions.resultTitle': 'نتیجه',
  'actions.resultFailed': 'کار تمام نشد.',
  'actions.versionsTitle': 'تغییرها',
  'actions.versionReasonFallback': 'نسخه {id}',
  'actions.undo': 'برگشت',
  'actions.undone': 'برگشت داده شد',
  'actions.undoFailedTitle': 'برگشت انجام نشد.',
  'actions.state.proposed': 'پیشنهادی',
  'actions.state.queued': 'در صف',
  'actions.state.running': 'در حال اجرا',
  'actions.state.done': 'تمام شده',
  'actions.state.failed': 'ناموفق',
  'actions.state.cancelled': 'لغو شده',
};

/**
 * Both action catalogues by language.
 */
export const actionCatalogues: Record<AppLanguage, Record<ActionMessageKey, string>> = {
  en: actionEnglishMessages,
  fa: actionPersianMessages,
};

/**
 * The keys present in one action catalogue but missing in another.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either direction.
 */
export function findMissingActionKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The action catalogue text for one key in one language, filling
 * `{slot}` placeholders from `slots`.
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateAction(
  language: AppLanguage,
  key: ActionMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = actionCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(
    /\{(\w+)\}/gu,
    (placeholder, name: string) => slots[name] ?? placeholder,
  );
}

/**
 * The message key naming one action lifecycle state.
 *
 * @param state - Action state.
 * @returns Its catalogue key.
 */
export function actionStateMessageKey(state: ActionState): ActionMessageKey {
  return `actions.state.${state}` as ActionMessageKey;
}
