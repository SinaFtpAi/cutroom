import { findMissingKeys } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

/**
 * Message catalogue of the Dashboard page (task P13.09), in English and
 * Persian. Like the other feature catalogues it lives beside its page
 * because the task's Files scope is `packages/app/src/dashboard/**`.
 * Persian copy follows constitution C8: correct ZWNJ and no em dash or
 * en dash.
 */

/**
 * The English dashboard catalogue. Its keys are the
 * {@link DashboardMessageKey} union.
 */
export const dashboardEnglishMessages = {
  'dashboard.title': 'Dashboard',
  'dashboard.subtitle': 'What the owner measures. Approver minutes is lower is better.',
  'dashboard.loadFailedTitle': 'The dashboard could not be loaded.',
  'dashboard.emptyTitle': 'No metrics yet.',
  'dashboard.emptyBody': 'Metrics appear after the first edits finish.',
  'dashboard.generatedAt': 'Generated {date}',
  'dashboard.approverMinutes': 'Approver minutes per edit',
  'dashboard.firstPass': 'First pass approval rate',
  'dashboard.revisionRounds': 'Revision rounds per station',
  'dashboard.reelsPerWeek': 'Reels per week',
  'dashboard.uploadToFinal': 'Upload to final',
  'dashboard.openIssues': 'Open issues',
  'dashboard.regressions': 'Regressions',
  'dashboard.failedRuns': 'Failed runs per 100 runs',
  'dashboard.judgeAgreement': 'Judge agreement',
  'dashboard.agentUsage': 'Agent usage',
  'dashboard.noValue': 'Not reported',
  'dashboard.minutesValue': '{value} min',
  'dashboard.percent': '{value}%',
  'dashboard.roundsValue': '{value} rounds',
  'dashboard.reelsValue': '{value} per week',
  'dashboard.failedRunsValue': '{value} per 100 runs',
  'dashboard.agentUsageValue': '{runs} runs, {tokens} tokens',
  'dashboard.groupHeading': '{project} / {format}',
  'dashboard.week': 'Week',
  'dashboard.weekApproverMinutes': 'Approver minutes',
  'dashboard.weekFirstPass': 'First pass',
  'dashboard.weekRevisionRounds': 'Revision rounds',
  'dashboard.weekEditsCompleted': 'Edits done',
  'dashboard.weekUploadToFinal': 'Upload to final',
  'dashboard.weekOpenIssues': 'Open issues',
  'dashboard.weekJudgeAgreement': 'Judge agreement',
  'dashboard.weekAgentRuns': 'Agent runs',
  'dashboard.stationsTitle': 'Per station',
  'dashboard.stationLine': '{station}: {rate} first pass, {rounds} rounds',
  'dashboard.agentAccountsTitle': 'Agent usage by account',
  'dashboard.editAgentUsageTitle': 'Agent usage per reel',
  'dashboard.agentAccountLine': '{account}: {runs} runs, {tokens} tokens',
} as const;

/**
 * One dashboard message key: a key of the English catalogue.
 */
export type DashboardMessageKey = keyof typeof dashboardEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const dashboardPersianMessages: Record<DashboardMessageKey, string> = {
  'dashboard.title': 'داشبورد',
  'dashboard.subtitle': 'آنچه مالک اندازه می‌گیرد. دقیقه‌های تأییدکننده هرچه کمتر، بهتر.',
  'dashboard.loadFailedTitle': 'بارگذاری داشبورد ممکن نشد.',
  'dashboard.emptyTitle': 'هنوز عددی نیست.',
  'dashboard.emptyBody': 'پس از پایان نخستین تدوین‌ها، عددها اینجا دیده می‌شوند.',
  'dashboard.generatedAt': 'ساخته‌شده در {date}',
  'dashboard.approverMinutes': 'دقیقه‌های تأییدکننده در هر تدوین',
  'dashboard.firstPass': 'نرخ تأیید در گذر اول',
  'dashboard.revisionRounds': 'دورهای بازبینی در هر ایستگاه',
  'dashboard.reelsPerWeek': 'ریل در هر هفته',
  'dashboard.uploadToFinal': 'از بارگذاری تا نسخه‌ی نهایی',
  'dashboard.openIssues': 'مسئله‌های باز',
  'dashboard.regressions': 'بازگشت‌ها',
  'dashboard.failedRuns': 'اجراهای ناموفق در هر ۱۰۰ اجرا',
  'dashboard.judgeAgreement': 'هم‌خوانی داوری',
  'dashboard.agentUsage': 'مصرف عامل',
  'dashboard.noValue': 'گزارش نشده',
  'dashboard.minutesValue': '{value} دقیقه',
  'dashboard.percent': '{value}٪',
  'dashboard.roundsValue': '{value} دور',
  'dashboard.reelsValue': '{value} در هفته',
  'dashboard.failedRunsValue': '{value} در هر ۱۰۰ اجرا',
  'dashboard.agentUsageValue': '{runs} اجرا، {tokens} نشانه',
  'dashboard.groupHeading': '{project} / {format}',
  'dashboard.week': 'هفته',
  'dashboard.weekApproverMinutes': 'دقیقه‌های تأییدکننده',
  'dashboard.weekFirstPass': 'گذر اول',
  'dashboard.weekRevisionRounds': 'دورهای بازبینی',
  'dashboard.weekEditsCompleted': 'تدوین‌های تمام‌شده',
  'dashboard.weekUploadToFinal': 'از بارگذاری تا نهایی',
  'dashboard.weekOpenIssues': 'مسئله‌های باز',
  'dashboard.weekJudgeAgreement': 'هم‌خوانی داوری',
  'dashboard.weekAgentRuns': 'اجراهای عامل',
  'dashboard.stationsTitle': 'به تفکیک ایستگاه',
  'dashboard.stationLine': '{station}: {rate} گذر اول، {rounds} دور',
  'dashboard.agentAccountsTitle': 'مصرف عامل به تفکیک حساب',
  'dashboard.editAgentUsageTitle': 'مصرف عامل برای هر ریل',
  'dashboard.agentAccountLine': '{account}: {runs} اجرا، {tokens} نشانه',
};

/**
 * Both dashboard catalogues by language.
 */
export const dashboardCatalogues: Record<AppLanguage, Record<DashboardMessageKey, string>> = {
  en: dashboardEnglishMessages,
  fa: dashboardPersianMessages,
};

/**
 * The keys present in one dashboard catalogue but missing in the other,
 * sorted, reusing the shell catalogue rule.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingDashboardKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The dashboard catalogue text for one key in one language, with
 * `{slot}` placeholders filled from `slots` (a missing slot stays
 * visible as written).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateDashboard(
  language: AppLanguage,
  key: DashboardMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = dashboardCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(/\{\w+\}/gu, (placeholder) => {
    const name = placeholder.slice(1, -1);
    return slots[name] ?? placeholder;
  });
}
