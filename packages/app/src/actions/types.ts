import { z } from 'zod';

/**
 * App-side action shapes and boundary parsers (task P12.09). The app
 * may import only `@cutwright/schema` among Cutwright packages
 * (`plan/architecture.md` section 2), so the action rows, plans,
 * versions and stream payloads of the P12.08 registry are mirrored
 * here and parsed tolerantly at the network and stream boundaries.
 */

/** Lifecycle state of one `actions` row (`plan/architecture.md` section 11). */
export const ActionStateSchema = z.enum([
  'proposed',
  'queued',
  'running',
  'done',
  'failed',
  'cancelled',
]);

/** Lifecycle state of one action. */
export type ActionState = z.infer<typeof ActionStateSchema>;

/** How an action runs: immediately in-process or as an `agent` pool job. */
export const ActionModeSchema = z.enum(['direct', 'agent']);

/** Mode of one action. */
export type ActionMode = z.infer<typeof ActionModeSchema>;

/**
 * Normalised dispatch status the app reads from `POST /api/actions/:name`.
 * `unknown` is kept for a reply that names only an action id.
 */
export type ActionDispatchStatus =
  'done' | 'queued' | 'awaiting-confirmation' | 'cancelled' | 'unknown';

/** One step of an agent action plan. */
export interface ActionPlanStep {
  /** Registry action the agent calls. */
  action: string;
  /** Input passed to that action. */
  input: Record<string, unknown>;
  /** Why the step exists, when the agent named one. */
  reason?: string | undefined;
}

/** One agent action plan: a short summary and ordered steps. */
export interface ActionPlan {
  /** One-line summary shown to the person. */
  summary: string;
  /** Steps in execution order. */
  steps: ActionPlanStep[];
}

/** One version an action wrote, with its reason and undo marker. */
export interface ActionVersionRef {
  /** Version row id to undo. */
  versionId: string;
  /** Which kind of versioned entity was written. */
  targetKind?: 'edit' | 'format' | undefined;
  /** Edit or format id the version belongs to. */
  targetId?: string | undefined;
  /** Parent version id, or null for the first version. */
  parentVersionId?: string | null | undefined;
  /** Author recorded on the version. */
  author?: string | undefined;
  /** Human reason stored with the version. */
  reason: string;
  /** Whether undo can restore the parent version. */
  undoable: boolean;
}

/** One progress update streamed while an agent action runs. */
export interface ActionProgressUpdate {
  /** Stage name such as `plan` or `step`. */
  stage: string;
  /** Human progress message. */
  message?: string | undefined;
  /** Steps completed so far, when known. */
  done?: number | undefined;
  /** Total steps, when known. */
  total?: number | undefined;
}

/** One `actions` row as the app reads it. */
export interface ActionRecordView {
  /** Action row id. */
  id: string;
  /** Registry action name; empty string when an older server omitted it. */
  name: string;
  /** Current lifecycle state. */
  state: ActionState;
  /** Direct or agent mode. */
  mode?: ActionMode | undefined;
  /** `user:<id>` or `agent:<run id>`. */
  actor?: string | undefined;
  /** Project the action targets, or null. */
  projectId?: string | null | undefined;
  /** Edit the action targets, or null. */
  editId?: string | null | undefined;
  /** Validated input stored for the action. */
  input: Record<string, unknown>;
  /** Agent plan, or null until announced. */
  plan: ActionPlan | null;
  /** Result payload, or null until the action finishes. */
  result: unknown;
  /** Agent run id for an agent action, or null. */
  agentRunId?: string | null | undefined;
  /** Creation time, ISO 8601. */
  createdAt?: string | undefined;
}

/**
 * One dispatch result as the app tracks it: the action id the reply
 * named plus whatever row, state and status the server returned.
 */
export interface ActionSubmission {
  /** Action row id. */
  actionId: string;
  /** Registry action name used for the placeholder card. */
  name: string;
  /** Input sent with the dispatch. */
  input: Record<string, unknown>;
  /** State from the returned record, when present. */
  state?: ActionState | undefined;
  /** Dispatch outcome status, when the server named one. */
  status?: ActionDispatchStatus | undefined;
  /** Full action row, when the server returned it. */
  record?: ActionRecordView | undefined;
  /** Queued job id for an agent action. */
  jobId?: string | undefined;
  /** Proposed action id waiting for confirmation, when any. */
  pendingActionId?: string | undefined;
}

/** Raw plan step shape accepted at the boundary. */
const RawPlanStepSchema = z.object({
  action: z.string().trim().min(1),
  input: z.record(z.string(), z.unknown()).optional(),
  reason: z.string().trim().min(1).optional(),
});

/** Raw plan shape accepted at the boundary. */
const RawPlanSchema = z.object({
  summary: z.string().optional(),
  steps: z.array(RawPlanStepSchema).optional(),
});

/** Raw version ref shape accepted at the boundary. */
const RawVersionRefSchema = z.object({
  versionId: z.string().trim().min(1),
  targetKind: z.enum(['edit', 'format']).optional(),
  targetId: z.string().min(1).optional(),
  parentVersionId: z.string().min(1).nullable().optional(),
  author: z.string().min(1).optional(),
  reason: z.string().optional(),
  undoable: z.boolean().optional(),
});

/** Raw action row shape accepted at the boundary. */
const RawActionRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  state: ActionStateSchema,
  mode: ActionModeSchema.optional(),
  actor: z.string().min(1).optional(),
  projectId: z.string().min(1).nullable().optional(),
  editId: z.string().min(1).nullable().optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  plan: RawPlanSchema.nullable().optional(),
  result: z.unknown().optional(),
  agentRunId: z.string().min(1).nullable().optional(),
  createdAt: z.string().min(1).optional(),
});

/**
 * Normalises one raw plan, filling the required summary and step input.
 *
 * @param raw - Parsed raw plan value.
 * @returns The normalised plan.
 */
function toActionPlan(raw: z.infer<typeof RawPlanSchema>): ActionPlan {
  return {
    summary: raw.summary ?? '',
    steps: (raw.steps ?? []).map((step) => ({
      action: step.action,
      input: step.input ?? {},
      ...(step.reason === undefined ? {} : { reason: step.reason }),
    })),
  };
}

/**
 * Parses one plan at the boundary.
 *
 * @param value - Raw plan value from JSON or a stream event.
 * @returns The normalised plan, or undefined when malformed.
 */
export function parseActionPlan(value: unknown): ActionPlan | undefined {
  const parsed = RawPlanSchema.safeParse(value);
  return parsed.success ? toActionPlan(parsed.data) : undefined;
}

/**
 * Parses one version ref at the boundary, filling the reason and the
 * undoable default.
 *
 * @param value - Raw version ref value from JSON or a stream event.
 * @returns The normalised version ref, or undefined when malformed.
 */
export function parseActionVersionRef(value: unknown): ActionVersionRef | undefined {
  const parsed = RawVersionRefSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  const raw = parsed.data;
  return {
    versionId: raw.versionId,
    reason: raw.reason ?? '',
    undoable: raw.undoable ?? true,
    ...(raw.targetKind === undefined ? {} : { targetKind: raw.targetKind }),
    ...(raw.targetId === undefined ? {} : { targetId: raw.targetId }),
    ...(raw.parentVersionId === undefined ? {} : { parentVersionId: raw.parentVersionId }),
    ...(raw.author === undefined ? {} : { author: raw.author }),
  };
}

/**
 * Parses one action row at the boundary. Unknown fields are stripped and
 * a missing name stays empty so the caller can keep its own fallback;
 * a missing input or plan becomes an empty input and null plan.
 *
 * @param value - Raw action row value from JSON or a stream event.
 * @returns The normalised action row, or undefined when malformed.
 */
export function parseActionRecord(value: unknown): ActionRecordView | undefined {
  const parsed = RawActionRecordSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  const raw = parsed.data;
  return {
    id: raw.id,
    name: raw.name ?? '',
    state: raw.state,
    input: raw.input ?? {},
    plan: raw.plan === undefined || raw.plan === null ? null : toActionPlan(raw.plan),
    result: raw.result ?? null,
    ...(raw.mode === undefined ? {} : { mode: raw.mode }),
    ...(raw.actor === undefined ? {} : { actor: raw.actor }),
    ...(raw.projectId === undefined ? {} : { projectId: raw.projectId }),
    ...(raw.editId === undefined ? {} : { editId: raw.editId }),
    ...(raw.agentRunId === undefined ? {} : { agentRunId: raw.agentRunId }),
    ...(raw.createdAt === undefined ? {} : { createdAt: raw.createdAt }),
  };
}

/**
 * Reads the version refs an action result carries (`result.versions`),
 * dropping malformed entries instead of failing the whole result.
 *
 * @param result - Stored result payload.
 * @returns Valid version refs in result order.
 */
export function versionsFromActionResult(result: unknown): ActionVersionRef[] {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    return [];
  }
  const rawVersions = (result as { versions?: unknown }).versions;
  if (!Array.isArray(rawVersions)) {
    return [];
  }
  const versions: ActionVersionRef[] = [];
  for (const entry of rawVersions) {
    const parsed = parseActionVersionRef(entry);
    if (parsed !== undefined) {
      versions.push(parsed);
    }
  }
  return versions;
}

/**
 * Reads the one-line summary an action result carries.
 *
 * @param result - Stored result payload.
 * @returns The summary text, or undefined when there is none.
 */
export function actionResultSummary(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    return undefined;
  }
  const summary = (result as { summary?: unknown }).summary;
  return typeof summary === 'string' && summary.trim() !== '' ? summary : undefined;
}

/**
 * Reads the output object an agent action result carries.
 *
 * @param result - Stored result payload.
 * @returns The output value, or undefined when there is none.
 */
export function actionResultOutput(result: unknown): unknown {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    return undefined;
  }
  const output = (result as { output?: unknown }).output;
  return output ?? undefined;
}

/**
 * Reads the failed result marker (`{ code?, message }`) a failed action
 * stores.
 *
 * @param result - Stored result payload.
 * @returns The code and message, or undefined when none is present.
 */
export function actionResultError(
  result: unknown,
): { code?: string | undefined; message: string } | undefined {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    return undefined;
  }
  const record = result as { code?: unknown; message?: unknown };
  if (typeof record.message !== 'string' || record.message.trim() === '') {
    return undefined;
  }
  return {
    ...(typeof record.code === 'string' && record.code.trim() !== '' ? { code: record.code } : {}),
    message: record.message,
  };
}
