import { NoteSchema, StationNameSchema, StationStateSchema } from '@cutwright/schema';
import type { Note, NoteInput, StationState } from '@cutwright/schema';
import { z } from 'zod';

import { ApiError } from '../api/client.js';
import type { FetchLike } from '../api/client.js';
import { ApiFindingSchema, CLIENT_FAILURE_CODE, CLIENT_FAILURE_KEYS } from '../api/findings.js';
import type { ApiFinding } from '../api/findings.js';
import { isAppLanguage, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import type { StationHoldView, StationSummary } from './types.js';

/**
 * The typed station API (task P10.03): the frozen station routes of
 * `plan/architecture.md` section 12 (`GET /api/edits/:id/stations`,
 * `POST /api/stations/:id/hold|release|approve|request-changes|redo`,
 * `POST|GET /api/stations/:id/notes`), parsed at the boundary with
 * zod. The P9 server routes are not built yet, so the result shapes
 * follow the frozen station contract; tolerant unions (a bare value
 * or a named wrapper) keep the frame working when the server settles
 * its exact envelope result.
 *
 * The envelope and failure handling mirror the shell client
 * (`src/api/client.ts`) instead of extending it: the task's Files
 * scope is this folder, and the shared envelope helper can be
 * exported and reused here at integration time (see the task
 * report). Every failure is still an {@link ApiError} carrying
 * findings, so no stack trace reaches the caller.
 */

/**
 * The result of approving a station, as far as the frame needs it:
 * the station's new state and the next station the server names, so
 * the approver's browser can move on at once. Other browsers learn
 * the same move from the live `station.changed` event.
 */
export interface ApproveResult {
  stationId?: string;
  state?: StationState;
  nextStationId?: string;
}

/**
 * The station calls the frame makes. One method per frozen route;
 * the React frame depends on this interface so tests can fake it.
 */
export interface StationApi {
  listStations(editId: string): Promise<StationSummary[]>;
  notes(stationId: string): Promise<Note[]>;
  addNote(stationId: string, input: NoteInput): Promise<Note>;
  hold(stationId: string): Promise<StationHoldView>;
  release(stationId: string): Promise<void>;
  approve(stationId: string): Promise<ApproveResult>;
  requestChanges(stationId: string, reason?: string): Promise<void>;
  redo(stationId: string, reason: string): Promise<void>;
}

/**
 * Options for {@link createStationApiClient}.
 */
export interface StationApiClientOptions {
  /** Origin of the server, or empty for same-origin (the served app). */
  baseUrl: string;
  /** Fetch to use; the browser `fetch` by default. */
  fetchFn?: FetchLike;
  /**
   * Language for the findings this client synthesises itself: a fixed
   * language or a getter for the current UI language, as in the shell
   * client. Default English.
   */
  language?: AppLanguage | (() => AppLanguage);
}

/**
 * Boundary schema for one station row. Unknown server fields are
 * stripped, and a missing round count reads as 0, so a growing
 * server row never breaks the frame.
 */
const StationSummarySchema = z.object({
  id: z.string().min(1),
  editId: z.string().min(1).optional(),
  name: StationNameSchema,
  state: StationStateSchema,
  ordinal: z.number().int().nonnegative().optional(),
  rounds: z.number().int().nonnegative().optional(),
});

/**
 * Boundary schema for one hold reply.
 */
const StationHoldViewSchema = z.object({
  stationId: z.string().min(1),
  userId: z.string().min(1),
  userName: z.string().min(1).optional(),
  acquiredAt: z.string().min(1),
  renewedAt: z.string().min(1),
  expiresAt: z.string().min(1),
});

/**
 * Boundary schema for a stations result: the named wrapper or a bare
 * list, both of which the frozen route family allows.
 */
const StationsResultSchema = z.union([
  z.object({ stations: z.array(StationSummarySchema) }),
  z.array(StationSummarySchema),
]);

/**
 * Boundary schema for a notes result.
 */
const NotesResultSchema = z.union([z.object({ notes: z.array(NoteSchema) }), z.array(NoteSchema)]);

/**
 * Boundary schema for one added note result.
 */
const NoteResultSchema = z.union([z.object({ note: NoteSchema }), NoteSchema]);

/**
 * Boundary schema for a hold result.
 */
const HoldResultSchema = z.union([
  z.object({ hold: StationHoldViewSchema }),
  StationHoldViewSchema,
]);

/**
 * Boundary schema for an approve result.
 */
const ApproveResultSchema = z.object({
  stationId: z.string().min(1).optional(),
  state: StationStateSchema.optional(),
  station: StationSummarySchema.optional(),
  nextStationId: z.string().min(1).optional(),
});

/**
 * Boundary schema for a result the frame does not read beyond
 * success (release, request changes, redo).
 */
const EmptyResultSchema = z.record(z.string(), z.unknown());

/**
 * Creates the station API client.
 *
 * @param options - Base URL and optional fetch and language.
 * @returns The station client.
 */
export function createStationApiClient(options: StationApiClientOptions): StationApi {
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
   * Calls one station route and parses its envelope, turning every
   * failure mode into an {@link ApiError} with findings.
   *
   * @param path - Route path, for example `/api/stations/s1/hold`.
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

  /**
   * Encodes one route id for a path segment.
   *
   * @param id - The edit or station id.
   * @returns The encoded id.
   */
  function segment(id: string): string {
    return encodeURIComponent(id);
  }

  return {
    async listStations(editId) {
      const result = await call(`/api/edits/${segment(editId)}/stations`, StationsResultSchema);
      const rows = Array.isArray(result) ? result : result.stations;
      return rows.map((row) => ({
        id: row.id,
        ...(row.editId === undefined ? {} : { editId: row.editId }),
        name: row.name,
        state: row.state,
        ...(row.ordinal === undefined ? {} : { ordinal: row.ordinal }),
        rounds: row.rounds ?? 0,
      }));
    },
    async notes(stationId) {
      const result = await call(`/api/stations/${segment(stationId)}/notes`, NotesResultSchema);
      return Array.isArray(result) ? result : result.notes;
    },
    async addNote(stationId, input) {
      const result = await call(`/api/stations/${segment(stationId)}/notes`, NoteResultSchema, {
        method: 'POST',
        body: input,
      });
      return 'note' in result ? result.note : result;
    },
    async hold(stationId) {
      const result = await call(`/api/stations/${segment(stationId)}/hold`, HoldResultSchema, {
        method: 'POST',
        body: {},
      });
      return 'hold' in result ? result.hold : result;
    },
    async release(stationId) {
      await call(`/api/stations/${segment(stationId)}/release`, EmptyResultSchema, {
        method: 'POST',
        body: {},
      });
    },
    async approve(stationId) {
      const result = await call(
        `/api/stations/${segment(stationId)}/approve`,
        ApproveResultSchema,
        {
          method: 'POST',
          body: {},
        },
      );
      const approveResult: ApproveResult = {
        ...(result.stationId === undefined ? {} : { stationId: result.stationId }),
        ...(result.nextStationId === undefined ? {} : { nextStationId: result.nextStationId }),
      };
      const state = result.state ?? result.station?.state;
      if (state !== undefined) {
        approveResult.state = state;
      }
      return approveResult;
    },
    async requestChanges(stationId, reason) {
      await call(`/api/stations/${segment(stationId)}/request-changes`, EmptyResultSchema, {
        method: 'POST',
        body: reason === undefined ? {} : { reason },
      });
    },
    async redo(stationId, reason) {
      await call(`/api/stations/${segment(stationId)}/redo`, EmptyResultSchema, {
        method: 'POST',
        body: { reason },
      });
    },
  };
}
