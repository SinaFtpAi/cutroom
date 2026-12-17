import { z } from 'zod';

/**
 * Sources an issue event can come from (architecture section 11,
 * `issue_events.source`): the run executor, a QA check, the judge, an
 * agent report, a person, or a sync from another instance.
 */
export const ISSUE_EVENT_SOURCES = ['run', 'qa', 'judge', 'agent', 'person', 'sync'] as const;

/**
 * Boundary schema for an issue event source.
 */
export const IssueEventSourceSchema = z
  .enum(ISSUE_EVENT_SOURCES)
  .describe('Where the issue event came from: run, qa, judge, agent, person or sync.');

/**
 * Inferred issue event source type.
 */
export type IssueEventSource = z.infer<typeof IssueEventSourceSchema>;

/**
 * Kinds `cutwright report` accepts (architecture section 7): the kit
 * lesson kinds plus `crash` for a failed node or run. The executor
 * writes `crash` events for thrown node failures and `wrong` events
 * for runs that end with error findings.
 */
export const ISSUE_REPORT_KINDS = [
  'slowed',
  'wrong',
  'missing',
  'conflict',
  'dead-weight',
  'idea',
  'crash',
] as const;

/**
 * Boundary schema for an issue report kind.
 */
export const IssueReportKindSchema = z
  .enum(ISSUE_REPORT_KINDS)
  .describe('Report kind: slowed, wrong, missing, conflict, dead-weight, idea or crash.');

/**
 * Inferred issue report kind type.
 */
export type IssueReportKind = z.infer<typeof IssueReportKindSchema>;

/** Lowercase hex SHA-256 shape every issue fingerprint must have. */
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;

/** Finding code shape (`CR-E####`, `CR-W####` or `CR-I####`) on an event. */
const FINDING_CODE_PATTERN = /^CR-[EWI]\d{4}$/;

/**
 * One issue event (architecture section 16, frozen from P7.09): one
 * recorded failure or report, fingerprinted so repeated occurrences
 * group into one issue. The same shape is one line of
 * `<workspace>/.cutwright/issues.jsonl` and one row of the server
 * `issue_events` table (section 11).
 *
 * `data` is required open JSON (the node id, the finding hint, an
 * `atSeconds` value, and similar detail); `code`, `nodeKind`, `edit`,
 * `run` and `frame` stay absent when the event has none. `pushedAt`
 * is stamped when a sync sends the event to a server.
 */
export const IssueEventSchema = z
  .strictObject({
    id: z.string().min(1).describe('Unique event id; the UUID minted when the event was recorded.'),
    fingerprint: z
      .string()
      .regex(FINGERPRINT_PATTERN)
      .describe('SHA-256 fingerprint grouping this event into one issue (section 16).'),
    source: IssueEventSourceSchema.describe('Where this event came from.'),
    kind: IssueReportKindSchema.describe('What kind of event this is.'),
    code: z
      .string()
      .regex(FINDING_CODE_PATTERN)
      .describe('Finding code of the failure, when it has one.')
      .optional(),
    nodeKind: z.string().min(1).describe('Graph node kind that failed, when known.').optional(),
    edit: z
      .string()
      .min(1)
      .describe('Edit folder or edit id this event belongs to, when known.')
      .optional(),
    run: z.string().min(1).describe('Run id this event belongs to, when known.').optional(),
    frame: z
      .number()
      .int()
      .nonnegative()
      .describe('Timeline frame the event points at, when known.')
      .optional(),
    text: z
      .string()
      .min(1)
      .describe('What happened, in plain words: the finding message or report text.'),
    data: z
      .record(z.string(), z.unknown())
      .describe('Open detail record for this event (node id, hint, and similar).'),
    at: z.string().min(1).describe('ISO timestamp of when this event was recorded.'),
    pushedAt: z
      .string()
      .min(1)
      .describe('ISO timestamp of when a sync sent this event to a server.')
      .optional(),
  })
  .describe('One issue event: a fingerprinted failure or report in issues.jsonl (section 16).');

/**
 * Inferred issue event type, the single source for the shape above.
 */
export type IssueEvent = z.infer<typeof IssueEventSchema>;
