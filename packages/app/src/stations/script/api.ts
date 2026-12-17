import { ScriptFileSchema, normalizeScriptEntries } from '@cutwright/schema';
import type { ScriptLine } from '@cutwright/schema';
import { z } from 'zod';

import { ApiError } from '../../api/client.js';
import type { FetchLike } from '../../api/client.js';
import { ApiFindingSchema, CLIENT_FAILURE_CODE, CLIENT_FAILURE_KEYS } from '../../api/findings.js';
import type { ApiFinding } from '../../api/findings.js';
import { isAppLanguage, translate } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import type { TranscriptWordView } from './types.js';

/**
 * The typed script API (task P10.05): the script a station edits
 * and the aligned transcript that arrives after intake, parsed at
 * the boundary with zod.
 *
 * The P9 server routes are not built yet, so the routes follow the
 * frozen families of `plan/architecture.md` section 12
 * (`GET|POST /api/edits/:id/script`, the edit's versioned script;
 * `GET /api/edits/:id/transcript`, the aligned words `words.json`
 * the intake pipeline writes) and the result parsing is tolerant:
 * a bare value or a named wrapper (`{script}`, `{words}`) both
 * read, so the station keeps working when the server settles its
 * exact envelope result. When the P9 routes land, this one client
 * is the only file that changes.
 *
 * The envelope and failure handling mirror the shell and station
 * clients instead of extending them: the task's Files scope is
 * this folder. Every failure is still an {@link ApiError} carrying
 * findings, so no stack trace reaches the caller.
 */

/**
 * The script calls the station makes. One method per route; the
 * React station depends on this interface so tests can fake it.
 */
export interface ScriptApi {
  /** Loads the edit's script lines as written (parts kept). */
  loadScript(editId: string): Promise<ScriptLine[]>;
  /** Saves the edited lines as the edit's new script version. */
  saveScript(editId: string, lines: readonly ScriptLine[]): Promise<ScriptLine[]>;
  /** Loads the aligned transcript words, in spoken order. */
  loadTranscript(editId: string): Promise<TranscriptWordView[]>;
}

/**
 * Options for {@link createScriptApiClient}.
 */
export interface ScriptApiClientOptions {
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
 * Boundary schema for one transcript word: finite nonnegative
 * times, with the flagged zero-length unplaced words the aligner
 * emits accepted here and dropped by the parser below (the same
 * boundary rule the takes transcript reader applies).
 */
const TranscriptWordSchema = z
  .looseObject({
    text: z.string(),
    start: z.number().nonnegative(),
    end: z.number().nonnegative(),
    aligned: z.boolean().optional(),
    zero_length: z.boolean().optional(),
  })
  .refine(
    (word) =>
      word.end > word.start ||
      ((word.zero_length === true || word.aligned === false) && word.end <= word.start),
    { error: 'A transcript word end must be after its start.' },
  );

/**
 * Transcript document as the server may send it: the flat word
 * list, segment words, or either under a name. One loose object,
 * like the takes transcript reader, so the segment preference
 * below sees every field the server sent.
 */
const TranscriptDocumentSchema = z.looseObject({
  segments: z.array(z.looseObject({ words: z.array(TranscriptWordSchema).optional() })).optional(),
  words: z.array(TranscriptWordSchema).optional(),
  transcript: z.looseObject({ words: z.array(TranscriptWordSchema).optional() }).optional(),
});

/**
 * Words of a parsed transcript document: segment words win over
 * the flat list when any segment carries words, exactly like the
 * takes transcript reader, because the flat list can be
 * regenerated downstream and drift from the scored segments.
 *
 * @param result - The parsed transcript document.
 * @returns The raw word entries in file order.
 */
function transcriptEntries(
  result: z.infer<typeof TranscriptDocumentSchema>,
): z.infer<typeof TranscriptWordSchema>[] {
  const segments = result.segments ?? [];
  if (segments.some((segment) => segment.words !== undefined)) {
    return segments.flatMap((segment) => segment.words ?? []);
  }
  return result.words ?? result.transcript?.words ?? [];
}

/**
 * Parses a script result (bare entries, `{script}` or `{lines}`)
 * into normalized lines. An empty result reads as no lines yet,
 * which the schema's non-empty rule would otherwise refuse.
 *
 * @param result - The parsed result value.
 * @returns The script lines in file order.
 */
function toScriptLines(result: unknown): ScriptLine[] {
  let entries: unknown;
  if (Array.isArray(result)) {
    entries = result;
  } else if (result !== null && typeof result === 'object') {
    if ('script' in result) {
      entries = result.script;
    } else if ('lines' in result) {
      entries = result.lines;
    }
  }
  if (Array.isArray(entries) && entries.length === 0) {
    return [];
  }
  const parsed = ScriptFileSchema.safeParse(entries);
  if (!parsed.success) {
    throw new Error('The script result did not follow the script schema.');
  }
  return normalizeScriptEntries(parsed.data);
}

/**
 * Creates the script API client.
 *
 * @param options - Base URL and optional fetch and language.
 * @returns The script client.
 */
export function createScriptApiClient(options: ScriptApiClientOptions): ScriptApi {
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
   * Calls one script route and parses its envelope, turning every
   * failure mode into an {@link ApiError} with findings. The result
   * schema is optional: script results are parsed by
   * {@link toScriptLines} so an empty script reads as no lines.
   *
   * @param path - Route path, for example `/api/edits/e1/script`.
   * @param init - Optional method and JSON body.
   * @returns The raw envelope result value.
   */
  async function call(path: string, init?: { method?: string; body?: unknown }): Promise<unknown> {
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
    return envelope.data.result;
  }

  /**
   * Encodes one route id for a path segment.
   *
   * @param id - The edit id.
   * @returns The encoded id.
   */
  function segment(id: string): string {
    return encodeURIComponent(id);
  }

  /**
   * Parses one script result, turning a schema refusal into the
   * malformed-reply finding instead of a bare throw.
   *
   * @param result - The raw envelope result.
   * @returns The normalized script lines.
   */
  function parseScriptResult(result: unknown): ScriptLine[] {
    try {
      return toScriptLines(result);
    } catch {
      throw new ApiError([clientFinding('malformed')]);
    }
  }

  return {
    async loadScript(editId) {
      const result = await call(`/api/edits/${segment(editId)}/script`);
      return parseScriptResult(result);
    },
    async saveScript(editId, lines) {
      const result = await call(`/api/edits/${segment(editId)}/script`, {
        method: 'POST',
        body: { lines },
      });
      try {
        return toScriptLines(result);
      } catch {
        // A save reply that names no readable script still saved:
        // the lines the person typed are the stored ones.
        return [...lines];
      }
    },
    async loadTranscript(editId) {
      const result = await call(`/api/edits/${segment(editId)}/transcript`);
      const parsed = TranscriptDocumentSchema.safeParse(
        Array.isArray(result) ? { words: result } : result,
      );
      if (!parsed.success) {
        throw new ApiError([clientFinding('malformed')]);
      }
      const words: TranscriptWordView[] = [];
      for (const entry of transcriptEntries(parsed.data)) {
        const text = entry.text.trim();
        if (text.length === 0 || entry.end <= entry.start) {
          continue;
        }
        words.push({ text, start: entry.start, end: entry.end });
      }
      words.sort((first, second) => first.start - second.start || first.end - second.end);
      return words;
    },
  };
}
