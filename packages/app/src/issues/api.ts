import { z } from 'zod';

import { ApiError } from '../api/client.js';
import type { FetchLike } from '../api/client.js';
import { ApiFindingSchema, CLIENT_FAILURE_CODE, CLIENT_FAILURE_KEYS } from '../api/findings.js';
import type { ApiFinding } from '../api/findings.js';
import { isAppLanguage, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import {
  FlagResultSchema,
  IssueResultSchema,
  IssuesResultSchema,
  toIssueView,
  toIssueViewPatch,
} from './issue-rows.js';
import type { FlagProblemDraft, IssueVerdictDraft, IssueView, IssueViewPatch } from './types.js';

/**
 * The typed issues API (task P13.09): the frozen routes of
 * `plan/architecture.md` section 12 (`GET /api/issues`,
 * `POST /api/issues/:id/verdict`, `POST /api/issue-events`), parsed at
 * the boundary with zod. The list route currently answers a narrow row
 * (id, fingerprint, title, state, count); events, near duplicates and
 * audit fields are optional here, so a richer reply from a later server
 * passes through and a narrow one still renders.
 */

/**
 * The issue calls the page and the flag button make.
 */
export interface IssuesApi {
  /** Lists every issue row, grouped or not. */
  listIssues(): Promise<IssueView[]>;
  /** Records one owner verdict and returns the fields the reply carried. */
  recordVerdict(issueId: string, draft: IssueVerdictDraft): Promise<IssueViewPatch>;
  /** Records one person flag on a frame. */
  flagProblem(draft: FlagProblemDraft): Promise<{ id: string }>;
}

/**
 * The narrow flag call the player button needs, so a player can mount it
 * without the full page API.
 */
export interface FlagProblemApi {
  /** Records one person flag on a frame. */
  flagProblem(draft: FlagProblemDraft): Promise<{ id: string }>;
}

/**
 * Options for {@link createIssuesApiClient}.
 */
export interface IssuesApiClientOptions {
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
 * Creates the issues API client.
 *
 * @param options - Base URL and optional fetch and language.
 * @returns The issues client.
 */
export function createIssuesApiClient(options: IssuesApiClientOptions): IssuesApi {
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
   * Calls one issues route and parses its envelope, turning every failure
   * mode into an {@link ApiError} with findings.
   *
   * @param path - Route path, for example `/api/issues`.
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
    async listIssues() {
      const result = await call('/api/issues', IssuesResultSchema);
      const rows = Array.isArray(result) ? result : result.issues;
      return rows.map(toIssueView);
    },
    async recordVerdict(issueId, draft) {
      const note = draft.note.trim();
      const duplicateOf = draft.duplicateOf?.trim();
      const result = await call(
        `/api/issues/${encodeURIComponent(issueId)}/verdict`,
        IssueResultSchema,
        {
          method: 'POST',
          body: {
            verdict: draft.verdict,
            ...(note === '' ? {} : { note }),
            ...(duplicateOf === undefined || duplicateOf === '' ? {} : { duplicateOf }),
          },
        },
      );
      return toIssueViewPatch('issue' in result ? result.issue : result);
    },
    async flagProblem(draft) {
      const data: Record<string, string> = {};
      if (draft.page !== undefined && draft.page !== '') {
        data.page = draft.page;
      }
      if (draft.stillMedia !== undefined) {
        data.stillMedia = draft.stillMedia;
      }
      const result = await call('/api/issue-events', FlagResultSchema, {
        method: 'POST',
        body: {
          source: 'person',
          kind: draft.kind,
          text: draft.text.trim(),
          edit: draft.editId,
          ...(draft.runId === undefined ? {} : { run: draft.runId }),
          frame: draft.frame,
          ...(Object.keys(data).length === 0 ? {} : { data }),
        },
      });
      return result;
    },
  };
}
