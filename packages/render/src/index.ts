/**
 * Stable name of the `@cutroom/render` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/render' as const;

export * from './chunks/index.js';
