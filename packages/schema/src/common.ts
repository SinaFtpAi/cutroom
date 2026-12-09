import { z } from 'zod';

/**
 * Schema version written at the top of every user file (architecture section 3).
 *
 * Only version 1 exists; bumping it is a schema version bump under the
 * architecture freeze rule, never a silent widening of this literal.
 */
export const VersionSchema = z.literal(1);

/**
 * Inferred schema version type: always the literal `1`.
 */
export type Version = z.infer<typeof VersionSchema>;

/**
 * A short user-facing identifier such as a creator, source or segment id.
 */
export const IdSchema = z.string().trim().min(1);

/**
 * Inferred identifier type.
 */
export type Id = z.infer<typeof IdSchema>;

/**
 * A workspace-relative or absolute file path as written in a user file.
 *
 * Paths stay strings at this boundary; resolving them against the edit or
 * workspace folder is the compiler's job, not the schema's.
 */
export const PathSchema = z.string().trim().min(1);

/**
 * Inferred file path type.
 */
export type FilePath = z.infer<typeof PathSchema>;

/**
 * A finite, non-negative time in seconds, the unit user files use at the
 * edges (constitution C3: the compiler converts seconds to frames once).
 */
export const SecondsSchema = z.number().nonnegative();

/**
 * Inferred seconds type.
 */
export type Seconds = z.infer<typeof SecondsSchema>;

/**
 * A `[min, max]` pair of seconds, for example the preset cut gaps in
 * seconds (`cut.gap_s: [0.12, 0.18]`).
 */
export const SecondsPairSchema = z.tuple([SecondsSchema, SecondsSchema]);

/**
 * Inferred seconds-pair type.
 */
export type SecondsPair = z.infer<typeof SecondsPairSchema>;

/**
 * A finite, positive integer count or size.
 */
export const PositiveIntSchema = z.number().int().positive();

/**
 * Inferred positive-integer type.
 */
export type PositiveInt = z.infer<typeof PositiveIntSchema>;

/**
 * A graphics layer name (architecture section 7 render layers, section 3.3
 * cue layers): `wall` is the room layer, `full` drops the person.
 */
export const LayerSchema = z.enum(['back', 'front', 'wall', 'full']);

/**
 * Inferred layer type.
 */
export type Layer = z.infer<typeof LayerSchema>;
