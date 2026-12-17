/**
 * Block manifest loading and checks (task P5.01, architecture section
 * 3.4): the zod schema is the boundary, and this module adds the
 * semantic rules a schema cannot see (a name that matches its folder,
 * enum defaults that stay inside their values, a duration default that
 * respects the minimum). Finding codes reuse the registered schema
 * range (CR-E11xx) and CLI range (CR-E800x); the graphics range
 * (CR-E61xx) carries the runtime and cue codes, and this module keeps
 * reusing the older ranges for manifest problems.
 *
 * D-49 split: loading and semantic checks live in `manifest-load.ts`,
 * shared composition text scans in `manifest-text.ts`, variable
 * extraction in `manifest-extract.ts`, nondeterministic API checks in
 * `manifest-nondeterminism.ts`, and vars-use/declared-variable/scaffold
 * helpers in `manifest-declared.ts`. This file re-exports the public
 * surface unchanged.
 */

export type {
  CompositionVariableExtraction,
  CompositionVariableUse,
  LoadBlockManifestResult,
  ParsedBlockName,
} from './manifest-load.js';
export {
  lintManifestSemantics,
  loadBlockManifest,
  parseBlockName,
  valueKindName,
} from './manifest-load.js';
export type { CompositionExternalScript } from './manifest-text.js';
export { compositionExternalScripts, maskHtmlComments } from './manifest-text.js';
export { extractCompositionVariables } from './manifest-extract.js';
export type {
  NondeterministicApi,
  NondeterministicCompositionUse,
  ReferencedCompositionScript,
} from './manifest-nondeterminism.js';
export { findNondeterministicCompositionUses } from './manifest-nondeterminism.js';
export type { CutwrightVarsUse } from './manifest-declared.js';
export {
  compositionDeclaredVariables,
  findCutwrightVarsUses,
  invalidBlockNameFinding,
  scaffoldBlockManifest,
  scaffoldCompositionHtml,
} from './manifest-declared.js';
