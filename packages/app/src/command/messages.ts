import { findMissingKeys } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

/**
 * Message catalogue of the command box (task P12.09, design spec
 * section 6): every user-visible string comes from here in English and
 * Persian, so a key missing in either language fails the parity test
 * in `test/actions-render.test.ts`.
 *
 * The task's Files scope is `packages/app/src/{command,actions}/**`,
 * so this catalogue lives beside the command box instead of in the
 * shell catalogue (`src/i18n/messages.ts`), the same choice P10.03 and
 * P10.05 made; folding these keys into the main catalogues is one move
 * at integration time (see the task report). Persian copy follows
 * constitution C8: correct ZWNJ and no em dash or en dash in
 * user-visible text.
 */

/**
 * The English command catalogue. Its keys are the
 * {@link CommandMessageKey} union.
 */
export const commandEnglishMessages = {
  'command.label': 'Command box',
  'command.placeholder': 'Ask for a change on this page, in English or Persian',
  'command.submit': 'Send',
  'command.busy': 'Thinking.',
  'command.shortcutHint': 'Shortcut: Ctrl K or Cmd K',
  'command.proposalsTitle': 'Proposed actions',
  'command.empty': 'No actions matched that text.',
  'command.run': 'Run',
  'command.confirm': 'Confirm {action}',
  'command.confirmHint': 'This action waits for your confirmation. Click confirm to run it.',
  'command.needsConfirmation': 'Needs confirmation',
  'command.awaitingConfirmation': 'Waiting for your confirmation before this action runs.',
  'command.actionsTitle': 'Actions',
  'command.failedTitle': 'The command did not work.',
} as const;

/**
 * One command message key: a key of the English catalogue.
 */
export type CommandMessageKey = keyof typeof commandEnglishMessages;

/**
 * The Persian catalogue, with the same keys as English.
 */
export const commandPersianMessages: Record<CommandMessageKey, string> = {
  'command.label': 'جعبه فرمان',
  'command.placeholder': 'تغییری در این صفحه بخواهید، فارسی یا انگلیسی',
  'command.submit': 'فرستادن',
  'command.busy': 'در حال فکر کردن.',
  'command.shortcutHint': 'میانبر: Ctrl K یا Cmd K',
  'command.proposalsTitle': 'کارهای پیشنهادی',
  'command.empty': 'هیچ کاری با این متن پیدا نشد.',
  'command.run': 'اجرا',
  'command.confirm': 'تایید {action}',
  'command.confirmHint': 'این کار منتظر تایید شماست. برای اجرا تایید را بزنید.',
  'command.needsConfirmation': 'نیاز به تایید',
  'command.awaitingConfirmation': 'در انتظار تایید شما پیش از اجرای این کار.',
  'command.actionsTitle': 'کارها',
  'command.failedTitle': 'فرمان انجام نشد.',
};

/**
 * Both command catalogues by language.
 */
export const commandCatalogues: Record<AppLanguage, Record<CommandMessageKey, string>> = {
  en: commandEnglishMessages,
  fa: commandPersianMessages,
};

/**
 * The keys present in one command catalogue but missing in another.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in either direction.
 */
export function findMissingCommandKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  return findMissingKeys(primary, other);
}

/**
 * The command catalogue text for one key in one language, filling
 * `{slot}` placeholders from `slots`.
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @param slots - Placeholder values by name.
 * @returns The translated string.
 */
export function translateCommand(
  language: AppLanguage,
  key: CommandMessageKey,
  slots?: Readonly<Record<string, string>>,
): string {
  const template = commandCatalogues[language][key];
  if (slots === undefined) {
    return template;
  }
  return template.replaceAll(
    /\{(\w+)\}/gu,
    (placeholder, name: string) => slots[name] ?? placeholder,
  );
}
