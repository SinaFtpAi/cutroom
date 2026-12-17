import { PresetSchema, StationNameSchema } from '@cutwright/schema';
import { z } from 'zod';

import { ApiError } from '../api/client.js';
import type { FetchLike } from '../api/client.js';
import { ApiFindingSchema, CLIENT_FAILURE_CODE, CLIENT_FAILURE_KEYS } from '../api/findings.js';
import type { ApiFinding } from '../api/findings.js';
import { isAppLanguage, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import type { FormatVersionDraft, FormatVersionView, FormatView } from './types.js';

/**
 * The typed formats API (task P10.14): the frozen format routes of
 * `plan/architecture.md` section 12 (`GET /api/formats`,
 * `GET /api/formats/:id/versions`, `POST /api/formats/:id/versions`),
 * parsed at the boundary with zod.
 *
 * The P9.13 route views answer with the narrow row (id, workspace,
 * creator, kind, head; and id, formatId, preset, reason, createdAt),
 * so those readers fill absent creator and version content fields
 * with safe defaults and a richer reply from a later server passes
 * through. Publishing sends the whole version content so the app
 * edits playbook, rubric, stations and golden set; the current narrow
 * server body accepts only preset and reason (raised in the task
 * report's open questions). Every failure is an {@link ApiError}
 * carrying findings, so no stack trace reaches the caller.
 */

/**
 * The format calls the creators and formats pages make. One method
 * per frozen route; the pages depend on this interface so tests can
 * fake it.
 */
export interface FormatsApi {
  /** Lists every format with its optional creator details. */
  listFormats(): Promise<FormatView[]>;
  /** Lists one format's versions in write order (oldest first). */
  listVersions(formatId: string): Promise<FormatVersionView[]>;
  /** Publishes a new format version and returns the stored row. */
  publishVersion(formatId: string, draft: FormatVersionDraft): Promise<FormatVersionView>;
}

/**
 * Options for {@link createFormatsApiClient}.
 */
export interface FormatsApiClientOptions {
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
 * Boundary schema for a creator profile value: imported profile text
 * is stored by file name, so both one string and a record of file to
 * text parse.
 */
const CreatorProfileSchema = z.union([z.string(), z.record(z.string(), z.string())]);

/**
 * Boundary schema for optional creator details carried beside a
 * format row.
 */
const CreatorDetailsSchema = z.object({
  slug: z.string().min(1).nullable().optional(),
  displayName: z.string().min(1).nullable().optional(),
  handle: z.string().min(1).nullable().optional(),
  profile: CreatorProfileSchema.nullable().optional(),
});

/**
 * Boundary schema for one format row, before defaults fill the
 * optional creator and name fields the narrow reply omits.
 */
const FormatRowSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  creatorId: z.string().min(1).optional(),
  kind: z.enum(['reel', 'story', 'youtube']),
  currentVersionId: z.string().min(1).nullable().optional(),
  creatorSlug: z.string().min(1).nullable().optional(),
  creatorDisplayName: z.string().min(1).nullable().optional(),
  creatorHandle: z.string().min(1).nullable().optional(),
  creatorProfile: CreatorProfileSchema.nullable().optional(),
  creator: CreatorDetailsSchema.optional(),
  displayName: z.string().min(1).nullable().optional(),
});

/** Inferred raw format row. */
type RawFormatRow = z.infer<typeof FormatRowSchema>;

/**
 * One profile value as display text: a string is returned as-is, a
 * record of file to text is joined in file-name order so the page
 * shows every imported profile file in a stable order.
 *
 * @param value - The profile string, record or null/undefined.
 * @returns The profile text, or null when empty or absent.
 */
function profileText(value: string | Record<string, string> | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string') {
    return value.trim() === '' ? null : value;
  }
  const parts = Object.keys(value)
    .sort()
    .map((key) => value[key] ?? '')
    .filter((part) => part.trim() !== '');
  return parts.length === 0 ? null : parts.join('\n\n');
}

/**
 * Fills the defaults of one raw format row.
 *
 * @param raw - The row as the server sent it.
 * @returns The format view the pages render.
 */
function toFormatView(raw: RawFormatRow): FormatView {
  const creatorSlug = raw.creatorSlug ?? raw.creator?.slug ?? null;
  return {
    id: raw.id,
    workspaceId: raw.workspaceId ?? '',
    creatorId: raw.creatorId ?? creatorSlug ?? 'unknown',
    kind: raw.kind,
    currentVersionId: raw.currentVersionId ?? null,
    creatorSlug,
    creatorDisplayName: raw.creatorDisplayName ?? raw.creator?.displayName ?? null,
    creatorHandle: raw.creatorHandle ?? raw.creator?.handle ?? null,
    creatorProfile: profileText(raw.creatorProfile) ?? profileText(raw.creator?.profile),
    displayName: raw.displayName ?? null,
  };
}

/**
 * Boundary schema for one format version row, before defaults fill
 * the content fields the narrow reply omits.
 */
const FormatVersionRowSchema = z.object({
  id: z.string().min(1),
  formatId: z.string().min(1),
  parentId: z.string().min(1).nullable().optional(),
  preset: PresetSchema,
  playbook: z.string().optional(),
  rubric: z.string().optional(),
  stations: z.array(StationNameSchema).optional(),
  goldenSet: z.string().nullable().optional(),
  author: z.string().min(1).nullable().optional(),
  reason: z.string().min(1),
  proposalId: z.string().min(1).nullable().optional(),
  createdAt: z.iso.datetime({ offset: true }),
});

/** Inferred raw format version row. */
type RawFormatVersionRow = z.infer<typeof FormatVersionRowSchema>;

/**
 * Fills the defaults of one raw format version row.
 *
 * @param raw - The row as the server sent it.
 * @returns The version view the pages render.
 */
function toFormatVersionView(raw: RawFormatVersionRow): FormatVersionView {
  return {
    id: raw.id,
    formatId: raw.formatId,
    parentId: raw.parentId ?? null,
    preset: raw.preset,
    playbook: raw.playbook ?? '',
    rubric: raw.rubric ?? '',
    stations: raw.stations ?? [],
    goldenSet: raw.goldenSet ?? '',
    author: raw.author ?? null,
    reason: raw.reason,
    proposalId: raw.proposalId ?? null,
    createdAt: raw.createdAt,
  };
}

/**
 * Schema for the formats list result: the named wrapper the frozen
 * route answers or a bare list.
 */
const FormatsListResultSchema = z.union([
  z.object({ formats: z.array(FormatRowSchema) }),
  z.array(FormatRowSchema),
]);

/**
 * Schema for a versions list result: named wrapper or bare list.
 */
const VersionsResultSchema = z.union([
  z.object({ versions: z.array(FormatVersionRowSchema) }),
  z.array(FormatVersionRowSchema),
]);

/**
 * Schema for a publish result: the row bare (as the frozen route
 * answers) or wrapped under `version`.
 */
const PublishResultSchema = z.union([
  z.object({ version: FormatVersionRowSchema }),
  FormatVersionRowSchema,
]);

/**
 * Creates the formats API client.
 *
 * @param options - Base URL and optional fetch and language.
 * @returns The formats client.
 */
export function createFormatsApiClient(options: FormatsApiClientOptions): FormatsApi {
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
   * Calls one format route and parses its envelope, turning every
   * failure mode into an {@link ApiError} with findings.
   *
   * @param path - Route path, for example `/api/formats/f-1/versions`.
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
   * @param id - The format id.
   * @returns The encoded id.
   */
  function segment(id: string): string {
    return encodeURIComponent(id);
  }

  return {
    async listFormats() {
      const result = await call('/api/formats', FormatsListResultSchema);
      const rows = Array.isArray(result) ? result : result.formats;
      return rows.map(toFormatView);
    },
    async listVersions(formatId) {
      const result = await call(`/api/formats/${segment(formatId)}/versions`, VersionsResultSchema);
      const rows = Array.isArray(result) ? result : result.versions;
      return rows.map(toFormatVersionView);
    },
    async publishVersion(formatId, draft) {
      const result = await call(`/api/formats/${segment(formatId)}/versions`, PublishResultSchema, {
        method: 'POST',
        body: {
          preset: draft.preset,
          playbook: draft.playbook,
          rubric: draft.rubric,
          stations: draft.stations,
          goldenSet: draft.goldenSet,
          reason: draft.reason,
        },
      });
      const row = 'version' in result ? result.version : result;
      return toFormatVersionView(row);
    },
  };
}
