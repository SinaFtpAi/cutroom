import { IssueGroupSchema } from '@cutwright/core';
import { IssueEventSchema } from '@cutwright/schema';
import { z } from 'zod';

import { ISSUE_OPEN_STATES, ISSUE_STATES } from './issues-vocabulary.js';

/**
 * JSON result schemas for the issue commands (P7.09 and P13.03): the
 * local workspace list/show outputs, the audit and close outputs, and
 * the server envelope shape the CLI reads from issue routes.
 */

/**
 * Result of `cutwright issues list --json`: the fingerprint groups.
 * The envelope test validates command output against this schema
 * (task P7.09 done criteria).
 */
export const IssuesListResultSchema = z.strictObject({
  issues: z.array(IssueGroupSchema),
});

/**
 * Result of `cutwright issues show --json`: one group plus the events
 * the id matched (the whole group by fingerprint, one event by id).
 */
export const IssueShowResultSchema = z.strictObject({
  issue: IssueGroupSchema,
  events: z.array(IssueEventSchema),
});

/** One near-duplicate pair in the audit result JSON. */
const IssueNearDuplicateSchema = z.strictObject({
  fingerprint: z.string().min(1),
  ratio: z.number().min(0).max(1),
});

/**
 * One open issue in `cutwright issues audit --json`: the row summary plus
 * near-duplicates and the owner-verdict flag for idea events.
 */
export const IssueAuditEntrySchema = z.strictObject({
  id: z.string().min(1).optional(),
  fingerprint: z.string().min(1),
  title: z.string().min(1),
  code: z.string().min(1).optional(),
  nodeKind: z.string().min(1).optional(),
  presetFamily: z.string().min(1).optional(),
  state: z.enum(ISSUE_OPEN_STATES),
  count: z.number().int().positive(),
  firstSeen: z.string().min(1).optional(),
  lastSeen: z.string().min(1).optional(),
  edits: z.array(z.string().min(1)),
  isIdea: z.boolean(),
  needsOwnerVerdict: z.boolean(),
  nearDuplicates: z.array(IssueNearDuplicateSchema),
});

/**
 * Result of `cutwright issues audit --json`: open issues ordered
 * regressed first, then count, then last seen.
 */
export const IssuesAuditResultSchema = z.strictObject({
  issues: z.array(IssueAuditEntrySchema),
});

/** Inferred audit entry shape returned by the command. */
export type IssueAuditEntry = z.infer<typeof IssueAuditEntrySchema>;

/** One issue row returned by the server issues routes. */
export const ServerIssueRowSchema = z.object({
  id: z.string().min(1),
  fingerprint: z.string().min(1),
  title: z.string().min(1),
  code: z.string().min(1).optional(),
  nodeKind: z.string().min(1).optional(),
  presetFamily: z.string().min(1).optional(),
  state: z.enum(ISSUE_STATES),
  count: z.number().int().positive(),
  firstSeen: z.string().min(1).optional(),
  lastSeen: z.string().min(1).optional(),
  edits: z.array(z.string().min(1)).optional(),
  kind: z.string().min(1).optional(),
  isIdea: z.boolean().optional(),
  nearDuplicates: z.array(IssueNearDuplicateSchema).optional(),
});

/** One server issue row parsed from a route answer. */
export type ServerIssueRow = z.infer<typeof ServerIssueRowSchema>;

/**
 * Result of `cutwright issues close --json`: the updated issue row the
 * server returned.
 */
export const IssuesCloseResultSchema = z.strictObject({
  issue: ServerIssueRowSchema,
});

/** One finding as a server envelope carries it back. */
const ServerFindingSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  hint: z.string().min(1).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

/** One finding parsed from a server envelope. */
export type ServerFinding = z.infer<typeof ServerFindingSchema>;

/** The server envelope shape issue commands read from HTTP answers. */
export const ServerEnvelopeSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  findings: z.array(ServerFindingSchema).optional(),
});
