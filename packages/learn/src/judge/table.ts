import { randomUUID } from 'node:crypto';

import { computeJudgeAgreement } from './agreement.js';
import { judgeAcceptedProblems } from './schema.js';
import { InMemoryJudgeScoreStore } from './store.js';
import type {
  JudgeAgreementReport,
  JudgeAgreementSample,
  JudgeApproverDecisionInput,
  JudgeScoreContext,
  JudgeScoreInput,
  JudgeScoreRow,
  JudgeScoreStore,
  JudgeScoreTableOptions,
} from './types.js';

/**
 * The `judge_scores` table logic (P13.02; `plan/architecture.md`
 * section 11): records each judge run's score and problems, settles
 * `agreed_with_approver` when the approver decides the judged draft,
 * and computes agreement rates per format and station. The table never
 * moves a station state; the drafter loop owns station transitions and
 * the approver owns the decision.
 */
export class JudgeScoreTable {
  /** Where score rows are stored. */
  readonly #store: JudgeScoreStore;
  /** Clock for score rows. */
  readonly #now: () => Date;
  /** Id factory for new score rows. */
  readonly #idFactory: () => string;
  /**
   * Format and station context per station id, stored beside the table
   * because `judge_scores` itself has no format column. A PostgreSQL
   * adapter joins `stations`, `edits` and `formats` for the same data.
   */
  readonly #contextByStationId = new Map<string, JudgeScoreContext>();

  /**
   * @param options - Store, clock and id factory knobs.
   */
  constructor(options: JudgeScoreTableOptions = {}) {
    this.#store = options.store ?? new InMemoryJudgeScoreStore();
    this.#now = options.now ?? ((): Date => new Date());
    this.#idFactory = options.idFactory ?? randomUUID;
  }

  /**
   * Records one judge run's score and problems as a `judge_scores` row.
   * Re-validating the output is the boundary caller's job (the judge
   * step runs the schema before it gets here), so this method only
   * clones the validated values and fills id, timestamp and the null
   * agreement column.
   *
   * @param input - Score, problems, rubric version and context.
   * @returns The stored row.
   */
  async recordScore(input: JudgeScoreInput): Promise<JudgeScoreRow> {
    const row: JudgeScoreRow = {
      id: input.id ?? this.#idFactory(),
      stationId: input.stationId,
      versionId: input.versionId,
      rubricVersion: input.rubricVersion,
      score: input.score,
      problems: structuredClone([...input.problems]),
      agreedWithApprover: null,
      createdAt: input.createdAt ?? this.#now().toISOString(),
    };
    this.#contextByStationId.set(input.stationId, {
      formatId: input.formatId,
      station: input.station,
    });
    return this.#store.insert(row);
  }

  /**
   * Sets `agreed_with_approver` on the undecided score rows of one
   * station draft version when the approver decides: the judge agreed
   * when its verdict (no problems means accept; any problem means flag)
   * matched the decision (`approve` accepts, every other decision sends
   * the draft back or changes it). Rows already settled keep their
   * first decision, so replaying a decision is idempotent.
   *
   * @param input - Station, judged version and approver decision.
   * @returns The rows updated by this call, in stored order.
   */
  async recordApproverDecision(input: JudgeApproverDecisionInput): Promise<JudgeScoreRow[]> {
    const approvedByApprover = input.decision === 'approve';
    const updated: JudgeScoreRow[] = [];
    for (const row of await this.#store.list()) {
      if (
        row.stationId !== input.stationId ||
        row.versionId !== input.versionId ||
        row.agreedWithApprover !== null
      ) {
        continue;
      }
      const agreed = judgeAcceptedProblems(row.problems) === approvedByApprover;
      const saved = await this.#store.updateAgreement(row.id, agreed);
      if (saved !== undefined) {
        updated.push(saved);
      }
    }
    return updated;
  }

  /**
   * Computes the agreement report over the decided score rows, grouped
   * overall, per format, per station and per format and station pair.
   * Undecided rows are ignored; rows whose station context was never
   * recorded are skipped because they cannot be grouped.
   *
   * @returns The agreement report with shown percentage labels.
   */
  async agreement(): Promise<JudgeAgreementReport> {
    const samples: JudgeAgreementSample[] = [];
    for (const row of await this.#store.list()) {
      if (row.agreedWithApprover === null) {
        continue;
      }
      const context = this.#contextByStationId.get(row.stationId);
      if (context === undefined) {
        continue;
      }
      samples.push({
        formatId: context.formatId,
        station: context.station,
        agreedWithApprover: row.agreedWithApprover,
      });
    }
    return computeJudgeAgreement(samples);
  }

  /**
   * Lists every stored score row in insertion order.
   *
   * @returns A copy of the rows.
   */
  list(): Promise<JudgeScoreRow[]> {
    return this.#store.list();
  }
}
