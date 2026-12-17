import { IssueEventSourceSchema, IssueReportKindSchema } from '@cutwright/schema';
import { z } from 'zod';

import type { IssueEventView, IssueView, IssueViewPatch } from './types.js';

/**
 * Boundary schemas and mappers for the issue routes (task P13.09): the
 * narrow rows the P9 server returns and the richer rows a later server
 * may add, parsed once at the API edge.
 */

/**
 * Boundary schema for one issue event row.
 */
const IssueEventRowSchema = z.object({
  id: z.string().min(1),
  source: IssueEventSourceSchema,
  kind: IssueReportKindSchema,
  text: z.string().min(1),
  editId: z.string().min(1).nullable().optional(),
  edit: z.string().min(1).nullable().optional(),
  runId: z.string().min(1).nullable().optional(),
  run: z.string().min(1).nullable().optional(),
  frame: z.number().int().nonnegative().nullable().optional(),
  stillMedia: z.string().min(1).nullable().optional(),
  at: z.iso.datetime({ offset: true }).nullable().optional(),
});

/** Inferred raw issue event row. */
type RawIssueEvent = z.infer<typeof IssueEventRowSchema>;

/**
 * Boundary schema for one near-duplicate pair.
 */
const NearDuplicateRowSchema = z.object({
  fingerprint: z.string().min(1),
  ratio: z.number().min(0).max(1),
});

/**
 * Boundary schema for one issue row, before defaults fill the optional
 * fields a narrow reply omits.
 */
const IssueRowSchema = z.object({
  id: z.string().min(1),
  fingerprint: z.string().min(1),
  title: z.string().min(1),
  code: z.string().min(1).nullable().optional(),
  nodeKind: z.string().min(1).nullable().optional(),
  presetFamily: z.string().min(1).nullable().optional(),
  state: z
    .enum(['open', 'fix', 'wontfix', 'duplicate', 'needs-info', 'fixed', 'regressed'])
    .optional(),
  count: z.number().int().nonnegative().optional(),
  firstSeen: z.iso.datetime({ offset: true }).nullable().optional(),
  lastSeen: z.iso.datetime({ offset: true }).nullable().optional(),
  verdictBy: z.string().min(1).nullable().optional(),
  verdictNote: z.string().nullable().optional(),
  fixCommit: z.string().min(1).nullable().optional(),
  fixTest: z.string().min(1).nullable().optional(),
  duplicateOf: z.string().min(1).nullable().optional(),
  events: z.array(IssueEventRowSchema).optional(),
  nearDuplicates: z.array(NearDuplicateRowSchema).optional(),
  isIdea: z.boolean().optional(),
  needsOwnerVerdict: z.boolean().optional(),
});

/** Inferred raw issue row. */
type RawIssueRow = z.infer<typeof IssueRowSchema>;

/**
 * Maps one event row to the page view.
 *
 * @param raw - Event as the server sent it.
 * @returns The event view.
 */
function toIssueEventView(raw: RawIssueEvent): IssueEventView {
  return {
    id: raw.id,
    source: raw.source,
    kind: raw.kind,
    text: raw.text,
    editId: raw.editId ?? raw.edit ?? null,
    runId: raw.runId ?? raw.run ?? null,
    frame: raw.frame ?? null,
    stillMedia: raw.stillMedia ?? null,
    at: raw.at ?? null,
  };
}

/**
 * The earliest and latest event times, used as the group's seen times
 * when a narrow reply carries no summary times.
 *
 * @param events - The group's events.
 * @returns The earliest and latest ISO times, or null.
 */
function eventSeenSpan(events: readonly IssueEventView[]): {
  firstSeen: string | null;
  lastSeen: string | null;
} {
  let firstSeen: string | null = null;
  let lastSeen: string | null = null;
  for (const event of events) {
    if (event.at === null) {
      continue;
    }
    if (firstSeen === null || event.at < firstSeen) {
      firstSeen = event.at;
    }
    if (lastSeen === null || event.at > lastSeen) {
      lastSeen = event.at;
    }
  }
  return { firstSeen, lastSeen };
}

/**
 * Fills the defaults of one raw issue row.
 *
 * @param raw - The row as the server sent it.
 * @returns The issue view the page renders.
 */
export function toIssueView(raw: RawIssueRow): IssueView {
  const events = (raw.events ?? []).map(toIssueEventView);
  const seen = eventSeenSpan(events);
  const isIdea = raw.isIdea ?? events.some((event) => event.kind === 'idea');
  return {
    id: raw.id,
    fingerprint: raw.fingerprint,
    title: raw.title,
    code: raw.code ?? null,
    nodeKind: raw.nodeKind ?? null,
    presetFamily: raw.presetFamily ?? null,
    state: raw.state ?? 'open',
    count: raw.count ?? events.length,
    firstSeen: raw.firstSeen ?? seen.firstSeen,
    lastSeen: raw.lastSeen ?? seen.lastSeen,
    verdictBy: raw.verdictBy ?? null,
    verdictNote: raw.verdictNote ?? null,
    fixCommit: raw.fixCommit ?? null,
    fixTest: raw.fixTest ?? null,
    duplicateOf: raw.duplicateOf ?? null,
    events,
    nearDuplicates: raw.nearDuplicates ?? [],
    isIdea,
    needsOwnerVerdict: raw.needsOwnerVerdict ?? isIdea,
  };
}

/**
 * Maps one raw issue row to an update patch, keeping only the fields the
 * reply actually carried. A narrow verdict reply
 * (`{id, fingerprint, title, state, count}`) therefore cannot erase the
 * events, near duplicates or audit fields an existing row already showed.
 *
 * @param raw - The row as the server sent it.
 * @returns The patch with omitted fields left undefined.
 */
export function toIssueViewPatch(raw: RawIssueRow): IssueViewPatch {
  const events = raw.events === undefined ? undefined : raw.events.map(toIssueEventView);
  const seen = events === undefined ? undefined : eventSeenSpan(events);
  const isIdea =
    raw.isIdea ??
    (events === undefined ? undefined : events.some((event) => event.kind === 'idea'));
  const count = raw.count ?? (events === undefined ? undefined : events.length);
  const firstSeen = raw.firstSeen ?? seen?.firstSeen;
  const lastSeen = raw.lastSeen ?? seen?.lastSeen;
  const needsOwnerVerdict = raw.needsOwnerVerdict ?? isIdea;
  return {
    id: raw.id,
    fingerprint: raw.fingerprint,
    title: raw.title,
    ...(raw.code === undefined ? {} : { code: raw.code }),
    ...(raw.nodeKind === undefined ? {} : { nodeKind: raw.nodeKind }),
    ...(raw.presetFamily === undefined ? {} : { presetFamily: raw.presetFamily }),
    ...(raw.state === undefined ? {} : { state: raw.state }),
    ...(count === undefined ? {} : { count }),
    ...(firstSeen === undefined ? {} : { firstSeen }),
    ...(lastSeen === undefined ? {} : { lastSeen }),
    ...(raw.verdictBy === undefined ? {} : { verdictBy: raw.verdictBy }),
    ...(raw.verdictNote === undefined ? {} : { verdictNote: raw.verdictNote }),
    ...(raw.fixCommit === undefined ? {} : { fixCommit: raw.fixCommit }),
    ...(raw.fixTest === undefined ? {} : { fixTest: raw.fixTest }),
    ...(raw.duplicateOf === undefined ? {} : { duplicateOf: raw.duplicateOf }),
    ...(events === undefined ? {} : { events }),
    ...(raw.nearDuplicates === undefined ? {} : { nearDuplicates: raw.nearDuplicates }),
    ...(isIdea === undefined ? {} : { isIdea }),
    ...(needsOwnerVerdict === undefined ? {} : { needsOwnerVerdict }),
  };
}

/**
 * Schema for the issues list result: the named wrapper the frozen route
 * answers or a bare list.
 */
export const IssuesResultSchema = z.union([
  z.object({ issues: z.array(IssueRowSchema) }),
  z.array(IssueRowSchema),
]);

/**
 * Schema for a verdict result: the row bare or wrapped under `issue`.
 */
export const IssueResultSchema = z.union([z.object({ issue: IssueRowSchema }), IssueRowSchema]);

/**
 * Schema for the flag result: the created event id.
 */
export const FlagResultSchema = z.object({ id: z.string().min(1) });
