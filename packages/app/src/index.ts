/**
 * Stable name of the `@cutroom/app` package: the factory web app (P10;
 * `plan/architecture.md` section 2, was `preview/` before D-27).
 *
 * The app is a browser bundle that talks to the server API only, so it
 * may import `@cutroom/schema` (API types) and no other Cutroom package;
 * `eslint.config.js` enforces that. Exported so workspace wiring and smoke
 * tests can verify this package loaded.
 */
export const packageName = '@cutroom/app' as const;
