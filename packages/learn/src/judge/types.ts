/**
 * Judge value types and vocabularies (P13.02; `plan/architecture.md`
 * section 11 `judge_scores` and `plan/factory.md` section 5). The
 * vocabularies mirror the frozen station names, the server drafter's
 * judged stations and the stored review output. `@cutwright/learn` stays
 * the thinnest package, so it declares the shapes it reads and writes
 * here without importing another workspace package.
 */

/**
 * Stations the judge scores (`plan/factory.md` section 5; P13.02). The
 * script, takes and rough-cut stations have no visual draft to judge.
 */
export const JUDGE_STATIONS = ['look', 'captions', 'graphics-sound', 'final'] as const;

/**
 * One station the judge scores.
 */
export type JudgeStation = (typeof JUDGE_STATIONS)[number];

/**
 * Decisions an approver can make on a judged station. `approve` accepts
 * the draft; the others send it back or change it.
 */
export const JUDGE_APPROVER_DECISIONS = [
  'approve',
  'request-changes',
  'redo',
  'direct-change',
] as const;

/**
 * One approver decision that settles a judge score.
 */
export type JudgeApproverDecision = (typeof JUDGE_APPROVER_DECISIONS)[number];

/** Lowest score the judge may return. */
export const JUDGE_MIN_SCORE = 0;

/** Highest score the judge may return. */
export const JUDGE_MAX_SCORE = 10;

/**
 * One concrete problem the judge found in a draft: where the problem
 * sits, what is wrong, and the playbook or rubric rule it breaks.
 * Frames are whole numbers and the range is end exclusive (C3).
 */
export interface JudgeProblem {
  /** What is wrong, in plain words. */
  message: string;
  /** First frame of the problem range, inclusive. */
  startFrame: number;
  /** Frame after the problem range, exclusive; after `startFrame`. */
  endFrame: number;
  /** The playbook or rubric rule the draft breaks. */
  rule: string;
}

/**
 * Validated output of one judge run (`score` from 0 to 10 and the
 * problems found; an empty list means the judge accepted the draft).
 */
export interface JudgeOutput {
  /** Overall score from 0 to 10. */
  score: number;
  /** Concrete problems, empty when the judge found none. */
  problems: JudgeProblem[];
}

/**
 * One validation problem found in judge output or its JSON text.
 */
export interface JudgeOutputIssue {
  /** Path of the offending value, such as `problems[0].rule`. */
  path: string;
  /** One sentence on what is wrong. */
  message: string;
}

/**
 * Result of validating judge output: the validated value or every issue
 * found, so recorded outputs fail with every problem at once.
 */
export type JudgeOutputValidation =
  { ok: true; value: JudgeOutput } | { ok: false; issues: JudgeOutputIssue[] };

/**
 * One still supplied to the judge, with its frame range and image
 * bytes or text. The name is shown in the prompt; the data is what a
 * vision model sees.
 */
export interface JudgeStill {
  /** Still file name, shown to the model and used for sorting. */
  name: string;
  /** Still bytes, or its UTF-8 text when the caller holds text. */
  data: string | Uint8Array;
  /** First frame the still depicts. */
  startFrame: number;
  /** Frame after the still range, exclusive. */
  endFrame: number;
}

/**
 * One station note as the judge reads it: its range or anchor frame,
 * reference, topic and text. A resolved note is omitted from the judge
 * bundle because its question was answered.
 */
export interface JudgeNote {
  /** Stored note id. */
  id: string;
  /** What the note points at. */
  scope: 'range' | 'frame' | 'caption' | 'take' | 'station';
  /** First frame or anchor frame, for range and frame notes. */
  startFrame?: number | undefined;
  /** End frame, for range notes. */
  endFrame?: number | undefined;
  /** Caption line or take id, for caption and take notes. */
  ref?: string | undefined;
  /** Optional note topic. */
  topic?: string | undefined;
  /** Note text, in plain words. */
  text: string;
  /** Version that resolved the note, or null while it is open. */
  resolvedByVersionId?: string | null | undefined;
  /** Creation time, used for deterministic ordering. */
  createdAt?: string | undefined;
}

/**
 * Location fields of one QA finding that the judge sees. Mirrors the
 * relevant part of `Location` in `@cutwright/core`.
 */
export interface JudgeQaLocation {
  /** Frame the finding points at, when known. */
  frame?: number | undefined;
  /** Seconds the finding points at, when known. */
  seconds?: number | undefined;
  /** File the finding names, when known. */
  file?: string | undefined;
}

/**
 * One QA report finding supplied to the judge (lint, check, export QA
 * or cue QA), mirroring the fields of `Finding` in `@cutwright/core`.
 */
export interface JudgeQaFinding {
  /** Finding code such as `CR-E1104`. */
  code: string;
  /** Finding severity. */
  severity: 'error' | 'warning' | 'info';
  /** What is wrong. */
  message: string;
  /** How to fix it. */
  hint: string;
  /** Where it happened, when known. */
  location?: JudgeQaLocation | undefined;
  /** Open detail record, when known. */
  data?: Record<string, unknown> | undefined;
}

/**
 * Inputs for one judge bundle: the draft identity, the playbook and
 * format rubric, the draft stills, the station notes and the QA reports.
 */
export interface JudgeBundleInput {
  /** Edit being judged. */
  editId: string;
  /** Station row id being judged. */
  stationId: string;
  /** Station name being judged. */
  station: JudgeStation;
  /** Draft version the stills came from. */
  versionId: string;
  /** Full format playbook text. */
  playbookText: string;
  /** Format judge rubric text. */
  rubricText: string;
  /** Explicit rubric version; derived from playbook and rubric when absent. */
  rubricVersion?: string | undefined;
  /** Station notes; resolved notes are dropped. */
  notes?: readonly JudgeNote[] | undefined;
  /** Draft stills at cuts, note ranges and anchors. */
  stills?: readonly JudgeStill[] | undefined;
  /** QA reports of the draft. */
  qaFindings?: readonly JudgeQaFinding[] | undefined;
}

/**
 * One assembled judge bundle: the parts a vision judge reads plus the
 * deterministic prompt text with the output contract.
 */
export interface JudgeBundle {
  /** Edit being judged. */
  editId: string;
  /** Station row id being judged. */
  stationId: string;
  /** Station name being judged. */
  station: JudgeStation;
  /** Draft version the stills came from. */
  versionId: string;
  /** Rubric version stored on the score row. */
  rubricVersion: string;
  /** Full format playbook text. */
  playbookText: string;
  /** Format judge rubric text. */
  rubricText: string;
  /** Open notes, oldest first. */
  notes: JudgeNote[];
  /** Stills sorted by name, with their bytes or text. */
  stills: JudgeStill[];
  /** QA findings sorted by frame, code and message. */
  qaFindings: JudgeQaFinding[];
  /** Deterministic prompt text handed to the judge agent. */
  promptText: string;
}

/**
 * One `judge_scores` row (`plan/architecture.md` section 11).
 */
export interface JudgeScoreRow {
  /** Row id (UUID). */
  id: string;
  /** Station the score belongs to. */
  stationId: string;
  /** Draft version the judge scored. */
  versionId: string;
  /** Rubric version the judge scored against. */
  rubricVersion: string;
  /** Judge score from 0 to 10. */
  score: number;
  /** Problems the judge reported. */
  problems: JudgeProblem[];
  /** Null until a person decides the station. */
  agreedWithApprover: boolean | null;
  /** When the score was recorded (ISO 8601). */
  createdAt: string;
}

/**
 * Input for {@link JudgeScoreTable.recordScore}: the stored columns
 * plus the format and station context agreement grouping needs (the
 * database join supplies the same context from `stations` and `edits`).
 */
export interface JudgeScoreInput {
  /** Row id override; the table mints one when absent. */
  id?: string | undefined;
  /** Format the station's edit belongs to. */
  formatId: string;
  /** Station name, for agreement by station. */
  station: JudgeStation;
  /** Station row id. */
  stationId: string;
  /** Draft version the judge scored. */
  versionId: string;
  /** Rubric version the judge scored against. */
  rubricVersion: string;
  /** Judge score from 0 to 10. */
  score: number;
  /** Problems the judge reported. */
  problems: readonly JudgeProblem[];
  /** Record time override; the table clock stamps one when absent. */
  createdAt?: string | undefined;
}

/**
 * Input for {@link JudgeScoreTable.recordApproverDecision}: the
 * approver's decision on one judged draft version.
 */
export interface JudgeApproverDecisionInput {
  /** Station row id the decision belongs to. */
  stationId: string;
  /** Draft version the approver decided. */
  versionId: string;
  /** What the approver decided. */
  decision: JudgeApproverDecision;
}

/**
 * Context needed to group agreement rates by format and station.
 */
export interface JudgeScoreContext {
  /** Format the station's edit belongs to. */
  formatId: string;
  /** Station name the score belongs to. */
  station: JudgeStation;
}

/**
 * One settled decision used to compute agreement rates.
 */
export interface JudgeAgreementSample {
  /** Format the station's edit belongs to. */
  formatId: string;
  /** Station name the score belongs to. */
  station: JudgeStation;
  /** Whether the judge's verdict matched the approver's decision. */
  agreedWithApprover: boolean;
}

/**
 * Agreement numbers for one group: overall, one format, one station or
 * one format and station pair.
 */
export interface JudgeAgreementRate {
  /** Decided scores counted in this group. */
  total: number;
  /** Decided scores where the judge matched the approver. */
  agreed: number;
  /** Decided scores where the judge differed from the approver. */
  disagreed: number;
  /** Agreement fraction from 0 to 1, or null when no decision is counted. */
  rate: number | null;
  /** Agreement shown as a percentage, or `n/a` when no decision is counted. */
  display: string;
}

/**
 * Agreement report over seeded or stored past decisions: overall, per
 * format, per station and per format and station pair.
 */
export interface JudgeAgreementReport {
  /** Agreement over every decided score. */
  overall: JudgeAgreementRate;
  /** Agreement per format id, keys sorted. */
  byFormat: Record<string, JudgeAgreementRate>;
  /** Agreement per station, only stations with decided scores. */
  byStation: Partial<Record<JudgeStation, JudgeAgreementRate>>;
  /** Agreement per format id then station, keys sorted. */
  byFormatStation: Record<string, Partial<Record<JudgeStation, JudgeAgreementRate>>>;
}

/**
 * Persistence for the `judge_scores` table. The in-memory
 * implementation serves tests and the dev server; a PostgreSQL adapter
 * over `packages/db` replaces it without changing the table logic.
 */
export interface JudgeScoreStore {
  /**
   * Inserts one score row.
   *
   * @param row - The complete row to store.
   * @returns The stored row.
   */
  insert(row: JudgeScoreRow): Promise<JudgeScoreRow>;
  /**
   * Sets `agreed_with_approver` on one stored row.
   *
   * @param id - Score row id to update.
   * @param agreedWithApprover - Whether the judge matched the approver.
   * @returns The updated row, or undefined when the id is unknown.
   */
  updateAgreement(id: string, agreedWithApprover: boolean): Promise<JudgeScoreRow | undefined>;
  /**
   * Lists every stored row in insertion order.
   *
   * @returns A copy of the stored rows.
   */
  list(): Promise<JudgeScoreRow[]>;
}

/**
 * The subset of the judge score table the judge step needs to persist
 * a score: one method, so a test or caller can pass the table itself or
 * a recording fake.
 */
export interface JudgeScoreRecorder {
  /**
   * Records one judge score row.
   *
   * @param input - Score, problems, rubric version and context.
   * @returns The stored row.
   */
  recordScore(input: JudgeScoreInput): Promise<JudgeScoreRow>;
}

/**
 * Knobs for {@link JudgeScoreTable}: persistence, clock and id factory.
 * Every field has a safe default, so tests pin only what they need.
 */
export interface JudgeScoreTableOptions {
  /** Persistence; a fresh in-memory store when unset. */
  store?: JudgeScoreStore;
  /** Clock for score rows. */
  now?: () => Date;
  /** Id factory for new score rows. */
  idFactory?: () => string;
}
