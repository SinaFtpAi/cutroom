import { LearningError, learningFinding } from './errors.js';

/**
 * Learning configuration and weekly schedule arithmetic (P13.05;
 * `plan/factory.yaml` section 17 `learning`, `plan/factory.md` section
 * 6): parse the `factory.yaml` learning block and compute the weekly
 * schedule occurrences in UTC.
 */

/** Weekday names accepted by the weekly schedule string. */
export const LEARNING_SCHEDULE_DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

/** One weekday name accepted by the weekly schedule string. */
export type LearningScheduleDay = (typeof LEARNING_SCHEDULE_DAYS)[number];

/** Parsed weekly schedule: weekday and UTC time of day. */
export interface LearningSchedule {
  /** Weekday name as written in the schedule. */
  day: LearningScheduleDay;
  /** UTC hour from 0 to 23. */
  hour: number;
  /** UTC minute from 0 to 59. */
  minute: number;
}

/**
 * The parsed `learning` block of `factory.yaml` (`learning.every_events`,
 * `learning.schedule`, `learning.replay_edits`).
 */
export interface LearningConfig {
  /** Open feedback events after which a learning pass runs (default 20). */
  everyEvents: number;
  /** Weekly schedule string such as `weekly sun 03:00` (UTC). */
  schedule: string;
  /** Approved edits replayed per proposal by P13.06 (default 5). */
  replayEdits: number;
}

/** Default learning configuration from `plan/factory.md` section 17. */
export const DEFAULT_LEARNING_CONFIG: LearningConfig = {
  everyEvents: 20,
  schedule: 'weekly sun 03:00',
  replayEdits: 5,
};

/** Allowed keys of the `learning` block in `factory.yaml`. */
const LEARNING_CONFIG_KEYS = ['every_events', 'schedule', 'replay_edits'] as const;

/** Weekly schedule grammar: `weekly <day> HH:MM` in UTC. */
const WEEKLY_SCHEDULE_PATTERN = /^weekly\s+([a-z]{3})\s+([01]\d|2[0-3]):([0-5]\d)$/u;

/** Milliseconds in one UTC day. */
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Builds the config finding error every learning parser throws, using
 * the registered CR-E110x family at the `factory.yaml` key path so the
 * operator fixes the exact line.
 *
 * @param code - Registered config finding code.
 * @param keyPath - Key path into `factory.yaml`, such as `learning.schedule`.
 * @param message - One sentence naming what is wrong.
 * @param hint - One sentence naming the exact edit that fixes it.
 * @returns The error to throw.
 */
function learningConfigError(
  code: string,
  keyPath: string,
  message: string,
  hint: string,
): LearningError {
  return new LearningError(
    learningFinding(code, {
      message,
      hint,
      location: { file: 'factory.yaml', keyPath },
    }),
  );
}

/**
 * Narrows an unknown value to a plain config record.
 *
 * @param value - Parsed YAML value of the `learning` block.
 * @returns The record, or throws CR-E1102 at `learning`.
 */
function learningConfigRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw learningConfigError(
      'CR-E1102',
      'learning',
      'Expected an object at learning in factory.yaml.',
      'Set learning to an object with every_events, schedule and replay_edits.',
    );
  }
  return value as Record<string, unknown>;
}

/**
 * Reads one positive integer field of the learning config.
 *
 * @param record - Parsed learning block.
 * @param key - YAML key name.
 * @param fallback - Default when the key is absent.
 * @returns The positive integer value.
 */
function positiveIntegerField(
  record: Record<string, unknown>,
  key: 'every_events' | 'replay_edits',
  fallback: number,
): number {
  const value: unknown = record[key];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number') {
    throw learningConfigError(
      'CR-E1102',
      `learning.${key}`,
      `Expected a number at learning.${key} in factory.yaml.`,
      `Set learning.${key} to a positive whole number.`,
    );
  }
  if (!Number.isInteger(value) || value < 1) {
    throw learningConfigError(
      'CR-E1104',
      `learning.${key}`,
      `learning.${key} must be a positive whole number, got ${String(value)}.`,
      `Set learning.${key} to a positive whole number such as ${String(fallback)}.`,
    );
  }
  return value;
}

/**
 * Parses a weekly schedule string (`weekly sun 03:00`, UTC).
 *
 * @param schedule - Schedule string from `factory.yaml`.
 * @returns The parsed weekday and UTC time.
 * @throws {LearningError} CR-E1104 at `learning.schedule` when malformed.
 */
export function parseLearningSchedule(schedule: string): LearningSchedule {
  const match = WEEKLY_SCHEDULE_PATTERN.exec(schedule.trim().toLowerCase());
  const day = match?.[1];
  const hourText = match?.[2];
  const minuteText = match?.[3];
  if (
    match === null ||
    day === undefined ||
    hourText === undefined ||
    minuteText === undefined ||
    !(LEARNING_SCHEDULE_DAYS as readonly string[]).includes(day)
  ) {
    throw learningConfigError(
      'CR-E1104',
      'learning.schedule',
      `Invalid learning schedule '${schedule}'.`,
      'Write learning.schedule as weekly <sun|mon|tue|wed|thu|fri|sat> HH:MM in UTC, for example weekly sun 03:00.',
    );
  }
  return {
    day: day as LearningScheduleDay,
    hour: Number(hourText),
    minute: Number(minuteText),
  };
}

/**
 * Parses the `learning` block of `factory.yaml` (`factory.md` section 6,
 * section 17): weekly schedule, event threshold and replay count, with
 * safe defaults for absent keys. Unknown keys are rejected so a
 * misspelt key cannot silently leave a learning limit unset.
 *
 * @param value - Parsed `learning` block, or undefined for defaults.
 * @returns The validated learning config.
 * @throws {LearningError} CR-E1101 unknown key, CR-E1102 wrong type,
 *   CR-E1104 invalid value, each at its `factory.yaml` key path.
 */
export function parseLearningConfig(value: unknown = {}): LearningConfig {
  const record = value === undefined ? {} : learningConfigRecord(value);
  for (const key of Object.keys(record).sort()) {
    if (!(LEARNING_CONFIG_KEYS as readonly string[]).includes(key)) {
      throw learningConfigError(
        'CR-E1101',
        `learning.${key}`,
        `Unknown key '${key}' at learning in factory.yaml.`,
        `Remove '${key}' from learning or use one of: ${LEARNING_CONFIG_KEYS.join(', ')}.`,
      );
    }
  }
  const everyEvents = positiveIntegerField(
    record,
    'every_events',
    DEFAULT_LEARNING_CONFIG.everyEvents,
  );
  const replayEdits = positiveIntegerField(
    record,
    'replay_edits',
    DEFAULT_LEARNING_CONFIG.replayEdits,
  );
  const rawSchedule: unknown = record.schedule;
  let schedule = DEFAULT_LEARNING_CONFIG.schedule;
  if (rawSchedule !== undefined) {
    if (typeof rawSchedule !== 'string') {
      throw learningConfigError(
        'CR-E1102',
        'learning.schedule',
        'Expected a string at learning.schedule in factory.yaml.',
        'Set learning.schedule to a weekly string such as weekly sun 03:00.',
      );
    }
    parseLearningSchedule(rawSchedule);
    schedule = rawSchedule.trim().toLowerCase().replace(/\s+/gu, ' ');
  }
  return { everyEvents, schedule, replayEdits };
}

/**
 * Computes the scheduled UTC instant on or after a base date for one
 * parsed weekday and time.
 *
 * @param schedule - Parsed weekly schedule.
 * @param base - Date whose UTC calendar day starts the search.
 * @returns Candidate date at the scheduled weekday and time.
 */
function scheduledDateOnOrAfter(schedule: LearningSchedule, base: Date): Date {
  const targetDay = LEARNING_SCHEDULE_DAYS.indexOf(schedule.day);
  const dayOffset = (targetDay - base.getUTCDay() + 7) % 7;
  return new Date(
    Date.UTC(
      base.getUTCFullYear(),
      base.getUTCMonth(),
      base.getUTCDate() + dayOffset,
      schedule.hour,
      schedule.minute,
      0,
      0,
    ),
  );
}

/**
 * Returns the first weekly schedule occurrence strictly after a date.
 *
 * @param schedule - Weekly schedule string such as `weekly sun 03:00` (UTC).
 * @param after - Base instant.
 * @returns The next occurrence strictly after `after`.
 */
export function nextScheduledLearningRun(schedule: string, after: Date): Date {
  const parsed = parseLearningSchedule(schedule);
  const candidate = scheduledDateOnOrAfter(parsed, after);
  return candidate.getTime() > after.getTime()
    ? candidate
    : new Date(candidate.getTime() + 7 * MILLISECONDS_PER_DAY);
}

/**
 * Returns the latest weekly schedule occurrence at or before a date.
 *
 * @param schedule - Weekly schedule string such as `weekly sun 03:00` (UTC).
 * @param at - Instant to look back from.
 * @returns The latest occurrence at or before `at`.
 */
export function previousScheduledLearningRun(schedule: string, at: Date): Date {
  const parsed = parseLearningSchedule(schedule);
  const candidate = scheduledDateOnOrAfter(parsed, at);
  return candidate.getTime() <= at.getTime()
    ? candidate
    : new Date(candidate.getTime() - 7 * MILLISECONDS_PER_DAY);
}
