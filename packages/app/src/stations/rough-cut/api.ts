import { z } from 'zod';

import { ApiError } from '../../api/client.js';
import type { FetchLike } from '../../api/client.js';
import { ApiFindingSchema, CLIENT_FAILURE_CODE, CLIENT_FAILURE_KEYS } from '../../api/findings.js';
import type { ApiFinding } from '../../api/findings.js';
import { isAppLanguage, translate } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import type { StationFrameRange } from '../../station/types.js';

/**
 * The typed station direct-change API (task P10.08): the frozen
 * route `POST /api/stations/:id/direct-change` of
 * `plan/architecture.md` section 12, parsed at the boundary with
 * zod. A direct change is a person's small exact change that needs
 * no agent (take, caption text, cut nudge, cue toggle;
 * `plan/factory.md` section 3.1): the server applies it, re-renders
 * the affected range and answers with the changed ranges, which
 * the station then highlights.
 *
 * The {@link StationDirectChange} union mirrors the frozen contract
 * in `packages/server/src/contracts/stations.ts` because the app
 * may import only `@cutwright/schema` among Cutwright packages, and the
 * contract lives in the server package. The P9 route is not built
 * yet, so the result parsing is tolerant: a bare result, a
 * `{change}` wrapper and either range spelling (`{start, end}` of
 * the contract, or `{startFrame, endFrame}`) all read, so the
 * stations keep working when the server settles its exact envelope
 * result. When the P9 route lands, this one client is the only
 * file that changes.
 *
 * The envelope and failure handling mirror the shell and station
 * clients instead of extending them, as in P10.03 and P10.05: the
 * task's Files scope is this folder tree. Every failure is still
 * an {@link ApiError} carrying findings, so no stack trace reaches
 * the caller.
 */

/**
 * One direct change, mirroring the frozen server contract: `take`
 * picks another take for a line, `caption-text` fixes caption
 * words, `cut-nudge` moves a cut point by signed frames, and
 * `cue-toggle` shows or hides one cue.
 */
export type StationDirectChange =
  | { kind: 'take'; line: string; take: string }
  | { kind: 'caption-text'; caption: string; text: string }
  | { kind: 'cut-nudge'; cut: string; frames: number }
  | { kind: 'cue-toggle'; cue: string; enabled: boolean };

/**
 * The result of one direct change, as far as the station needs it:
 * the ranges the server re-rendered (highlighted on screen) and the
 * new version id when the server names one.
 */
export interface DirectChangeResult {
  changedRanges: StationFrameRange[];
  versionId?: string;
}

/**
 * The direct-change call the rough-cut and graphics-sound stations
 * make. The React stations depend on this interface so tests can
 * fake it.
 */
export interface StationDirectChangeClient {
  directChange(stationId: string, change: StationDirectChange): Promise<DirectChangeResult>;
}

/**
 * Options for {@link createStationDirectChangeClient}.
 */
export interface StationDirectChangeClientOptions {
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
 * Boundary schema for one changed range: the contract spelling
 * (`start`, `end`) or the frame-named spelling a growing server may
 * send, both reduced to the station frame shape.
 */
const ChangedRangeSchema = z
  .object({
    start: z.number().optional(),
    end: z.number().optional(),
    startFrame: z.number().optional(),
    endFrame: z.number().optional(),
  })
  .transform((range): StationFrameRange | undefined => {
    const start = range.start ?? range.startFrame;
    const end = range.end ?? range.endFrame;
    return start === undefined || end === undefined ? undefined : { start, end };
  });

/**
 * Boundary schema for a direct-change result: the changed ranges
 * under their own name, under a `{change}` wrapper, or absent
 * (an empty acknowledgement still succeeded).
 */
const DirectChangeResultSchema = z
  .object({
    changedRanges: z.array(ChangedRangeSchema).optional(),
    versionId: z.string().min(1).optional(),
    change: z.object({ changedRanges: z.array(ChangedRangeSchema).optional() }).optional(),
  })
  .loose();

/**
 * Creates the station direct-change client.
 *
 * @param options - Base URL and optional fetch and language.
 * @returns The direct-change client.
 */
export function createStationDirectChangeClient(
  options: StationDirectChangeClientOptions,
): StationDirectChangeClient {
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

  return {
    async directChange(stationId, change) {
      let response: { json?: () => Promise<unknown> };
      try {
        response = await fetchFn(
          `${options.baseUrl}/api/stations/${encodeURIComponent(stationId)}/direct-change`,
          {
            method: 'POST',
            body: JSON.stringify(change),
            headers: { 'Content-Type': 'application/json' },
          },
        );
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
          result: z.unknown().optional(),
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
      const parsed = DirectChangeResultSchema.safeParse(envelope.data.result);
      if (!parsed.success) {
        throw new ApiError([clientFinding('malformed')]);
      }
      const ranges = parsed.data.changedRanges ?? parsed.data.change?.changedRanges ?? [];
      const changedRanges = ranges.filter(
        (range): range is StationFrameRange => range !== undefined,
      );
      return {
        changedRanges,
        ...(parsed.data.versionId === undefined ? {} : { versionId: parsed.data.versionId }),
      };
    },
  };
}
