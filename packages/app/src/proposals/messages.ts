import { findMissingKeys } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

/**
 * Message catalogue of the Proposals page (task P13.09), in English and
 * Persian. Like the other feature catalogues it lives beside its page
 * because the task's Files scope is `packages/app/src/proposals/**`.
 * Persian copy follows constitution C8: correct ZWNJ and no em dash or
 * en dash.
 */

/**
 * The English proposals catalogue. Its keys are the
 * {@link ProposalsMessageKey} union.
 */
export const proposalsEnglishMessages = {
  'proposals.title': 'Proposals',
  'proposals.subtitle': 'Only the owner decides. Nothing changes a format without a yes here.',
  'proposals.loadFailedTitle': 'The proposals could not be loaded.',
  'proposals.emptyTitle': 'There are no proposals yet.',
  'proposals.emptyBody': 'The learning pass writes proposals after repeated feedback.',
  'proposals.ownerOnlyHint': 'Only an owner can decide a proposal.',
  'proposals.notDecidable': 'This proposal cannot be approved yet.',
  'proposals.notReady': 'The proposal is not ready for approval.',
  'proposals.evidenceMissing': 'It has no evidence events yet.',
  'proposals.replayMissing': 'It has no replay numbers yet.',
  'proposals.kindPreset': 'Preset',
  'proposals.kindPlaybook': 'Playbook',
  'proposals.kindGolden': 'Golden example',
  'proposals.kindSkill': 'Skill',
  'proposals.kindJudgeRubric': 'Judge rubric',
  'proposals.kindBlockRequest': 'Block request',
  'proposals.kindEngineIssue': 'Engine issue',
  'proposals.stateDraft': 'Draft',
  'proposals.stateEvaluating': 'Evaluating',
  'proposals.stateReady': 'Ready',
  'proposals.stateApproved': 'Approved',
  'proposals.stateRejected': 'Rejected',
  'proposals.stateChanges': 'Changes requested',
  'proposals.formatLabel': 'Format {id}',
  'proposals.changeTitle': 'Change',
  'proposals.evidenceTitle': 'Evidence',
  'proposals.evidenceCount': '{count} feedback events',
  'proposals.evidenceEmpty': 'No evidence events yet.',
  'proposals.replayTitle': 'Replay test on the last {count} approved edits',
  'proposals.replayEmpty': 'No replay numbers yet.',
  'proposals.metricCutFramesOff': 'Cut points',
  'proposals.metricCaptionEditDistance': 'Caption text',
  'proposals.metricTakeAgreement': 'Take agreement',
  'proposals.metricJudgePreference': 'Judge preference',
  'proposals.baseline': 'Baseline',
  'proposals.candidate': 'Candidate',
  'proposals.verdictTitle': 'Verdict',
  'proposals.verdictBetter': 'Better',
  'proposals.verdictWorse': 'Worse',
  'proposals.verdictTie': 'Tie',
  'proposals.noteLabel': 'Decision note',
  'proposals.notePlaceholder': 'Why, in plain words',
  'proposals.approve': 'Approve proposal',
  'proposals.reject': 'Reject with reason',
  'proposals.askChanges': 'Ask for a change',
  'proposals.reasonRequired': 'Write the reason for this decision.',
  'proposals.decidedApproved': 'Proposal approved. A new format version is written.',
  'proposals.decidedRejected': 'Proposal rejected.',
  'proposals.decidedChanges': 'The learning agent will revise this proposal.',
  'proposals.decisionFailed': 'The decision could not be saved.',
  'proposals.formatVersion': 'Format version {id}',
} as const;

/**
 * One proposals message key: a key of the English catalogue.
 */
export type ProposalsMessageKey = keyof typeof proposalsEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const proposalsPersianMessages: Record<ProposalsMessageKey, string> = {
  'proposals.title': 'پیشنهادها',
  'proposals.subtitle': 'فقط مالک تصمیم می‌گیرد. هیچ تغییری در قالب بدون تأیید شما انجام نمی‌شود.',
  'proposals.loadFailedTitle': 'بارگذاری پیشنهادها ممکن نشد.',
  'proposals.emptyTitle': 'هنوز پیشنهادی نیست.',
  'proposals.emptyBody': 'چرخه‌ی یادگیری پس از بازخوردهای تکرارشده پیشنهاد می‌نویسد.',
  'proposals.ownerOnlyHint': 'فقط مالک می‌تواند درباره‌ی پیشنهاد تصمیم بگیرد.',
  'proposals.notDecidable': 'هنوز نمی‌توان این پیشنهاد را تصویب کرد.',
  'proposals.notReady': 'این پیشنهاد هنوز برای تصویب آماده نیست.',
  'proposals.evidenceMissing': 'هنوز رخداد شواهدی ندارد.',
  'proposals.replayMissing': 'هنوز عدد بازپخش ندارد.',
  'proposals.kindPreset': 'قالب آماده',
  'proposals.kindPlaybook': 'دستورالعمل',
  'proposals.kindGolden': 'نمونه‌ی طلایی',
  'proposals.kindSkill': 'مهارت',
  'proposals.kindJudgeRubric': 'معیار داوری',
  'proposals.kindBlockRequest': 'درخواست بلوک',
  'proposals.kindEngineIssue': 'مسئله‌ی موتور',
  'proposals.stateDraft': 'پیش‌نویس',
  'proposals.stateEvaluating': 'در حال ارزیابی',
  'proposals.stateReady': 'آماده',
  'proposals.stateApproved': 'تصویب‌شده',
  'proposals.stateRejected': 'ردشده',
  'proposals.stateChanges': 'تغییر خواسته شده',
  'proposals.formatLabel': 'قالب {id}',
  'proposals.changeTitle': 'تغییر',
  'proposals.evidenceTitle': 'شواهد',
  'proposals.evidenceCount': '{count} رخداد بازخورد',
  'proposals.evidenceEmpty': 'هنوز رخداد شواهدی نیست.',
  'proposals.replayTitle': 'آزمون بازپخش روی {count} تدوین تأییدشده‌ی آخر',
  'proposals.replayEmpty': 'هنوز عدد بازپخش ندارد.',
  'proposals.metricCutFramesOff': 'نقطه‌های برش',
  'proposals.metricCaptionEditDistance': 'متن زیرنویس',
  'proposals.metricTakeAgreement': 'هم‌خوانی برداشت',
  'proposals.metricJudgePreference': 'ترجیح داوری',
  'proposals.baseline': 'پایه',
  'proposals.candidate': 'نامزد',
  'proposals.verdictTitle': 'حکم',
  'proposals.verdictBetter': 'بهتر',
  'proposals.verdictWorse': 'بدتر',
  'proposals.verdictTie': 'برابر',
  'proposals.noteLabel': 'یادداشت تصمیم',
  'proposals.notePlaceholder': 'دلیل را به زبان ساده بنویسید',
  'proposals.approve': 'تصویب پیشنهاد',
  'proposals.reject': 'رد با دلیل',
  'proposals.askChanges': 'درخواست تغییر',
  'proposals.reasonRequired': 'دلیل این تصمیم را بنویسید.',
  'proposals.decidedApproved': 'پیشنهاد تصویب شد. نسخه‌ی تازه‌ی قالب نوشته می‌شود.',
  'proposals.decidedRejected': 'پیشنهاد رد شد.',
  'proposals.decidedChanges': 'عامل یادگیری این پیشنهاد را بازنویسی می‌کند.',
  'proposals.decisionFailed': 'ذخیره‌ی تصمیم ممکن نشد.',
  'proposals.formatVersion': 'نسخه‌ی قالب {id}',
};

/**
 * Both proposals catalogues by language.
 */
export const proposalsCatalogues: Record<AppLanguage, Record<ProposalsMessageKey, string>> = {
  en: proposalsEnglishMessages,
  fa: proposalsPersianMessages,
};

/**
 * The keys present in one proposals catalogue but missing in the other,
 * sorted, reusing the shell catalogue rule.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either catalogue.
 */
export function findMissingProposalsKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The proposals catalogue text for one key in one language, with
 * `{slot}` placeholders filled from `slots` (a missing slot stays
 * visible as written).
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateProposals(
  language: AppLanguage,
  key: ProposalsMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = proposalsCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(/\{\w+\}/gu, (placeholder) => {
    const name = placeholder.slice(1, -1);
    return slots[name] ?? placeholder;
  });
}
