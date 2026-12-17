import {
  FeedbackEventKindSchema,
  NoteInputSchema,
  PresetSchema,
  ProjectPrioritySchema,
  ProjectRoleSchema,
  StationNameSchema,
} from '@cutwright/schema';
import { z } from 'zod';

/**
 * Boundary schemas of every action in the registry (P12.08;
 * `plan/architecture.md` sections 11 and 12). Every schema is strict, so
 * an unknown key is refused at the API, MCP or CLI edge before a handler
 * runs. The same schema is the source of the generated API route table,
 * MCP tools and CLI bindings, and of the JSON Schemas returned by
 * `GET /api/actions`.
 */

/** Shared id field: a non-empty trimmed string such as a row id or slug. */
const ID = z.string().trim().min(1);

/** Shared human text field that may not be blank. */
const NON_BLANK = z.string().trim().min(1);

/** One format kind accepted by a format action. */
const FORMAT_KIND = z.enum(['reel', 'story', 'youtube']);

/** Optional format body fields shared by create-format and save-format-version. */
const FORMAT_FIELDS = {
  preset: PresetSchema.optional(),
  playbook: z.string().optional(),
  rubric: z.string().optional(),
  stations: z.array(StationNameSchema).optional(),
};

/**
 * Frame range of one feedback event action. The frozen route contract
 * names the ends `start` and `end` and requires a non-empty range, so
 * the end must sit strictly after the start (the shared feedback.jsonl
 * schema uses `startFrame`/`endFrame` and allows omitted ends instead).
 */
const FEEDBACK_EVENT_RANGE = z
  .strictObject({
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
  })
  .refine((range) => range.end > range.start, {
    error: 'range end must be after range start',
  });

/**
 * The input schemas of every action, keyed by action name. `satisfies`
 * keeps each schema's literal type so handlers infer parsed input fields
 * without casts.
 */
export const ACTION_INPUT_SCHEMAS = {
  // Direct station changes (factory.md section 4b, P12.08b).
  'pick-take': z.strictObject({
    stationId: ID,
    line: NON_BLANK,
    take: NON_BLANK,
  }),
  'fix-caption-word': z.strictObject({
    stationId: ID,
    caption: NON_BLANK,
    text: NON_BLANK,
  }),
  'nudge-cut': z.strictObject({
    stationId: ID,
    cut: NON_BLANK,
    frames: z
      .number()
      .int()
      .refine((value) => value !== 0, { error: 'Nudge a cut by at least one frame.' }),
  }),
  'toggle-cue': z.strictObject({
    stationId: ID,
    cue: NON_BLANK,
    enabled: z.boolean(),
  }),
  'merge-captions': z.strictObject({
    stationId: ID,
    captions: z.tuple([ID, ID]),
  }),
  'split-caption': z.strictObject({
    stationId: ID,
    caption: ID,
    frame: z.number().int().nonnegative(),
  }),
  'set-priority': z.strictObject({
    projectId: ID,
    priority: ProjectPrioritySchema,
  }),
  'assign-station': z.strictObject({
    stationId: ID,
    assigneeId: ID,
  }),

  // Station lifecycle and review buttons (P10.02, P10.03, P10.09).
  'hold-station': z.strictObject({ stationId: ID }),
  'release-station': z.strictObject({ stationId: ID }),
  'approve-station': z.strictObject({ stationId: ID }),
  'request-changes': z.strictObject({
    stationId: ID,
    reason: NON_BLANK.optional(),
  }),
  'redo-station': z.strictObject({ stationId: ID, reason: NON_BLANK }),
  'add-note': z.strictObject({
    stationId: ID,
    note: NoteInputSchema,
  }),
  'save-script': z.strictObject({
    editId: ID,
    content: z.string(),
  }),

  // Projects, edits, formats and versions (P10.02, P10.14, P12.08).
  'delete-edit': z.strictObject({ editId: ID }),
  'cancel-job': z.strictObject({ jobId: ID, reason: NON_BLANK.optional() }),
  'add-project-member': z.strictObject({
    projectId: ID,
    userId: ID,
    role: ProjectRoleSchema,
  }),
  'update-project': z.strictObject({
    projectId: ID,
    name: NON_BLANK.optional(),
    priority: ProjectPrioritySchema.optional(),
  }),
  'move-edit': z.strictObject({
    editId: ID,
    beforeEditId: ID.nullable().optional(),
  }),
  'create-project': z.strictObject({
    name: NON_BLANK,
    priority: ProjectPrioritySchema.optional(),
  }),
  'create-edit': z.strictObject({
    projectId: ID,
    formatId: ID,
    title: NON_BLANK,
    deadline: z.iso.datetime({ offset: true }).optional(),
  }),
  'create-format': z.strictObject({
    creatorId: ID,
    kind: FORMAT_KIND,
    ...FORMAT_FIELDS,
    reason: NON_BLANK.optional(),
  }),
  'save-format-version': z.strictObject({
    formatId: ID,
    ...FORMAT_FIELDS,
    reason: NON_BLANK,
  }),
  'write-edit-version': z.strictObject({
    editId: ID,
    reason: NON_BLANK,
    data: z.record(z.string(), z.unknown()).optional(),
  }),
  'undo-version': z.strictObject({ versionId: ID }),

  // Uploads, issue/feedback logging and proposals (architecture section 12).
  'register-upload': z.strictObject({
    editId: ID,
    fileName: NON_BLANK.optional(),
    bytesExpected: z.number().int().nonnegative().optional(),
  }),
  'record-issue-event': z.strictObject({
    kind: NON_BLANK,
    text: NON_BLANK,
    code: NON_BLANK.optional(),
    nodeKind: NON_BLANK.optional(),
    frame: z.number().int().nonnegative().optional(),
    editId: ID.optional(),
    data: z.record(z.string(), z.unknown()).optional(),
  }),
  'issue-verdict': z.strictObject({
    issueId: ID,
    verdict: z.enum(['fix', 'wontfix', 'duplicate', 'needs-info']),
    note: NON_BLANK.optional(),
  }),
  'record-feedback-event': z.strictObject({
    kind: FeedbackEventKindSchema,
    editId: ID.optional(),
    formatId: ID.optional(),
    station: StationNameSchema.optional(),
    range: FEEDBACK_EVENT_RANGE.optional(),
    topic: NON_BLANK.optional(),
    text: NON_BLANK.optional(),
  }),
  'create-proposal': z.strictObject({
    formatId: ID,
    kind: z.enum([
      'preset',
      'playbook',
      'golden',
      'skill',
      'judge-rubric',
      'block-request',
      'engine-issue',
    ]),
    title: NON_BLANK,
    change: z.union([NON_BLANK, z.record(z.string(), z.unknown())]),
    evidenceEventIds: z.array(ID).optional(),
  }),
  'decide-proposal': z.strictObject({
    proposalId: ID,
    decision: z.enum(['approved', 'rejected', 'changes']),
    note: NON_BLANK.optional(),
  }),

  // Agent actions (factory.md section 4b, P12.08c).
  'new-project': z.strictObject({
    name: NON_BLANK,
    priority: ProjectPrioritySchema.optional(),
  }),
  'add-format': z.strictObject({
    creatorId: ID,
    kind: FORMAT_KIND,
    ...FORMAT_FIELDS,
    reason: NON_BLANK.optional(),
  }),
  'propose-format-change': z.strictObject({
    formatId: ID,
    request: NON_BLANK.optional(),
  }),
  'make-story-versions': z.strictObject({
    editId: ID,
    count: z.number().int().min(1).max(10),
    reason: NON_BLANK.optional(),
  }),
  'fix-judge-problems': z.strictObject({
    stationId: ID,
    problems: z.array(NON_BLANK).optional(),
    reason: NON_BLANK.optional(),
  }),
  'import-shoots': z.strictObject({
    projectId: ID.optional(),
    sourceDir: NON_BLANK.optional(),
    titles: z.array(NON_BLANK).optional(),
  }),
} as const;

/**
 * Inferred input type of one action schema.
 *
 * @typeParam K - Action name key of {@link ACTION_INPUT_SCHEMAS}.
 */
export type ActionInputOf<K extends keyof typeof ACTION_INPUT_SCHEMAS> = z.infer<
  (typeof ACTION_INPUT_SCHEMAS)[K]
>;
