import { randomUUID } from 'node:crypto';

import { FeedbackEventSchema } from '@cutwright/schema';
import type {
  FeedbackEvent,
  FeedbackEventKind,
  FeedbackEventOutcome,
  FeedbackEventRange,
} from '@cutwright/schema';

import { CutwrightError, finding, stripUndefinedValues } from '../findings.js';

/**
 * Finding code for a feedback event the factory rejects (task P7.10,
 * `E47xx` range, next to the issue store codes of P7.09): a note with
 * no text, blank text, or a malformed field the section 11 schema
 * refuses.
 */
export const FEEDBACK_ARGUMENT_CODE = 'CR-E4706' as const;

/**
 * What a caller supplies when recording one feedback event. The
 * factory adds the id and the timestamp; every other field is
 * optional because a standalone note may know only some of them (a
 * picks change knows its line and take, a review note knows its
 * range and text).
 */
export interface FeedbackEventInput {
  /** What kind of feedback this is (note, direct-change, redo, approve). */
  kind: FeedbackEventKind;
  /** Note or change text, in plain words; required for a `note`. */
  text?: string;
  /** Edit folder or edit id the event belongs to, when known. */
  edit?: string;
  /** Format id the event belongs to, when known. */
  formatId?: string;
  /** Station the note or change was made at, when known. */
  station?: string;
  /** Author id of the note or change, when known. */
  authorId?: string;
  /** Timeline frame range the event points at, when known. */
  range?: FeedbackEventRange;
  /** Short topic of the note or change, when known. */
  topic?: string;
  /** Open detail record of the change (a picks change: line and take ids). */
  responseDiff?: Record<string, unknown>;
  /** Outcome of the revision made in response, when known. */
  outcome?: FeedbackEventOutcome;
  /** ISO timestamp a sync already stamped, when re-recording an event. */
  pushedAt?: string;
}

/**
 * Builds the CR-E4706 error for one rejected event input.
 *
 * @param message - What is wrong with the input, in plain words.
 * @param data - Machine-readable detail for the finding.
 * @returns The error to throw.
 */
function feedbackArgumentError(message: string, data: Record<string, unknown>): CutwrightError {
  return new CutwrightError(finding(FEEDBACK_ARGUMENT_CODE, { message, data }));
}

/**
 * Builds one complete feedback event from caller input: mints an id,
 * stamps the recording time, and validates the result through the
 * section 11 schema before anyone trusts it. A `note` must carry
 * non-blank text (a note without words records nothing), and any
 * supplied text must be non-blank; range order is the schema's job.
 *
 * @param input - Event fields the caller knows.
 * @param options - Id and timestamp overrides; tests pass fixed values.
 * @returns The complete validated event.
 * @throws {CutwrightError} CR-E4706 when the input does not satisfy the
 *   section 11 schema or the note text rule.
 */
export function makeFeedbackEvent(
  input: FeedbackEventInput,
  options: { id?: string; at?: string } = {},
): FeedbackEvent {
  const trimmedText = input.text?.trim();
  if (input.kind === 'note' && (trimmedText === undefined || trimmedText === '')) {
    throw feedbackArgumentError('A feedback note needs text: say what the note is about.', {
      path: 'text',
    });
  }
  if (trimmedText === '') {
    throw feedbackArgumentError('The feedback text is blank: write the note or change in words.', {
      path: 'text',
    });
  }
  const candidate: Record<string, unknown> = {
    id: options.id ?? randomUUID(),
    kind: input.kind,
    at: options.at ?? new Date().toISOString(),
    ...(input.text === undefined ? {} : { text: input.text }),
    ...(input.edit === undefined ? {} : { edit: input.edit }),
    ...(input.formatId === undefined ? {} : { formatId: input.formatId }),
    ...(input.station === undefined ? {} : { station: input.station }),
    ...(input.authorId === undefined ? {} : { authorId: input.authorId }),
    ...(input.range === undefined ? {} : { range: input.range }),
    ...(input.topic === undefined ? {} : { topic: input.topic }),
    ...(input.responseDiff === undefined ? {} : { responseDiff: input.responseDiff }),
    ...(input.outcome === undefined ? {} : { outcome: input.outcome }),
    ...(input.pushedAt === undefined ? {} : { pushedAt: input.pushedAt }),
  };
  const parsed = FeedbackEventSchema.safeParse(candidate);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const issuePath = firstIssue?.path.join('.') ?? 'event';
    throw feedbackArgumentError(
      `The feedback event is invalid at ${issuePath}: ${firstIssue?.message ?? 'unknown problem'}.`,
      { path: issuePath },
    );
  }
  // Zod spells absent optionals as undefined; strip them so the event
  // carries only the fields that were actually set (exact optionals).
  return stripUndefinedValues(parsed.data) as FeedbackEvent;
}
