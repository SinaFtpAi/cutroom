import { selectOpenFeedbackEvents } from './bundle.js';
import { nextScheduledLearningRun, previousScheduledLearningRun } from './config.js';
import type { LearningConfig } from './config.js';
import { LearningError, learningFinding } from './errors.js';
import type { LearningFeedbackEvent, ProposalRow } from './types.js';

/**
 * Learning-pass scheduling (P13.05; `plan/factory.md` section 6): a
 * format's learning pass runs weekly or after `learning.every_events`
 * new open events, as a background job in the agent pool so it uses
 * only idle slots.
 */

/** Why a learning pass job was scheduled. */
export type LearningPassTrigger = 'events' | 'schedule';

/** Input for checking whether one format is due a learning pass. */
export interface LearningPassDueInput {
  /** Format to check. */
  formatId: string;
  /** Parsed `factory.yaml` learning config. */
  config: LearningConfig;
  /** Feedback events of the format, and possibly other formats. */
  feedbackEvents: readonly LearningFeedbackEvent[];
  /** Existing proposals; cited events are no longer open. */
  proposals: readonly ProposalRow[];
  /** When the format's previous learning pass ran, when it did. */
  lastPassAt?: string | null | undefined;
  /** When the format was created, used before the first pass. */
  formatCreatedAt?: string | undefined;
  /** Current time; the real clock by default. */
  now?: Date | undefined;
}

/** Result of checking whether one format is due a learning pass. */
export interface LearningPassCheck {
  /** Whether a learning pass job should be queued now. */
  due: boolean;
  /** What made it due, when due. */
  trigger?: LearningPassTrigger;
  /** Open feedback event ids the pass would process. */
  openEventIds: string[];
  /** Next weekly schedule instant (ISO 8601). */
  nextScheduledAt: string;
}

/**
 * The background job payload a learning pass queues (`jobs` row
 * fields): `pool: 'agent'`, `kind: 'learning-pass'`, `background: true`
 * so the scheduler's "background uses idle slots only" rule holds
 * without a special case.
 */
export interface LearningPassJob {
  /** Job pool; learning is agent work. */
  pool: 'agent';
  /** Job kind the scheduler routes by. */
  kind: 'learning-pass';
  /** Background jobs run only when no foreground work waits. */
  background: true;
  /** Format the pass runs for. */
  formatId: string;
  /** Payload stored on the job row. */
  payload: { formatId: string; trigger: LearningPassTrigger };
}

/**
 * Counts open events created after the previous pass, or every open event
 * before the first pass. Open events left uncited by a pass (invalid
 * output, skipped rejected ideas) must not retrigger the event threshold
 * until fresh events arrive; an unreadable pass time counts no new events
 * to match the schedule branch, which treats it as not due.
 *
 * @param openEvents - Open feedback events of the format.
 * @param lastPassAt - Previous pass time (ISO 8601), when any.
 * @returns How many open events count as new since the previous pass.
 */
function countNewOpenEvents(
  openEvents: readonly LearningFeedbackEvent[],
  lastPassAt: string | null | undefined,
): number {
  if (lastPassAt === undefined || lastPassAt === null) {
    return openEvents.length;
  }
  const lastPassTime = Date.parse(lastPassAt);
  if (Number.isNaN(lastPassTime)) {
    return 0;
  }
  return openEvents.filter((event) => {
    const createdAt = Date.parse(event.createdAt);
    return !Number.isNaN(createdAt) && createdAt > lastPassTime;
  }).length;
}

/**
 * Checks whether one format is due a learning pass: after
 * `config.everyEvents` open feedback events created after the previous
 * pass (all open events before the first pass), or at the weekly
 * schedule once a prior pass is older than the latest occurrence. A
 * format with no open feedback events is never due, and open events left
 * uncited by a pass do not retrigger the threshold until new ones arrive,
 * so a quiet format spends no agent usage.
 *
 * @param input - Format, config, events, proposals, pass history and clock.
 * @returns Whether due, the trigger, open event ids and next schedule time.
 */
export function checkLearningPassDue(input: LearningPassDueInput): LearningPassCheck {
  const now = input.now ?? new Date();
  const openEvents = selectOpenFeedbackEvents(
    input.formatId,
    input.feedbackEvents,
    input.proposals,
  );
  const openEventIds = openEvents.map((event) => event.id);
  const nextScheduledAt = nextScheduledLearningRun(input.config.schedule, now).toISOString();
  if (openEvents.length === 0) {
    return { due: false, openEventIds, nextScheduledAt };
  }
  const newOpenEventCount = countNewOpenEvents(openEvents, input.lastPassAt);
  if (newOpenEventCount >= input.config.everyEvents) {
    return { due: true, trigger: 'events', openEventIds, nextScheduledAt };
  }
  const latestOccurrence = previousScheduledLearningRun(input.config.schedule, now).getTime();
  let scheduleDue: boolean;
  if (input.lastPassAt !== undefined && input.lastPassAt !== null) {
    const lastPassTime = Date.parse(input.lastPassAt);
    scheduleDue = !Number.isNaN(lastPassTime) && latestOccurrence > lastPassTime;
  } else if (input.formatCreatedAt !== undefined) {
    const createdAt = Date.parse(input.formatCreatedAt);
    scheduleDue = !Number.isNaN(createdAt) && latestOccurrence >= createdAt;
  } else {
    scheduleDue = true;
  }
  if (scheduleDue) {
    return { due: true, trigger: 'schedule', openEventIds, nextScheduledAt };
  }
  return { due: false, openEventIds, nextScheduledAt };
}

/**
 * Builds the background learning-pass job for one format. The job runs
 * in the agent pool with `background: true`, so the scheduler queues it
 * behind station work and pauses it under host pressure.
 *
 * @param formatId - Format to learn for.
 * @param trigger - Whether the weekly schedule or the event threshold triggered it.
 * @returns The background job descriptor.
 * @throws {LearningError} CR-E1104 when the format id is blank.
 */
export function buildLearningPassJob(
  formatId: string,
  trigger: LearningPassTrigger,
): LearningPassJob {
  if (formatId.trim() === '') {
    throw new LearningError(
      learningFinding('CR-E1104', {
        message: 'A learning pass job needs a format id.',
        hint: 'Pass the format id the learning pass runs for.',
      }),
    );
  }
  return {
    pool: 'agent',
    kind: 'learning-pass',
    background: true,
    formatId,
    payload: { formatId, trigger },
  };
}
