import type { Note, NoteInput } from '@cutwright/schema';
import { z } from 'zod';

import { ApiError } from '../../api/client.js';
import type { FetchLike } from '../../api/client.js';
import { ApiFindingSchema, CLIENT_FAILURE_CODE, CLIENT_FAILURE_KEYS } from '../../api/findings.js';
import type { ApiFinding } from '../../api/findings.js';
import { isAppLanguage, translate } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import { createStationApiClient } from '../../station/api.js';
import type { ApproveResult, StationApi, StationApiClientOptions } from '../../station/api.js';

/**
 * The final station API client (task P10.09, F-116): the frozen
 * station routes of `plan/architecture.md` section 12 for a reopen
 * note (`POST /api/stations/:id/notes`) and final approval
 * (`POST /api/stations/:id/approve`), plus the read-back after final
 * approval from the frozen edit routes (`GET /api/edits/:id` and
 * `GET /api/edits/:id/versions`) so the caller sees the edit marked
 * done with its final version (P9.13).
 *
 * The station calls reuse `createStationApiClient` instead of
 * duplicating its envelope handling; only the two read-back routes
 * are parsed here, tolerantly accepting a bare value or a named
 * wrapper. Every failure is an {@link ApiError} carrying findings,
 * so no stack trace reaches the caller.
 */

/**
 * The edit states the API returns for the final read-back
 * (`edits.state` of `plan/architecture.md` section 11).
 */
export type FinalEditState = 'intake' | 'in-line' | 'done' | 'archived';

/**
 * One edit version row read after final approval
 * (`edit_versions`, section 11). Fields stay optional when an older
 * server row omits them, while the id, author, reason and creation
 * time the screen may show parse when present.
 */
export interface FinalEditVersionView {
  /** Version id. */
  id: string;
  /** Owning edit id. */
  editId?: string | undefined;
  /** Parent version id, or null for the root version. */
  parentId?: string | null | undefined;
  /** SHA-256 of the version spec. */
  specSha256?: string | undefined;
  /** Actor that wrote the version. */
  author?: string | undefined;
  /** Why the version exists. */
  reason?: string | undefined;
  /** ISO 8601 creation time. */
  createdAt?: string | undefined;
}

/**
 * What final approval leaves behind: the approved station state,
 * the edit marked done, and its newest version (the final version).
 * Read-back fields stay empty and read-back failures ride in
 * `readBackFindings` when the server approved the station but a
 * follow-up read failed, because the approval itself already happened.
 */
export interface FinalApprovalOutcome extends ApproveResult {
  /** The edit's state after approval, from `GET /api/edits/:id`. */
  editState?: FinalEditState | undefined;
  /** The newest edit version, the final version, when one exists. */
  finalVersion?: FinalEditVersionView | undefined;
  /** Findings from a failed post-approval read-back, when any. */
  readBackFindings?: ApiFinding[] | undefined;
}

/**
 * The one call the reopen note form makes: add a note to the
 * station the note names so the server reopens that station.
 */
export interface FinalReopenNoteApi {
  /**
   * Adds a note to one station.
   *
   * @param stationId - Target station id.
   * @param input - The note input.
   * @returns The stored note.
   */
  addNote(stationId: string, input: NoteInput): Promise<Note>;
}

/**
 * The final station client: every station route the frame uses,
 * plus the final approval call that reads the edit and version back.
 */
export interface FinalStationApi extends StationApi {
  /**
   * Approves the final station, then reads the edit state and the
   * newest version so the caller can confirm the edit is done with
   * its final version.
   *
   * @param stationId - Final station id.
   * @param editId - Owning edit id.
   * @returns The approval result with the edit state and final version.
   */
  approveFinal(stationId: string, editId: string): Promise<FinalApprovalOutcome>;
}

/**
 * Options for {@link createFinalStationApiClient}: the same options
 * as the shared station client.
 */
export type FinalStationApiClientOptions = StationApiClientOptions;

/**
 * Boundary schema for one edit state.
 */
const FinalEditStateSchema = z.enum(['intake', 'in-line', 'done', 'archived']);

/**
 * Boundary schema for one edit row, narrowed to the id and state the
 * final read-back needs.
 */
const FinalEditSchema = z.object({
  id: z.string().min(1),
  state: FinalEditStateSchema,
});

/**
 * Boundary schema for an edit result: a bare edit or its `{edit}`
 * wrapper.
 */
const FinalEditResultSchema = z.union([z.object({ edit: FinalEditSchema }), FinalEditSchema]);

/**
 * Boundary schema for one edit version row.
 */
const FinalEditVersionSchema = z.object({
  id: z.string().min(1),
  editId: z.string().min(1).optional(),
  parentId: z.string().min(1).nullable().optional(),
  specSha256: z.string().min(1).optional(),
  author: z.string().min(1).optional(),
  reason: z.string().optional(),
  createdAt: z.string().min(1).optional(),
});

/**
 * Boundary schema for a versions result: a `{versions}` wrapper or a
 * bare list.
 */
const FinalVersionsResultSchema = z.union([
  z.object({ versions: z.array(FinalEditVersionSchema) }),
  z.array(FinalEditVersionSchema),
]);

/**
 * Creates the final station API client.
 *
 * @param options - Base URL and optional fetch and language.
 * @returns The final station client.
 */
export function createFinalStationApiClient(
  options: FinalStationApiClientOptions,
): FinalStationApi {
  const stationApi = createStationApiClient(options);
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
   * Builds the client-side finding for a failure with no server
   * finding, localised through the shell catalogue keys.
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
   * Calls one read-back route and parses its envelope, turning every
   * failure mode into an {@link ApiError} with findings.
   *
   * @param path - Route path, for example `/api/edits/edit-1`.
   * @param resultSchema - Schema for the envelope result.
   * @returns The parsed result value.
   */
  async function call<T>(path: string, resultSchema: z.ZodType<T>): Promise<T> {
    let response: { json?: () => Promise<unknown> };
    try {
      response = await fetchFn(`${options.baseUrl}${path}`);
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

  /**
   * Reads one edit row after final approval.
   *
   * @param editId - The edit id.
   * @returns The edit's state and id.
   */
  async function loadEdit(editId: string): Promise<z.infer<typeof FinalEditSchema>> {
    const encoded = encodeURIComponent(editId);
    const result = await call(`/api/edits/${encoded}`, FinalEditResultSchema);
    return 'edit' in result ? result.edit : result;
  }

  /**
   * Reads one edit's versions in write order.
   *
   * @param editId - The edit id.
   * @returns The versions.
   */
  async function loadVersions(editId: string): Promise<FinalEditVersionView[]> {
    const encoded = encodeURIComponent(editId);
    const result = await call(`/api/edits/${encoded}/versions`, FinalVersionsResultSchema);
    return Array.isArray(result) ? result : result.versions;
  }

  /**
   * Runs one post-approval read and converts its failure to findings
   * instead of throwing, so a read that fails after the server
   * already approved cannot make the caller think approval failed
   * and retry into a conflict.
   *
   * @param read - Read-back call to attempt.
   * @returns The read value, or undefined on failure, plus findings.
   */
  async function tryReadBack<T>(
    read: () => Promise<T>,
  ): Promise<{ value: T | undefined; findings: ApiFinding[] }> {
    try {
      return { value: await read(), findings: [] };
    } catch (error) {
      // call() always throws ApiError; the fallback only guards an
      // unexpected non-ApiError so approval still reports as done.
      const findings =
        error instanceof ApiError ? [...error.findings] : [clientFinding('requestFailed')];
      return { value: undefined, findings };
    }
  }

  return {
    ...stationApi,
    async approveFinal(stationId, editId) {
      const approved = await stationApi.approve(stationId);
      const editRead = await tryReadBack(() => loadEdit(editId));
      const versionsRead = await tryReadBack(() => loadVersions(editId));
      const finalVersion = versionsRead.value?.at(-1);
      const readBackFindings = [...editRead.findings, ...versionsRead.findings];
      return {
        ...approved,
        stationId: approved.stationId ?? stationId,
        ...(editRead.value === undefined ? {} : { editState: editRead.value.state }),
        ...(finalVersion === undefined ? {} : { finalVersion }),
        ...(readBackFindings.length === 0 ? {} : { readBackFindings }),
      };
    },
  };
}
