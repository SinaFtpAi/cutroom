/**
 * The `theme` extension point (`plan/architecture.md` section 19, D-42):
 * the app's look for one instance. Built in: default light and dark.
 * Contract test: contrast and right-to-left checks.
 */

/**
 * One font family the theme ships, with its licence (OFL fonts only for
 * built-ins, constitution C6).
 */
export interface ThemeFont {
  family: string;
  /** Font files, relative to the extension package. */
  files: string[];
  licence: string;
}

/**
 * An app theme.
 */
export interface Theme {
  readonly name: string;
  mode: 'light' | 'dark';
  /** Design tokens by name, for example `color.surface` to `#ffffff`. */
  tokens: Readonly<Record<string, string>>;
  fonts: ThemeFont[];
  /** Logo file relative to the extension package, when the theme has one. */
  logo?: string;
  /** BCP 47 tag of the instance's default language, for example `fa` or `en`. */
  defaultLanguage: string;
}
