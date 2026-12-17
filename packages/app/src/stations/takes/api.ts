import type { Note, NoteInput } from '@cutwright/schema';
import { NoteSchema } from '@cutwright/schema';
import { z } from 'zod';

import { ApiError } from '../../api/client.js';
import type { FetchLike } from '../../api/client.js';
import { ApiFindingSchema, CLIENT_FAILURE_CODE, CLIENT_FAILURE_KEYS } from '../../api/findings.js';
import type { ApiFinding } from '../../api/findings.js';
import { isAppLanguage, translate } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import type { StationFrameRange } from '../../station/types.js';
import type { TakeDirectChange, TakeDirectChangeResult } from './types.js';

/**
 * The typed takes station API (task P10.06): the frozen station
 * routes of `plan/architecture.md` section 12 that this station
 * calls (`POST /api/stations/:id/direct-change` for a take pick,
 * `POST /api/stations/:id/notes` for a line note), parsed at the
 * boundary with zod. The P9 server routes are not built yet, so the
 * result shapes follow the frozen station contract (a direct change
 * answers with the changed ranges of its station event); tolerant
 * readers keep the station working when the server settles its
 * exact envelope result.
 *
 * The envelope and failure handling mirror the station client
 * (`src/station/api.ts`) instead of extending it: that client owns
 * hold, approve and rail notes, and the shared envelope helper can
 * be exported and reused for both at integration time (see the task
 * report). Every failure is still an {@link ApiError} carrying
 * findings, so no stack trace reaches the caller.
 */

/**
 * The station calls the takes station makes. One method per frozen
 * route; the React station depends on this interface so tests can
 * fake it.
 */
export interface TakesStationApi {
  directChange(stationId: string, change: TakeDirectChange): Promise<TakeDirectChangeResult>;
  addNote(stationId: string, input: NoteInput): Promise<Note>;
}

/**
 * Options for {@link createTakesStationApiClient}.
 */
export interface TakesStationApiClientOptions {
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
 * Boundary schema for one changed range of a direct-change result.
 * The station event carries `{start, end}` frames; a result that
 * echoes note-style field names (`startFrame`, `endFrame`) reads the
 * same, so neither spelling breaks the station.
 */
const ChangedRangeSchema = z
  .object({
    start: z.number().int().nonnegative().optional(),
    end: z.number().int().nonnegative().optional(),
    startFrame: z.number().int().nonnegative().optional(),
    endFrame: z.number().int().nonnegative().optional(),
  })
  .transform((range): StationFrameRange => ({
    start: range.start ?? range.startFrame ?? 0,
    end: range.end ?? range.endFrame ?? 0,
  }))
  .refine((range) => range.end > range.start, { error: 'A changed range needs end after start.' });

/**
 * Boundary schema for a direct-change result: the changed ranges it
 * names, and nothing else this station reads. Unknown fields pass.
 */
const DirectChangeResultSchema = z.object({
  changedRanges: z.array(ChangedRangeSchema).optional(),
  changed_ranges: z.array(ChangedRangeSchema).optional(),
});

/**
 * Boundary schema for one added note result.
 */
const NoteResultSchema = z.union([z.object({ note: NoteSchema }), NoteSchema]);

/**
 * Creates the takes station API client.
 *
 * @param options - Base URL and optional fetch and language.
 * @returns The takes station client.
 */
export function createTakesStationApiClient(
  options: TakesStationApiClientOptions,
): TakesStationApi {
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
   * @param path - Route path, for example `/api/stations/s1/direct-change`.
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
   * @param id - The station id.
   * @returns The encoded id.
   */
  function segment(id: string): string {
    return encodeURIComponent(id);
  }

  return {
    async directChange(stationId, change) {
      const result = await call(
        `/api/stations/${segment(stationId)}/direct-change`,
        DirectChangeResultSchema,
        { method: 'POST', body: change },
      );
      return { changedRanges: result.changedRanges ?? result.changed_ranges ?? [] };
    },
    async addNote(stationId, input) {
      const result = await call(`/api/stations/${segment(stationId)}/notes`, NoteResultSchema, {
        method: 'POST',
        body: input,
      });
      return 'note' in result ? result.note : result;
    },
  };
}
