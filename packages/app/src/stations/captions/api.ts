import { z } from 'zod';

import { ApiError } from '../../api/client.js';
import type { FetchLike } from '../../api/client.js';
import { ApiFindingSchema, CLIENT_FAILURE_CODE, CLIENT_FAILURE_KEYS } from '../../api/findings.js';
import type { ApiFinding } from '../../api/findings.js';
import { isAppLanguage, translate } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import type { CaptionChunkView, CaptionDirectChange, CaptionDirectChangeResult } from './types.js';

/**
 * The typed captions API (task P10.07): the frozen station route
 * `POST /api/stations/:id/direct-change` of
 * `plan/architecture.md` section 12, parsed at the boundary with
 * zod. The P9 server routes are not built yet, so the result shape
 * follows the frozen direct-change contract: the ranges that
 * re-rendered, the new chunk list when the server sends it, and
 * the render job id. Tolerant optionals keep the station working
 * while the server settles its exact envelope result.
 *
 * A text fix keeps the frozen wire shape
 * `{kind: 'caption-text', caption, text}` (plus this station's
 * `highlights` extension field); the other kinds pass through
 * until the server contract grows them. Every failure is still an
 * {@link ApiError} carrying findings, so no stack reaches the list.
 */

/**
 * The direct-change wire body for one change: what the API posts.
 * The text kind maps `captionId` to the frozen `caption` field.
 */
export type CaptionWireChange =
  | {
      kind: 'caption-text';
      caption: string;
      text: string;
      highlights: readonly { text: string; tone?: string }[];
    }
  | {
      kind: 'caption-highlight';
      captionId: string;
      highlights: readonly { text: string; tone?: string }[];
    }
  | { kind: 'caption-split'; captionId: string; atWordIndex: number }
  | { kind: 'caption-merge'; captionIds: readonly [string, string] }
  | { kind: 'caption-style'; captionId: string; style: string };

/**
 * The captions calls the station makes. One method per need; the
 * React station depends on this interface so tests can fake it.
 */
export interface CaptionsApi {
  applyDirectChange(
    stationId: string,
    change: CaptionDirectChange,
  ): Promise<CaptionDirectChangeResult>;
}

/**
 * Options for {@link createCaptionsApiClient}.
 */
export interface CaptionsApiClientOptions {
  /** Origin of the server, or empty for same-origin (the served app). */
  baseUrl: string;
  /** Fetch to use; the browser `fetch` by default. */
  fetchFn?: FetchLike;
  /**
   * Language for the findings this client synthesises itself: a
   * fixed language or a getter for the current UI language, as in
   * the shell client. Default English.
   */
  language?: AppLanguage | (() => AppLanguage);
}

/**
 * Boundary schema for one frame range in a reply.
 */
const FrameRangeSchema = z.object({
  start: z.number(),
  end: z.number(),
});

/**
 * Boundary schema for one highlight in a chunk reply.
 */
const CaptionHighlightSchema = z.object({
  text: z.string(),
  tone: z.string().min(1).optional(),
});

/**
 * Boundary schema for one chunk in a reply. Unknown server fields
 * are stripped, so a growing server row never breaks the list.
 */
const CaptionChunkSchema = z.object({
  id: z.string().min(1),
  segmentId: z.string().min(1).optional(),
  startFrame: z.number(),
  endFrame: z.number(),
  text: z.string(),
  highlights: z.array(CaptionHighlightSchema).optional(),
  style: z.string().min(1).optional(),
});

/**
 * Boundary schema for a direct-change result: every field optional
 * and defaulted by the caller, because the frozen contract names
 * the re-rendered ranges on the station event, and a reply may
 * carry only those.
 */
const DirectChangeResultSchema = z.object({
  changedRanges: z.array(FrameRangeSchema).optional(),
  ranges: z.array(FrameRangeSchema).optional(),
  chunks: z.array(CaptionChunkSchema).optional(),
  jobId: z.string().min(1).optional(),
  job: z.object({ id: z.string().min(1).optional() }).optional(),
});

/**
 * Maps one app-side direct change to its wire body. The frozen
 * text kind names its chunk `caption`; the station's extension
 * kinds keep `captionId`.
 *
 * @param change - The direct change to send.
 * @returns The wire body.
 */
export function toWireCaptionChange(change: CaptionDirectChange): CaptionWireChange {
  switch (change.kind) {
    case 'caption-text':
      return {
        kind: 'caption-text',
        caption: change.captionId,
        text: change.text,
        highlights: change.highlights,
      };
    case 'caption-highlight':
      return {
        kind: 'caption-highlight',
        captionId: change.captionId,
        highlights: change.highlights,
      };
    case 'caption-split':
      return {
        kind: 'caption-split',
        captionId: change.captionId,
        atWordIndex: change.atWordIndex,
      };
    case 'caption-merge':
      return { kind: 'caption-merge', captionIds: change.captionIds };
    case 'caption-style':
      return { kind: 'caption-style', captionId: change.captionId, style: change.style };
  }
}

/**
 * Creates the captions API client.
 *
 * @param options - Base URL and optional fetch and language.
 * @returns The captions client.
 */
export function createCaptionsApiClient(options: CaptionsApiClientOptions): CaptionsApi {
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
   * Calls the direct-change route and parses its envelope, turning
   * every failure mode into an {@link ApiError} with findings.
   *
   * @param stationId - The captions station id.
   * @param change - The direct change to apply.
   * @returns The parsed result, ranges and chunks defaulted empty.
   */
  async function applyDirectChange(
    stationId: string,
    change: CaptionDirectChange,
  ): Promise<CaptionDirectChangeResult> {
    let response: { json?: () => Promise<unknown> };
    try {
      response = await fetchFn(
        `${options.baseUrl}/api/stations/${encodeURIComponent(stationId)}/direct-change`,
        {
          method: 'POST',
          body: JSON.stringify(toWireCaptionChange(change)),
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
        result: DirectChangeResultSchema.optional(),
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
    const result = envelope.data.result;
    // A success envelope with no result still proves the change
    // landed; the caller falls back to the range it computed.
    const parsedResult: CaptionDirectChangeResult = {
      changedRanges: (result?.changedRanges ?? result?.ranges ?? []).map((range) => ({
        start: range.start,
        end: range.end,
      })),
    };
    if (result?.jobId !== undefined) {
      parsedResult.jobId = result.jobId;
    } else if (result?.job?.id !== undefined) {
      parsedResult.jobId = result.job.id;
    }
    if (result?.chunks !== undefined) {
      parsedResult.chunks = result.chunks.map((chunk): CaptionChunkView => ({
        id: chunk.id,
        ...(chunk.segmentId === undefined ? {} : { segmentId: chunk.segmentId }),
        startFrame: chunk.startFrame,
        endFrame: chunk.endFrame,
        text: chunk.text,
        highlights: (chunk.highlights ?? []).map((highlight) => ({
          text: highlight.text,
          ...(highlight.tone === undefined ? {} : { tone: highlight.tone }),
        })),
        ...(chunk.style === undefined ? {} : { style: chunk.style }),
      }));
    }
    return parsedResult;
  }

  return { applyDirectChange };
}
