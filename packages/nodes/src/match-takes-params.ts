import { ScriptFileSchema, TakesSchema } from '@cutwright/schema';
import { z } from 'zod';

/**
 * Params of the `match-takes` node kind (task P4.01): the script
 * source and the presentation fields of the generated `takes.yaml`.
 * Split from `match-takes.ts` so the input, scoring and presentation
 * helpers can share the params type without a cycle back to the kind.
 */

/**
 * Version of the `match-takes` node kind; bumped when its output can
 * change, and part of every cache key and produced asset's provenance.
 * Version 2 refuses compiler-shaped params instead of writing
 * invented presentation defaults, so version-1 cached outputs (the
 * wrong `takes.yaml` files) are never served again.
 */
export const MATCH_TAKES_NODE_VERSION = '2' as const;

/**
 * Params of the `match-takes` node kind. `scriptPath` (the compiler's
 * shape) and the inline `script` entries are the two ways to supply the
 * script; the presentation fields name the generated takes file.
 * They stay optional in the schema so a compiler-shaped run fails in
 * `execute` with a `CR-E3701` naming the missing fields (see
 * `match-takes-presentation.ts`) rather than a bare schema verdict.
 * The compiler-shaped `takes.from` is accepted: `auto` matches, an
 * explicit assignment list stops the run with CR-E3701 until a later
 * task consumes it.
 */
export const MatchTakesParamsSchema = z.strictObject({
  scriptPath: z.string().trim().min(1).optional(),
  script: ScriptFileSchema.optional(),
  takes: TakesSchema.optional(),
  title: z.string().trim().min(1).optional(),
  key: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .optional(),
  port: z.number().int().min(1024).max(65535).optional(),
  source: z.string().trim().min(1).optional(),
  proxy: z.string().trim().min(1).optional(),
  transcript: z.string().trim().min(1).optional(),
  handles: z.number().nonnegative().optional(),
  regionPad: z.number().nonnegative().optional(),
  intro: z.string().trim().min(1).optional(),
  maxCandidatesPerLine: z.number().int().min(1).max(99).optional(),
  minCoverage: z.number().positive().max(1).optional(),
  silenceDb: z.number().optional(),
  silenceMinSeconds: z.number().positive().optional(),
});

/**
 * Parsed params of the `match-takes` node kind.
 */
export type MatchTakesParams = z.infer<typeof MatchTakesParamsSchema>;
