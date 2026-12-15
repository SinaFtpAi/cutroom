import { invalidIssueRequest, issueError, issueNotFound } from './errors.js';
import type { IssueActor, IssueVerdictInput, MergeIssuesInput } from './inputs.js';
import type { IssuePatch, IssueRow } from './rows.js';
import type { IssueStore } from './store.js';
import { maxTimestamp, minTimestamp } from './timestamps.js';
import { ISSUE_OWNER_VERDICT_CODE } from './vocabularies.js';

/**
 * Verdict and merge logic (P13.03 b): applies fix, wontfix, needs-info,
 * duplicate and fixed decisions, enforces the idea owner rule, and
 * prevents a second duplicate verdict from folding the same count into
 * the primary twice.
 */

/**
 * Tests whether an actor holds the owner role, the only role allowed to
 * decide an idea issue (factory section 7, constitution C14).
 *
 * @param actor - Account recording a verdict.
 * @returns True for an owner or instance admin flagged as owner.
 */
function actorIsOwner(actor: IssueActor): boolean {
  return actor.isOwner === true || actor.role === 'owner';
}

/**
 * Trims a verdict note and turns an absent or blank note into null.
 *
 * @param note - Optional note text.
 * @returns The trimmed note, or null.
 */
function normalizedNote(note: string | undefined): string | null {
  const trimmed = note?.trim();
  return trimmed === undefined || trimmed === '' ? null : trimmed;
}

/**
 * Loads one issue or throws CR-E9801 when unknown.
 *
 * @param store - Issue store.
 * @param issueId - Issue to read.
 * @returns The stored issue row.
 */
async function requireIssue(store: IssueStore, issueId: string): Promise<IssueRow> {
  const issue = await store.getIssue(issueId);
  if (issue === undefined) {
    throw issueNotFound(issueId, 'issue');
  }
  return issue;
}

/**
 * Applies one patch to an existing issue or throws CR-E9801 when it
 * vanished between the read and the update.
 *
 * @param store - Issue store.
 * @param issueId - Issue to patch.
 * @param patch - Closed set of fields to change.
 * @returns The updated issue row.
 */
async function updateExisting(
  store: IssueStore,
  issueId: string,
  patch: IssuePatch,
): Promise<IssueRow> {
  const updated = await store.updateIssue(issueId, patch);
  if (updated === undefined) {
    throw issueNotFound(issueId, 'issue');
  }
  return updated;
}

/**
 * Checks the actor id and the owner-only idea rule before a verdict is
 * applied.
 *
 * @param store - Issue store.
 * @param issueId - Issue being decided.
 * @param actor - Account recording the decision.
 */
async function assertVerdictActor(
  store: IssueStore,
  issueId: string,
  actor: IssueActor,
): Promise<void> {
  if (actor.userId.trim() === '') {
    throw invalidIssueRequest(
      'An issue verdict needs the account id of the person who recorded it.',
      'Pass the signed-in account id as the verdict actor.',
    );
  }
  const events = await store.listEventsForIssue(issueId);
  const isIdea = events.some((event) => event.kind === 'idea');
  if (isIdea && !actorIsOwner(actor)) {
    throw issueError(
      ISSUE_OWNER_VERDICT_CODE,
      `Issue ${issueId} is an idea and needs the owner's verdict.`,
      'Ask a project owner to decide this idea; agents never apply ideas alone.',
      { issueId },
    );
  }
}

/**
 * Applies the `fixed` decision once its commit and regression test are
 * present.
 *
 * @param store - Issue store.
 * @param issueId - Issue being closed as fixed.
 * @param input - Verdict input carrying actor, commit and test path.
 * @param note - Normalized note or null.
 * @returns The updated issue row.
 */
async function applyFixedVerdict(
  store: IssueStore,
  issueId: string,
  input: IssueVerdictInput,
  note: string | null,
): Promise<IssueRow> {
  const fixCommit = input.fixCommit?.trim() ?? '';
  const fixTest = input.fixTest?.trim() ?? '';
  if (fixCommit === '' || fixTest === '') {
    throw invalidIssueRequest(
      'Marking an issue fixed needs both a commit and a regression test path.',
      'Pass the commit SHA and the test path that guards the fix.',
      { issueId, fixCommit, fixTest },
    );
  }
  return updateExisting(store, issueId, {
    state: 'fixed',
    verdictBy: input.actor.userId,
    verdictNote: note,
    fixCommit,
    fixTest,
    duplicateOf: null,
  });
}

/**
 * Validates the duplicate target id and refuses a self-reference.
 *
 * @param issue - Issue receiving the duplicate verdict.
 * @param input - Verdict input with the primary id.
 * @returns The trimmed primary issue id.
 */
function duplicatePrimaryId(issue: IssueRow, input: IssueVerdictInput): string {
  const primaryId = input.duplicateOf?.trim() ?? '';
  if (primaryId === '' || primaryId === issue.id) {
    throw invalidIssueRequest(
      'A duplicate verdict needs the id of a different primary issue.',
      'Pass --duplicate-of with the id of the issue this one duplicates.',
      { issueId: issue.id, duplicateOf: primaryId },
    );
  }
  return primaryId;
}

/**
 * Loads the duplicate target and refuses a primary that is itself a
 * duplicate.
 *
 * @param store - Issue store.
 * @param primaryId - Target issue id.
 * @param issueId - Duplicate issue id for error context.
 * @returns The primary issue row.
 */
async function requireDuplicatePrimary(
  store: IssueStore,
  primaryId: string,
  issueId: string,
): Promise<IssueRow> {
  const primary = await store.getIssue(primaryId);
  if (primary === undefined) {
    throw issueNotFound(primaryId, 'primary issue');
  }
  if (primary.state === 'duplicate') {
    throw invalidIssueRequest(
      `Issue ${primaryId} is itself a duplicate.`,
      'Point the duplicate at the primary issue instead of another duplicate.',
      { issueId, duplicateOf: primaryId },
    );
  }
  return primary;
}

/**
 * Applies a duplicate verdict: checks the primary target, links the
 * duplicate, and folds the duplicate's count, seen times and events
 * into the primary exactly once. A repeat of the same duplicate verdict
 * returns the existing row without folding the count again.
 *
 * @param store - Issue store.
 * @param issue - Duplicate issue row.
 * @param input - Verdict input carrying the primary id.
 * @returns The updated duplicate row.
 */
async function markDuplicate(
  store: IssueStore,
  issue: IssueRow,
  input: IssueVerdictInput,
): Promise<IssueRow> {
  const primaryId = duplicatePrimaryId(issue, input);
  if (issue.state === 'duplicate') {
    if (issue.duplicateOf === primaryId) {
      return issue;
    }
    throw invalidIssueRequest(
      `Issue ${issue.id} is already a duplicate of ${issue.duplicateOf ?? 'another issue'}.`,
      'Reopen it with another verdict before pointing it at a different primary.',
      { issueId: issue.id, duplicateOf: primaryId },
    );
  }
  const primary = await requireDuplicatePrimary(store, primaryId, issue.id);
  const note = normalizedNote(input.note);
  const updatedDuplicate = await updateExisting(store, issue.id, {
    state: 'duplicate',
    verdictBy: input.actor.userId,
    verdictNote: note,
    fixCommit: null,
    fixTest: null,
    duplicateOf: primary.id,
  });
  await updateExisting(store, primary.id, {
    count: primary.count + issue.count,
    firstSeen: minTimestamp(primary.firstSeen, issue.firstSeen),
    lastSeen: maxTimestamp(primary.lastSeen, issue.lastSeen),
  });
  await store.moveEvents(issue.id, primary.id);
  return updatedDuplicate;
}

/**
 * Applies one verdict or closing decision on an issue. `wontfix`
 * requires a reason, `duplicate` requires a different existing
 * primary, `fixed` requires a commit and a regression test path, and
 * an `idea` issue always needs an owner's verdict.
 *
 * @param store - Issue store.
 * @param issueId - Issue to decide.
 * @param input - Verdict, actor and required extras.
 * @returns The updated issue row.
 * @throws {IssueError} CR-E9801 when the issue or duplicate target is
 *   missing; CR-E9802 for an incomplete verdict; CR-E9803 when a
 *   non-owner decides an idea issue.
 */
export async function applyIssueVerdict(
  store: IssueStore,
  issueId: string,
  input: IssueVerdictInput,
): Promise<IssueRow> {
  const issue = await requireIssue(store, issueId);
  await assertVerdictActor(store, issueId, input.actor);
  const note = normalizedNote(input.note);
  switch (input.verdict) {
    case 'fix':
    case 'needs-info':
      return updateExisting(store, issueId, {
        state: input.verdict,
        verdictBy: input.actor.userId,
        verdictNote: note,
        fixCommit: null,
        fixTest: null,
        duplicateOf: null,
      });
    case 'wontfix': {
      if (note === null) {
        throw invalidIssueRequest(
          'A wontfix verdict needs a reason.',
          'Pass a plain reason with the verdict so the audit keeps why it was closed.',
          { issueId },
        );
      }
      return updateExisting(store, issueId, {
        state: 'wontfix',
        verdictBy: input.actor.userId,
        verdictNote: note,
        fixCommit: null,
        fixTest: null,
        duplicateOf: null,
      });
    }
    case 'duplicate':
      return markDuplicate(store, issue, input);
    case 'fixed':
      return applyFixedVerdict(store, issueId, input, note);
    default: {
      const unknownVerdict: never = input.verdict;
      throw invalidIssueRequest(
        `Unknown issue verdict '${String(unknownVerdict)}'.`,
        'Use one of fix, wontfix, duplicate, needs-info or fixed.',
      );
    }
  }
}

/**
 * Merges one issue into another as its duplicate.
 *
 * @param store - Issue store.
 * @param sourceId - Duplicate issue to close.
 * @param targetId - Existing primary issue.
 * @param input - Actor and optional merge note.
 * @returns The updated duplicate row.
 */
export function mergeIssueInto(
  store: IssueStore,
  sourceId: string,
  targetId: string,
  input: MergeIssuesInput,
): Promise<IssueRow> {
  return applyIssueVerdict(store, sourceId, {
    verdict: 'duplicate',
    duplicateOf: targetId,
    actor: input.actor,
    ...(input.note === undefined ? {} : { note: input.note }),
  });
}
