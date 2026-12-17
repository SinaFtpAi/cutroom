import { z } from 'zod';

/**
 * Kinds a feedback event can carry (architecture section 11,
 * `feedback_events.kind`): an approver note, a direct change (a picks
 * change or a hand edit), a redo request, or an approval.
 */
export const FEEDBACK_EVENT_KINDS = ['note', 'direct-change', 'redo', 'approve'] as const;

/**
 * Boundary schema for a feedback event kind.
 */
export const FeedbackEventKindSchema = z
  .enum(FEEDBACK_EVENT_KINDS)
  .describe('Feedback kind: note, direct-change, redo or approve.');

/**
 * Inferred feedback event kind type.
 */
export type FeedbackEventKind = z.infer<typeof FeedbackEventKindSchema>;

/**
 * Outcomes a feedback event can carry (architecture section 11,
 * `feedback_events.outcome`): whether the revision made in response
 * was approved next, changed again, or is still pending.
 */
export const FEEDBACK_EVENT_OUTCOMES = ['approved-next', 'changed-again', 'pending'] as const;

/**
 * Boundary schema for a feedback event outcome.
 */
export const FeedbackEventOutcomeSchema = z
  .enum(FEEDBACK_EVENT_OUTCOMES)
  .describe('Feedback outcome: approved-next, changed-again or pending.');

/**
 * Inferred feedback event outcome type.
 */
export type FeedbackEventOutcome = z.infer<typeof FeedbackEventOutcomeSchema>;

/**
 * One feedback event range (architecture section 11,
 * `feedback_events.range`): the timeline frames the note or change
 * points at. Frames are integers, end exclusive, per constitution C3;
 * either end may be absent (a whole-edit note has no range), but a
 * range that is present must name at least one end: an empty range
 * points at nothing. The end must not sit before the start.
 */
export const FeedbackEventRangeSchema = z
  .strictObject({
    startFrame: z.number().int().nonnegative().describe('First frame of the range, inclusive.'),
    endFrame: z.number().int().nonnegative().describe('Frame after the range, exclusive.'),
  })
  .partial()
  .superRefine((range, ctx) => {
    // Both ends absent means the range carries no frame information,
    // so it is not a range at all; omit the field instead of sending {}.
    if (range.startFrame === undefined && range.endFrame === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'A range must name at least one of startFrame or endFrame.',
      });
      return;
    }
    if (
      range.startFrame !== undefined &&
      range.endFrame !== undefined &&
      range.endFrame < range.startFrame
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'endFrame must not be before startFrame.',
        path: ['endFrame'],
      });
    }
  })
  .describe('Timeline frame range the feedback points at; either end may be absent.');

/**
 * Inferred feedback event range type.
 */
export type FeedbackEventRange = z.infer<typeof FeedbackEventRangeSchema>;

/**
 * One feedback event (architecture section 11, `feedback_events`):
 * one note, direct change, redo or approval, recorded in standalone
 * mode as one line of `<workspace>/.cutwright/feedback.jsonl` and on a
 * server as one `feedback_events` row. Field names follow the JSONL
 * event style of section 16 (`edit` for `edit_id`, `at` for
 * `created_at`). `text` is required for notes and, when supplied on
 * any kind, must be non-blank; this schema enforces both, so the
 * factory and the store's append and read paths all reject the same
 * events (task P7.10). A picks change carries its detail in
 * `responseDiff` instead. `pushedAt` is stamped when a sync sends the
 * event to a server.
 */
export const FeedbackEventSchema = z
  .strictObject({
    id: z.string().min(1).describe('Unique event id; the UUID minted when the event was recorded.'),
    edit: z
      .string()
      .min(1)
      .describe('Edit folder or edit id this event belongs to, when known.')
      .optional(),
    formatId: z.string().min(1).describe('Format id this event belongs to, when known.').optional(),
    station: z
      .string()
      .min(1)
      .describe('Station the note or change was made at, when known.')
      .optional(),
    kind: FeedbackEventKindSchema.describe('What kind of feedback this is.'),
    authorId: z.string().min(1).describe('Author id of the note or change, when known.').optional(),
    range: FeedbackEventRangeSchema.describe(
      'Timeline frame range this event points at, when known.',
    ).optional(),
    topic: z.string().min(1).describe('Short topic of the note or change, when known.').optional(),
    text: z.string().min(1).describe('Note or change text, in plain words.').optional(),
    responseDiff: z
      .record(z.string(), z.unknown())
      .describe('Open detail record of the change or the response made to it.')
      .optional(),
    outcome: FeedbackEventOutcomeSchema.describe(
      'Outcome of the revision made in response, when known.',
    ).optional(),
    at: z.string().min(1).describe('ISO timestamp of when this event was recorded.'),
    pushedAt: z
      .string()
      .min(1)
      .describe('ISO timestamp of when a sync sent this event to a server.')
      .optional(),
  })
  .superRefine((event, ctx) => {
    // The boundary schema, not only the core factory, enforces the
    // text rule so store append and read reject the same lines the
    // factory refuses: a note must say something, and text supplied
    // on any other kind must not be blank either.
    if (event.kind === 'note' && (event.text === undefined || event.text.trim() === '')) {
      ctx.addIssue({
        code: 'custom',
        message: 'A feedback note needs text: say what the note is about.',
        path: ['text'],
      });
      return;
    }
    if (event.text?.trim() === '') {
      ctx.addIssue({
        code: 'custom',
        message: 'The feedback text is blank: write the note or change in words.',
        path: ['text'],
      });
    }
  })
  .describe('One feedback event: a note or change in feedback.jsonl (section 11).');

/**
 * Inferred feedback event type, the single source for the shape above.
 */
export type FeedbackEvent = z.infer<typeof FeedbackEventSchema>;
