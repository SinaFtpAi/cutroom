import { z } from 'zod';

/**
 * Station vocabulary shared by the server, the agents, the database rows
 * and the app (`plan/factory.md` sections 3 to 3.2, `plan/architecture.md`
 * sections 11 and 14). Frozen by the contract freeze ahead of P9.09: the
 * server's state machine (`@cutwright/server` `contracts/stations.ts`) and
 * the agent job (`AgentJob.station`, `AgentJob.bundle.notes`) build on
 * these names, so changing one needs a root ruling in `plan/decisions.md`.
 *
 * It lives in `schema` because `app` may import only this package and
 * `agents` sits below `server` in the package direction.
 */

/**
 * The seven stations of the line, in their default order
 * (`plan/factory.md` section 3). A format lists the ones it uses in its
 * preset `stations:` key; stories skip `takes` and `look` by default. The
 * names match the station skills `skills/cutwright-station-<name>/`.
 */
export const STATION_NAMES = [
  'script',
  'takes',
  'rough-cut',
  'look',
  'captions',
  'graphics-sound',
  'final',
] as const;

/**
 * zod schema for one station name.
 */
export const StationNameSchema = z.enum(STATION_NAMES).describe('One station of the line.');

/**
 * Inferred station name union.
 */
export type StationName = z.infer<typeof StationNameSchema>;

/**
 * Every state a station can be in (`plan/factory.md` section 3.2). The
 * allowed moves between them are the server's transition table, not this
 * list.
 */
export const STATION_STATES = [
  'queued',
  'drafting',
  'rendering',
  'checking',
  'awaiting-approval',
  'approved',
  'changes-requested',
  'revising',
] as const;

/**
 * zod schema for one station state.
 */
export const StationStateSchema = z.enum(STATION_STATES).describe('The state of one station.');

/**
 * Inferred station state union.
 */
export type StationState = z.infer<typeof StationStateSchema>;

/**
 * What moves a station from one state to the next (the `event` column of
 * `station_events`). The vocabulary is frozen here; the allowed moves are
 * `STATION_TRANSITIONS` in `@cutwright/server` (`contracts/stations.ts`),
 * which documents each event.
 */
export const STATION_EVENT_KINDS = [
  'start-draft',
  'drafted',
  'rendered',
  'checks-passed',
  'checks-failed',
  'approve',
  'request-changes',
  'redo',
  'direct-change',
  'start-revision',
  'revised',
  'invalidate',
  'reopen',
] as const;

/**
 * zod schema for one station event kind.
 */
export const StationEventKindSchema = z
  .enum(STATION_EVENT_KINDS)
  .describe('What moved the station to its next state.');

/**
 * Inferred station event kind union.
 */
export type StationEventKind = z.infer<typeof StationEventKindSchema>;

/**
 * What a note points at (`plan/factory.md` section 3.1): a time range, one
 * frame, a caption line, a take, or the whole station.
 */
export const NOTE_SCOPES = ['range', 'frame', 'caption', 'take', 'station'] as const;

/**
 * zod schema for one note scope.
 */
export const NoteScopeSchema = z.enum(NOTE_SCOPES).describe('What the note points at.');

/**
 * Inferred note scope union.
 */
export type NoteScope = z.infer<typeof NoteScopeSchema>;

/**
 * Optional topic of a note (`plan/factory.md` section 3.1); the learning
 * pass groups feedback by it.
 */
export const NOTE_TOPICS = ['cut', 'look', 'captions', 'graphics', 'sound', 'other'] as const;

/**
 * zod schema for one note topic.
 */
export const NoteTopicSchema = z.enum(NOTE_TOPICS).describe('The note topic.');

/**
 * Inferred note topic union.
 */
export type NoteTopic = z.infer<typeof NoteTopicSchema>;

/**
 * A whole frame number at the edit's rate, as it travels in JSON and in
 * the `notes.start_frame` and `notes.end_frame` columns.
 */
const NoteFrameSchema = z.number().int().nonnegative();

/**
 * The scope-dependent fields of a note, shared by the input and the
 * stored shape.
 */
interface NoteScopeFields {
  scope: NoteScope;
  startFrame?: number | undefined;
  endFrame?: number | undefined;
  ref?: string | undefined;
}

/**
 * Adds an issue for every field a note's scope requires but lacks.
 *
 * `range` needs `startFrame` and an `endFrame` after it (end exclusive,
 * like `FrameRange` in `core`), `frame` needs `startFrame` only, `caption`
 * and `take` need a `ref` (the caption line id or the take id), and
 * `station` needs none.
 *
 * @param note - The parsed note fields.
 * @param context - zod refinement context that collects the issues.
 */
function checkNoteScopeFields(note: NoteScopeFields, context: z.RefinementCtx): void {
  if (note.scope === 'range' || note.scope === 'frame') {
    if (note.startFrame === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['startFrame'],
        message: `A ${note.scope} note needs startFrame.`,
      });
    }
  }
  if (note.scope === 'range') {
    if (note.endFrame === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['endFrame'],
        message: 'A range note needs endFrame.',
      });
    } else if (note.startFrame !== undefined && note.endFrame <= note.startFrame) {
      context.addIssue({
        code: 'custom',
        path: ['endFrame'],
        message: 'A range note needs endFrame after startFrame.',
      });
    }
  }
  if ((note.scope === 'caption' || note.scope === 'take') && note.ref === undefined) {
    context.addIssue({
      code: 'custom',
      path: ['ref'],
      message: `A ${note.scope} note needs ref.`,
    });
  }
}

/**
 * The fields a person writes for a note, before the server stores it.
 * Which optional fields are required follows the scope (see
 * {@link checkNoteScopeFields}).
 */
export const NoteInputSchema = z
  .object({
    scope: NoteScopeSchema,
    startFrame: NoteFrameSchema.optional(),
    endFrame: NoteFrameSchema.optional(),
    ref: z.string().trim().min(1).optional(),
    topic: NoteTopicSchema.optional(),
    text: z.string().trim().min(1).describe('Free text in Persian or English.'),
  })
  .strict()
  .superRefine(checkNoteScopeFields)
  .describe('A note as a person writes it at a station.');

/**
 * Inferred note input type.
 */
export type NoteInput = z.infer<typeof NoteInputSchema>;

/**
 * A stored note (`notes` table, `plan/architecture.md` section 11), as the
 * API returns it and as `AgentJob.bundle.notes` carries it. Ids are UUID
 * v7 strings; `createdAt` is an ISO 8601 time; `resolvedByVersionId` is the
 * `edit_versions` row that answered the note, or null while it is open.
 */
export const NoteSchema = z
  .object({
    id: z.string().min(1),
    stationId: z.string().min(1),
    authorId: z.string().min(1),
    scope: NoteScopeSchema,
    startFrame: NoteFrameSchema.optional(),
    endFrame: NoteFrameSchema.optional(),
    ref: z.string().trim().min(1).optional(),
    topic: NoteTopicSchema.optional(),
    text: z.string().trim().min(1),
    resolvedByVersionId: z.string().min(1).nullable(),
    createdAt: z.iso.datetime({ offset: true }),
  })
  .strict()
  .superRefine(checkNoteScopeFields)
  .describe('A stored note at a station.');

/**
 * Inferred stored note type.
 */
export type Note = z.infer<typeof NoteSchema>;

/**
 * Ordinal of every station name in the default line order, used to check
 * that a format's station list keeps the line order without duplicates.
 */
const STATION_ORDINALS: ReadonlyMap<StationName, number> = new Map(
  STATION_NAMES.map((name, ordinal) => [name, ordinal]),
);

/**
 * Adds an issue when a station list repeats a name or breaks the line
 * order of {@link STATION_NAMES}: the server numbers stations by list
 * position, so a repeated or reordered name would corrupt the line.
 *
 * @param stations - The parsed station list.
 * @param context - zod refinement context that collects the issues.
 */
function checkStationListOrder(stations: StationName[], context: z.RefinementCtx): void {
  let previousOrdinal = -1;
  stations.forEach((name, index) => {
    const ordinal = STATION_ORDINALS.get(name) ?? -1;
    if (ordinal <= previousOrdinal) {
      context.addIssue({
        code: 'custom',
        path: [index],
        message: `Station ${name} repeats a station or breaks the line order (${STATION_NAMES.join(', ')}).`,
      });
    }
    previousOrdinal = ordinal;
  });
}

/**
 * The station list of one format (`stations:` key of a preset, task
 * P9.09): the stations this format uses, in line order. Additive like
 * `nodes` and `render`: older presets carry no `stations` key and the
 * format-kind defaults ({@link defaultStationNames}) apply.
 */
export const StationListSchema = z
  .array(StationNameSchema)
  .min(1)
  .superRefine(checkStationListOrder)
  .describe('The stations this format uses, in line order, without repeats.');

/**
 * Inferred station list type.
 */
export type StationList = z.infer<typeof StationListSchema>;

/**
 * The edit kinds that pick a default station line (the `formats.kind`
 * column of architecture section 11).
 */
export const STATION_KINDS = ['reel', 'story', 'youtube'] as const;

/**
 * Inferred station-kind union.
 */
export type StationKind = (typeof STATION_KINDS)[number];

/**
 * The default station line per kind (`plan/factory.md` section 3):
 * stories skip `takes` and `look`; reels and YouTube videos run all seven.
 */
const DEFAULT_STATIONS_BY_KIND: Readonly<Record<StationKind, readonly StationName[]>> = {
  reel: STATION_NAMES,
  youtube: STATION_NAMES,
  story: ['script', 'rough-cut', 'captions', 'graphics-sound', 'final'],
};

/**
 * The default station line for one edit kind, as a fresh array the caller
 * may sort or splice without touching the frozen default.
 *
 * @param kind - The edit kind (`reel`, `story` or `youtube`).
 * @returns The default station names in line order.
 */
export function defaultStationNames(kind: StationKind): StationName[] {
  return [...DEFAULT_STATIONS_BY_KIND[kind]];
}

/**
 * The station line of one format: the preset's own `stations:` list when
 * the preset sets one, otherwise the kind default. The server creates one
 * station row per returned name, in this order, when an edit enters the
 * line (`plan/factory.md` section 3).
 *
 * @param presetStations - The preset `stations:` list, when set.
 * @param kind - The edit kind, for the default when the preset sets none.
 * @returns The station names in line order, as a fresh array.
 */
export function resolveStationNames(
  presetStations: readonly StationName[] | undefined,
  kind: StationKind,
): StationName[] {
  return presetStations === undefined ? defaultStationNames(kind) : [...presetStations];
}
