/**
 * Message catalogues and language rules for the factory app (task
 * P10.01, F-145): every user-visible string goes through the `en` and
 * `fa` catalogues here, direction, digits and dates follow the user's
 * language, and a key missing in either catalogue fails the parity
 * test in `test/i18n.test.ts` (the CI check the task asks for).
 *
 * Persian copy follows constitution C8: correct ZWNJ, no em dash or en
 * dash in user-visible text.
 */

/**
 * The languages the app ships, English first because it is the
 * developer-facing fallback when an instance names no default.
 */
export const APP_LANGUAGES = ['en', 'fa'] as const;

/**
 * One app language.
 */
export type AppLanguage = (typeof APP_LANGUAGES)[number];

/**
 * The English catalogue. Its keys are the {@link MessageKey} union, so
 * the Persian catalogue cannot drift without a type error as well as
 * the parity test.
 */
export const englishMessages = {
  'app.title': 'Cutroom',
  'auth.signInTitle': 'Sign in to Cutroom',
  'auth.email': 'Name or email',
  'auth.password': 'Password',
  'auth.submit': 'Sign in',
  'auth.signOut': 'Sign out',
  'auth.failed': 'Sign-in did not work. Check the name and password, then try again.',
  'inbox.title': 'Inbox',
  'inbox.emptyTitle': 'Your inbox is empty.',
  'inbox.emptyBody': 'Edits that need your review will appear here.',
  'connection.connected': 'Connected',
  'connection.connecting': 'Connecting',
  'connection.reconnecting': 'Reconnecting',
  'connection.offline': 'Connection lost. Reconnecting.',
  'common.loading': 'Loading.',
  'error.network': 'The server could not be reached. Check the connection, then try again.',
  'language.en': 'English',
  'language.fa': 'Persian',
} as const;

/**
 * One message key: a key of the English catalogue.
 */
export type MessageKey = keyof typeof englishMessages;

/**
 * The Persian catalogue, with the same keys as English. A key missing
 * here fails both the type of {@link catalogues} and the parity test.
 */
export const persianMessages: Record<MessageKey, string> = {
  'app.title': 'کات‌روم',
  'auth.signInTitle': 'ورود به کات‌روم',
  'auth.email': 'نام یا ایمیل',
  'auth.password': 'گذرواژه',
  'auth.submit': 'ورود',
  'auth.signOut': 'خروج',
  'auth.failed': 'ورود انجام نشد. نام و گذرواژه را بررسی کنید و دوباره تلاش کنید.',
  'inbox.title': 'صندوق ورودی',
  'inbox.emptyTitle': 'صندوق ورودی شما خالی است.',
  'inbox.emptyBody': 'ویرایش‌هایی که نیاز به بررسی شما دارند اینجا دیده می‌شوند.',
  'connection.connected': 'متصل است',
  'connection.connecting': 'در حال اتصال',
  'connection.reconnecting': 'در حال اتصال دوباره',
  'connection.offline': 'اتصال قطع شد. دوباره متصل می‌شود.',
  'common.loading': 'در حال بارگذاری.',
  'error.network': 'اتصال به سرور برقرار نشد. اتصال را بررسی کنید و دوباره تلاش کنید.',
  'language.en': 'انگلیسی',
  'language.fa': 'فارسی',
};

/**
 * Both catalogues by language.
 */
export const catalogues: Record<AppLanguage, Record<MessageKey, string>> = {
  en: englishMessages,
  fa: persianMessages,
};

/**
 * The keys present in one catalogue but missing in another, sorted.
 * The parity test asserts this is empty in both directions, which is
 * the CI check that fails on a key missing in either language.
 *
 * @param primary - The catalogue to check from.
 * @param other - The catalogue that must carry the same keys.
 * @returns The sorted keys missing in `other` (or only in `other` when
 * the arguments are swapped).
 */
export function findMissingKeys(
  primary: Readonly<Record<string, string>>,
  other: Readonly<Record<string, string>>,
): string[] {
  const missing = new Set<string>();
  for (const key of Object.keys(primary)) {
    if (!(key in other)) {
      missing.add(key);
    }
  }
  for (const key of Object.keys(other)) {
    if (!(key in primary)) {
      missing.add(key);
    }
  }
  return [...missing].sort();
}

/**
 * The catalogue text for one key in one language.
 *
 * @param language - The language to read.
 * @param key - The message key.
 * @returns The translated string.
 */
export function translate(language: AppLanguage, key: MessageKey): string {
  return catalogues[language][key];
}

/**
 * The text direction of a language: Persian is right-to-left,
 * English is left-to-right. The app sets this on the document root.
 *
 * @param language - The language.
 * @returns `rtl` for Persian, `ltr` otherwise.
 */
export function languageDirection(language: AppLanguage): 'ltr' | 'rtl' {
  return language === 'fa' ? 'rtl' : 'ltr';
}

/**
 * The BCP 47 locale of a language, for `Intl` digit and date formats.
 *
 * @param language - The language.
 * @returns `fa-IR` for Persian, `en-US` for English.
 */
export function languageLocale(language: AppLanguage): string {
  return language === 'fa' ? 'fa-IR' : 'en-US';
}

/**
 * Whether a runtime value names a shipped app language. Values arrive
 * from the server (the instance default, a user's saved choice), so
 * they are checked instead of trusted.
 *
 * @param value - The value to check.
 * @returns True when `value` is `en` or `fa`.
 */
export function isAppLanguage(value: unknown): value is AppLanguage {
  return value === 'en' || value === 'fa';
}

/**
 * The language to use: the user's own choice when it names a shipped
 * language, else the instance default, else English.
 *
 * @param userLanguage - The signed-in user's saved choice, if any.
 * @param instanceLanguage - The instance default from the server.
 * @returns The resolved language.
 */
export function resolveLanguage(userLanguage: unknown, instanceLanguage: unknown): AppLanguage {
  if (isAppLanguage(userLanguage)) {
    return userLanguage;
  }
  if (isAppLanguage(instanceLanguage)) {
    return instanceLanguage;
  }
  return 'en';
}

/**
 * A number in the language's digits: Persian digits for Persian,
 * grouped Latin digits for English.
 *
 * @param value - The number to format.
 * @param language - The language whose digits to use.
 * @returns The formatted number.
 */
export function formatNumber(value: number, language: AppLanguage): string {
  // Constitution C8: no thousands separator inside Persian numbers,
  // because it renders reversed in bidi text. English groups normally.
  return new Intl.NumberFormat(languageLocale(language), {
    useGrouping: language !== 'fa',
  }).format(value);
}

/**
 * A date in the language, so Persian dates use the Persian calendar
 * digits and month names.
 *
 * @param value - The date to format.
 * @param language - The language to format it in.
 * @returns The formatted date.
 */
export function formatDate(value: Date, language: AppLanguage): string {
  return new Intl.DateTimeFormat(languageLocale(language), { dateStyle: 'medium' }).format(value);
}
