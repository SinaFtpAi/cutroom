import { z } from 'zod';

import { ApiError } from '../api/client.js';
import type { FetchLike } from '../api/client.js';
import { ApiFindingSchema, CLIENT_FAILURE_CODE, CLIENT_FAILURE_KEYS } from '../api/findings.js';
import type { ApiFinding } from '../api/findings.js';
import { isAppLanguage, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import { JUDGE_PREFERENCES, PROPOSAL_KINDS, PROPOSAL_STATES, REPLAY_METRICS } from './types.js';
import type {
  ProposalDecisionDraft,
  ProposalEvalView,
  ProposalView,
  ProposalViewPatch,
} from './types.js';

/**
 * The typed proposals API (task P13.09): the frozen routes of
 * `plan/architecture.md` section 12 (`GET /api/proposals`,
 * `POST /api/proposals/:id/decide`), parsed at the boundary with zod.
 * The list route currently answers a narrow row; evidence, change,
 * decision fields and evaluation rows are optional here, so a richer
 * reply from a later server passes through and a narrow one still
 * renders.
 */

/**
 * The proposal calls the page makes.
 */
export interface ProposalsApi {
  /** Lists every proposal with the detail a richer reply carries. */
  listProposals(): Promise<ProposalView[]>;
  /** Records one owner decision and returns the fields the reply carried. */
  decide(proposalId: string, draft: ProposalDecisionDraft): Promise<ProposalViewPatch>;
}

/**
 * Options for {@link createProposalsApiClient}.
 */
export interface ProposalsApiClientOptions {
  /** Origin of the server, or empty for same-origin (the served app). */
  baseUrl: string;
  /** Fetch to use; the browser `fetch` by default. */
  fetchFn?: FetchLike;
  /**
   * Language for the findings this client synthesises itself: a fixed
   * language or a getter for the current UI language. Default English.
   */
  language?: AppLanguage | (() => AppLanguage);
}

/**
 * Boundary schema for one replay evaluation row.
 */
const ProposalEvalRowSchema = z.object({
  id: z.string().min(1),
  proposalId: z.string().min(1),
  editId: z.string().min(1),
  station: z.string().min(1),
  metric: z.enum(REPLAY_METRICS),
  baseline: z.number().nullable().optional(),
  candidate: z.number().nullable().optional(),
  judgePreference: z.enum(JUDGE_PREFERENCES).nullable().optional(),
});

/** Inferred raw proposal evaluation row. */
type RawProposalEval = z.infer<typeof ProposalEvalRowSchema>;

/**
 * Boundary schema for one proposal row.
 */
const ProposalRowSchema = z.object({
  id: z.string().min(1),
  formatId: z.string().min(1).nullable().optional(),
  kind: z.enum(PROPOSAL_KINDS),
  title: z.string().min(1),
  change: z.record(z.string(), z.unknown()).optional(),
  evidenceEventIds: z.array(z.string().min(1)).optional(),
  state: z.enum(PROPOSAL_STATES),
  decidedBy: z.string().min(1).nullable().optional(),
  decidedNote: z.string().nullable().optional(),
  formatVersionId: z.string().min(1).nullable().optional(),
  createdAt: z.iso.datetime({ offset: true }).optional(),
  evals: z.array(ProposalEvalRowSchema).optional(),
});

/** Inferred raw proposal row. */
type RawProposalRow = z.infer<typeof ProposalRowSchema>;

/**
 * Maps one evaluation row to the page view.
 *
 * @param raw - Row as the server sent it.
 * @returns The evaluation view.
 */
function toProposalEvalView(raw: RawProposalEval): ProposalEvalView {
  return {
    id: raw.id,
    proposalId: raw.proposalId,
    editId: raw.editId,
    station: raw.station,
    metric: raw.metric,
    baseline: raw.baseline ?? null,
    candidate: raw.candidate ?? null,
    judgePreference: raw.judgePreference ?? null,
  };
}

/**
 * Fills the defaults of one raw proposal row.
 *
 * @param raw - The row as the server sent it.
 * @returns The proposal view the page renders.
 */
function toProposalView(raw: RawProposalRow): ProposalView {
  return {
    id: raw.id,
    formatId: raw.formatId ?? null,
    kind: raw.kind,
    title: raw.title,
    change: raw.change ?? {},
    evidenceEventIds: raw.evidenceEventIds ?? [],
    state: raw.state,
    decidedBy: raw.decidedBy ?? null,
    decidedNote: raw.decidedNote ?? null,
    formatVersionId: raw.formatVersionId ?? null,
    createdAt: raw.createdAt ?? '',
    evals: (raw.evals ?? []).map(toProposalEvalView),
  };
}

/**
 * Maps one raw proposal row to an update patch, keeping only the fields
 * the reply actually carried. A P13.08 decision reply omits `evals` and a
 * narrow route row omits `change`, evidence and `createdAt`, so merging
 * the reply cannot erase replay numbers or evidence already shown.
 *
 * @param raw - The row as the server sent it.
 * @returns The patch with omitted fields left undefined.
 */
function toProposalViewPatch(raw: RawProposalRow): ProposalViewPatch {
  return {
    id: raw.id,
    kind: raw.kind,
    title: raw.title,
    state: raw.state,
    ...(raw.formatId === undefined ? {} : { formatId: raw.formatId }),
    ...(raw.change === undefined ? {} : { change: raw.change }),
    ...(raw.evidenceEventIds === undefined ? {} : { evidenceEventIds: raw.evidenceEventIds }),
    ...(raw.decidedBy === undefined ? {} : { decidedBy: raw.decidedBy }),
    ...(raw.decidedNote === undefined ? {} : { decidedNote: raw.decidedNote }),
    ...(raw.formatVersionId === undefined ? {} : { formatVersionId: raw.formatVersionId }),
    ...(raw.createdAt === undefined ? {} : { createdAt: raw.createdAt }),
    ...(raw.evals === undefined ? {} : { evals: raw.evals.map(toProposalEvalView) }),
  };
}

/**
 * Schema for the proposals list result: named wrapper or bare list.
 */
const ProposalsResultSchema = z.union([
  z.object({ proposals: z.array(ProposalRowSchema) }),
  z.array(ProposalRowSchema),
]);

/**
 * Schema for a decision result: the row bare or wrapped under
 * `proposal`.
 */
const ProposalResultSchema = z.union([
  z.object({ proposal: ProposalRowSchema }),
  ProposalRowSchema,
]);

/**
 * Creates the proposals API client.
 *
 * @param options - Base URL and optional fetch and language.
 * @returns The proposals client.
 */
export function createProposalsApiClient(options: ProposalsApiClientOptions): ProposalsApi {
  const failureLanguage = (): AppLanguage => {
    const value = typeof options.language === 'function' ? options.language() : options.language;
    return isAppLanguage(value) ? value : 'en';
  };
  const fetchFn: FetchLike =
    options.fetchFn ??
    ((url, init) =>
      fetch(url, {
        credentials: 'same-origin',
        ...(init?.method === undefined ? {} : { method: init.method }),
        ...(init?.headers === undefined ? {} : { headers: init.headers }),
        ...(init?.body === undefined ? {} : { body: init.body }),
        ...(init?.signal === undefined ? {} : { signal: init.signal }),
      }));

  /**
   * Builds the client-side finding for a failure with no server finding.
   *
   * @param kind - Which local failure happened.
   * @returns One error finding with {@link CLIENT_FAILURE_CODE}.
   */
  function clientFinding(
    kind: 'network' | 'unreadable' | 'malformed' | 'noResult' | 'requestFailed',
  ): ApiFinding {
    const keys = CLIENT_FAILURE_KEYS[kind];
    return {
      code: CLIENT_FAILURE_CODE,
      severity: 'error',
      message: translate(failureLanguage(), keys.message),
      hint: translate(failureLanguage(), keys.hint),
      data: { failureKind: kind },
    };
  }

  /**
   * Calls one proposals route and parses its envelope, turning every
   * failure mode into an {@link ApiError} with findings.
   *
   * @param path - Route path, for example `/api/proposals`.
   * @param resultSchema - Schema for the envelope result.
   * @param init - Optional method and JSON body.
   * @returns The parsed result value.
   */
  async function call<T>(
    path: string,
    resultSchema: z.ZodType<T>,
    init?: { method?: string; body?: unknown },
  ): Promise<T> {
    let response: { json?: () => Promise<unknown> };
    try {
      response = await fetchFn(`${options.baseUrl}${path}`, {
        ...(init?.method === undefined ? {} : { method: init.method }),
        ...(init?.body === undefined
          ? {}
          : {
              body: JSON.stringify(init.body),
              headers: { 'Content-Type': 'application/json' },
            }),
      });
    } catch {
      throw new ApiError([clientFinding('network')]);
    }
    let raw: unknown;
    try {
      if (response.json === undefined) {
        throw new Error('The reply had no JSON body.');
      }
      raw = await response.json();
    } catch {
      throw new ApiError([clientFinding('unreadable')]);
    }
    const envelope = z
      .strictObject({
        ok: z.boolean(),
        command: z.string().min(1),
        version: z.string().min(1),
        durationMs: z.number().nonnegative(),
        result: resultSchema.optional(),
        findings: z.array(ApiFindingSchema),
      })
      .safeParse(raw);
    if (!envelope.success) {
      throw new ApiError([clientFinding('malformed')]);
    }
    if (
      !envelope.data.ok ||
      envelope.data.findings.some((finding) => finding.severity === 'error')
    ) {
      throw new ApiError(
        envelope.data.findings.length === 0
          ? [clientFinding('requestFailed')]
          : envelope.data.findings,
      );
    }
    if (envelope.data.result === undefined) {
      throw new ApiError([clientFinding('noResult')]);
    }
    return envelope.data.result;
  }

  return {
    async listProposals() {
      const result = await call('/api/proposals', ProposalsResultSchema);
      const rows = Array.isArray(result) ? result : result.proposals;
      return rows.map(toProposalView);
    },
    async decide(proposalId, draft) {
      const note = draft.note.trim();
      const result = await call(
        `/api/proposals/${encodeURIComponent(proposalId)}/decide`,
        ProposalResultSchema,
        {
          method: 'POST',
          body: {
            decision: draft.decision,
            ...(note === '' ? {} : { note }),
          },
        },
      );
      return toProposalViewPatch('proposal' in result ? result.proposal : result);
    },
  };
}
