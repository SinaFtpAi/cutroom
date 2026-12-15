import { z } from 'zod';

import { ApiError } from '../api/client.js';
import type { FetchLike } from '../api/client.js';
import { ApiFindingSchema, CLIENT_FAILURE_CODE, CLIENT_FAILURE_KEYS } from '../api/findings.js';
import type { ApiFinding } from '../api/findings.js';
import { isAppLanguage, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { ActionStateSchema, parseActionRecord } from './types.js';
import type { ActionRecordView, ActionSubmission } from './types.js';

/**
 * Command and action API client (task P12.09): the frozen routes of
 * `plan/architecture.md` section 12 — `POST /api/command` (command box
 * text in a page context, returns proposed actions) and
 * `POST /api/actions/:name` (direct or agent action; returns the action
 * id or row). The action engine's exact envelope result is not wired
 * into the app yet (P9.03/P9.13 routes are not built), so the result
 * parsers accept the documented shapes: a bare proposal list or a
 * `{proposals}`/`{actions}` wrapper, and an action id, `{actionId}`,
 * an action row or a `{status, action}` dispatch outcome.
 *
 * The envelope and failure handling mirror the shell and station
 * clients instead of extending them: the task's Files scope is this
 * folder. Every failure is still an {@link ApiError} carrying
 * findings, so no stack trace reaches the caller.
 */

/** One edit reference the command parser may resolve a reel number to. */
export interface CommandEditContext {
  /** Edit row id. */
  id: string;
  /** Title shown to the person, for example `reel 16`. */
  title: string;
  /** Project id whose priority or order the edit number addresses. */
  projectId: string;
}

/** Page context sent with command-box text to `POST /api/command`. */
export interface CommandPageContext {
  /** Known edits the text may name, for title or number resolution. */
  edits?: readonly CommandEditContext[] | undefined;
  /** Current project id from the page, when any. */
  projectId?: string | undefined;
  /** Current edit id from the page, when any. */
  editId?: string | undefined;
  /** Current station id from the page, when any. */
  stationId?: string | undefined;
}

/** One action proposed by the command box before the person runs it. */
export interface CommandProposal {
  /** Registry action name. */
  action: string;
  /** Validated input for the action. */
  input: Record<string, unknown>;
  /** Whether a person must confirm before this action runs. */
  requiresConfirmation: boolean;
  /** Short title when the server names one. */
  title?: string | undefined;
  /** One-sentence description when the server names one. */
  description?: string | undefined;
}

/** Options of {@link ActionApi.dispatchAction}. */
export interface DispatchActionOptions {
  /** Explicit confirmation for a destructive or publish action. */
  confirmed?: boolean | undefined;
}

/** The command and action calls the app makes. */
export interface ActionApi {
  /** Turns command text and page context into proposed registry actions. */
  proposeCommand(text: string, context: CommandPageContext): Promise<CommandProposal[]>;
  /** Dispatches one registry action with its input. */
  dispatchAction(
    name: string,
    input: Record<string, unknown>,
    options?: DispatchActionOptions,
  ): Promise<ActionSubmission>;
  /** Confirms one proposed destructive or publish action as a person. */
  confirmAction(actionId: string): Promise<ActionSubmission>;
}

/** Options for {@link createActionApiClient}. */
export interface ActionApiClientOptions {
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

/** Raw proposal shape accepted at the boundary. */
const RawProposalSchema = z.object({
  action: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  requiresConfirmation: z.boolean().optional(),
  destructive: z.boolean().optional(),
  publish: z.boolean().optional(),
  title: z.string().trim().min(1).optional(),
  description: z.string().trim().min(1).optional(),
});

/**
 * Builds a client-side finding for a failure with no server finding,
 * localised through the shell catalogue keys.
 *
 * @param kind - Which local failure happened.
 * @param language - The language to write the text in.
 * @returns One error finding with {@link CLIENT_FAILURE_CODE}.
 */
function clientFinding(
  kind: 'network' | 'unreadable' | 'malformed' | 'noResult' | 'requestFailed',
  language: AppLanguage,
): ApiFinding {
  const keys = CLIENT_FAILURE_KEYS[kind];
  return {
    code: CLIENT_FAILURE_CODE,
    severity: 'error',
    message: translate(language, keys.message),
    hint: translate(language, keys.hint),
    data: { failureKind: kind },
  };
}

/**
 * Checks whether one runtime value is a plain JSON object.
 *
 * @param value - Value to inspect.
 * @returns True for a non-null, non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Normalises one raw proposal, reading either its `action` or `name`
 * field and defaulting confirmation from `destructive` or `publish`.
 *
 * @param value - Raw proposal value.
 * @returns The normalised proposal, or undefined when malformed.
 */
function parseProposal(value: unknown): CommandProposal | undefined {
  const parsed = RawProposalSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  const raw = parsed.data;
  const action = raw.action ?? raw.name;
  if (action === undefined) {
    return undefined;
  }
  const needsConfirmation =
    raw.requiresConfirmation ?? ((raw.destructive ?? false) || (raw.publish ?? false));
  return {
    action,
    input: raw.input ?? {},
    requiresConfirmation: needsConfirmation,
    ...(raw.title === undefined ? {} : { title: raw.title }),
    ...(raw.description === undefined ? {} : { description: raw.description }),
  };
}

/**
 * Parses the command route result: a bare list or a named wrapper
 * (`proposals`, `actions` or `proposedActions`).
 *
 * @param raw - Envelope result value.
 * @returns The proposals, or undefined when the result is malformed.
 */
function parseProposalsResult(raw: unknown): CommandProposal[] | undefined {
  let entries: unknown;
  if (Array.isArray(raw)) {
    entries = raw;
  } else if (isRecord(raw)) {
    if (Array.isArray(raw.proposals)) {
      entries = raw.proposals;
    } else if (Array.isArray(raw.actions)) {
      entries = raw.actions;
    } else if (Array.isArray(raw.proposedActions)) {
      entries = raw.proposedActions;
    }
  }
  if (!Array.isArray(entries)) {
    return undefined;
  }
  const proposals: CommandProposal[] = [];
  for (const entry of entries) {
    const proposal = parseProposal(entry);
    if (proposal === undefined) {
      return undefined;
    }
    proposals.push(proposal);
  }
  return proposals;
}

/** Dispatch status words accepted from the server. */
const DISPATCH_STATUSES: ReadonlySet<string> = new Set([
  'done',
  'queued',
  'awaiting-confirmation',
  'cancelled',
]);

/**
 * Normalises a dispatch reply from the action id, row or outcome shape
 * the route may return.
 *
 * @param raw - Envelope result value.
 * @param name - Registry action name sent.
 * @param input - Input sent.
 * @returns The normalised submission, or undefined when malformed.
 */
function normalizeDispatchResult(
  raw: unknown,
  name: string,
  input: Record<string, unknown>,
): ActionSubmission | undefined {
  if (typeof raw === 'string' && raw.trim() !== '') {
    return { actionId: raw.trim(), name, input };
  }
  if (!isRecord(raw)) {
    return undefined;
  }
  const status: ActionSubmission['status'] =
    typeof raw.status === 'string' && DISPATCH_STATUSES.has(raw.status)
      ? (raw.status as NonNullable<ActionSubmission['status']>)
      : undefined;
  const jobId = typeof raw.jobId === 'string' && raw.jobId !== '' ? raw.jobId : undefined;
  const pendingActionId =
    typeof raw.pendingActionId === 'string' && raw.pendingActionId !== ''
      ? raw.pendingActionId
      : undefined;

  // An action row may arrive bare, under `action`, or under `record`;
  // an action id may arrive bare or under `actionId` or `action`.
  let record: ActionRecordView | undefined;
  if (isRecord(raw.action)) {
    record = parseActionRecord(raw.action);
  } else if (isRecord(raw.record)) {
    record = parseActionRecord(raw.record);
  } else if (typeof raw.id === 'string' && typeof raw.state === 'string') {
    record = parseActionRecord(raw);
  }
  const bareActionId =
    typeof raw.actionId === 'string' && raw.actionId.trim() !== ''
      ? raw.actionId.trim()
      : typeof raw.action === 'string' && raw.action.trim() !== ''
        ? raw.action.trim()
        : undefined;
  const actionId = record?.id ?? bareActionId ?? pendingActionId;
  if (actionId === undefined) {
    return undefined;
  }
  const submission: ActionSubmission = {
    actionId,
    name: record !== undefined && record.name !== '' ? record.name : name,
    input: record !== undefined && Object.keys(record.input).length > 0 ? record.input : input,
  };
  if (record !== undefined) {
    submission.record = record;
    submission.state = record.state;
  } else if (raw.state !== undefined) {
    const parsedState = ActionStateSchema.safeParse(raw.state);
    if (parsedState.success) {
      submission.state = parsedState.data;
    }
  }
  if (status !== undefined) {
    submission.status = status;
  }
  if (jobId !== undefined) {
    submission.jobId = jobId;
  }
  if (pendingActionId !== undefined) {
    submission.pendingActionId = pendingActionId;
  }
  return submission;
}

/**
 * Builds the compact context body, omitting absent page ids and empty
 * edit lists. The edit references travel with the ids because the
 * parser resolves "reel 16" from them rather than from the page state.
 *
 * @param context - Page context from the command box.
 * @returns A plain object with only present non-empty ids and edits.
 */
function compactContext(context: CommandPageContext): Record<string, unknown> {
  const compact: Record<string, unknown> = {};
  if (context.edits !== undefined && context.edits.length > 0) {
    compact.edits = context.edits.map((edit) => ({
      id: edit.id,
      title: edit.title,
      projectId: edit.projectId,
    }));
  }
  if (context.projectId !== undefined && context.projectId !== '') {
    compact.projectId = context.projectId;
  }
  if (context.editId !== undefined && context.editId !== '') {
    compact.editId = context.editId;
  }
  if (context.stationId !== undefined && context.stationId !== '') {
    compact.stationId = context.stationId;
  }
  return compact;
}

/**
 * Creates the command and action API client.
 *
 * @param options - Base URL, optional fetch and language.
 * @returns The client.
 */
export function createActionApiClient(options: ActionApiClientOptions): ActionApi {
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
   * Calls one route and parses its envelope, turning every failure mode
   * into an {@link ApiError} with findings.
   *
   * @param path - Route path such as `/api/command`.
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
      throw new ApiError([clientFinding('network', failureLanguage())]);
    }
    let raw: unknown;
    try {
      if (response.json === undefined) {
        throw new Error('The reply had no JSON body.');
      }
      raw = await response.json();
    } catch {
      throw new ApiError([clientFinding('unreadable', failureLanguage())]);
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
      throw new ApiError([clientFinding('malformed', failureLanguage())]);
    }
    if (
      !envelope.data.ok ||
      envelope.data.findings.some((finding) => finding.severity === 'error')
    ) {
      throw new ApiError(
        envelope.data.findings.length === 0
          ? [clientFinding('requestFailed', failureLanguage())]
          : envelope.data.findings,
      );
    }
    if (envelope.data.result === undefined) {
      throw new ApiError([clientFinding('noResult', failureLanguage())]);
    }
    return envelope.data.result;
  }

  return {
    async proposeCommand(text, context) {
      const result = await call('/api/command', z.unknown(), {
        method: 'POST',
        body: { text, context: compactContext(context) },
      });
      const proposals = parseProposalsResult(result);
      if (proposals === undefined) {
        throw new ApiError([clientFinding('malformed', failureLanguage())]);
      }
      return proposals;
    },
    async dispatchAction(name, input, dispatchOptions) {
      const body = {
        input,
        ...(dispatchOptions?.confirmed === true ? { confirmed: true } : {}),
      };
      const result = await call(`/api/actions/${encodeURIComponent(name)}`, z.unknown(), {
        method: 'POST',
        body,
      });
      const submission = normalizeDispatchResult(result, name, input);
      if (submission === undefined) {
        throw new ApiError([clientFinding('malformed', failureLanguage())]);
      }
      return submission;
    },
    async confirmAction(actionId) {
      // The server derives the confirming person and role from the
      // session; the path names the proposed action row to confirm.
      const result = await call(
        `/api/actions/${encodeURIComponent(actionId)}/confirm`,
        z.unknown(),
        { method: 'POST', body: {} },
      );
      const submission = normalizeDispatchResult(result, 'confirm', {});
      if (submission === undefined) {
        throw new ApiError([clientFinding('malformed', failureLanguage())]);
      }
      return submission;
    },
  };
}
