/**
 * Stable name of the `@cutwright/learn` package: feedback events, issue
 * fingerprints and the audit, the judge, the learning pass, replay tests
 * and metrics (P13; `plan/architecture.md` section 2).
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutwright/learn' as const;

// P13.07: the server reads the metrics service through the package root,
// so cross-package consumers stay inside the published `exports` boundary.
export * from './metrics/index.js';
