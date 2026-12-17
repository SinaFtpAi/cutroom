import { z } from 'zod';

import { parseActionPlan, parseActionRecord, parseActionVersionRef } from './types.js';
import type {
  ActionPlan,
  ActionProgressUpdate,
  ActionRecordView,
  ActionVersionRef,
} from './types.js';

/**
 * Action event-stream boundary (task P12.09): the frozen P12.08
 * `ActionStreamEvent` union (`action.changed`, `action.plan`,
 * `action.progress`, `action.version`) mirrored with zod because the
 * app may import only `@cutwright/schema`. Unknown keys are stripped so
 * a newer server adding a field does not silence every event, and a
 * malformed or unknown event type is dropped whole so a card can never
 * be half updated.
 */

/** One `action.changed` event. */
export interface ActionChangedEventView {
  /** Event discriminator. */
  type: 'action.changed';
  /** Complete action row after the change. */
  action: ActionRecordView;
}

/** One `action.plan` event. */
export interface ActionPlanEventView {
  /** Event discriminator. */
  type: 'action.plan';
  /** Action the plan belongs to. */
  actionId: string;
  /** Registry action name, when the event names it. */
  action?: string | undefined;
  /** Announced plan. */
  plan: ActionPlan;
}

/** One `action.progress` event. */
export interface ActionProgressEventView extends ActionProgressUpdate {
  /** Event discriminator. */
  type: 'action.progress';
  /** Action the progress belongs to. */
  actionId: string;
  /** Registry action name, when the event names it. */
  action?: string | undefined;
}

/** One `action.version` event. */
export interface ActionVersionEventView {
  /** Event discriminator. */
  type: 'action.version';
  /** Action that wrote the version. */
  actionId: string;
  /** Registry action name, when the event names it. */
  action?: string | undefined;
  /** The version written. */
  version: ActionVersionRef;
}

/** One parsed action stream event. */
export type ActionStreamEventView =
  ActionChangedEventView | ActionPlanEventView | ActionProgressEventView | ActionVersionEventView;

/** Event type shared by every action stream event. */
const EnvelopeSchema = z.object({
  type: z.string().min(1),
  actionId: z.string().min(1).optional(),
});

/** Optional action name carried by plan, progress and version events. */
const ActionNameSchema = z.object({
  action: z.string().min(1).optional(),
});

/**
 * Parses one already-decoded stream payload at the boundary.
 *
 * @param value - Decoded JSON value from one SSE `data:` line.
 * @returns The typed event, or undefined for an unknown or malformed event.
 */
export function parseActionStreamEvent(value: unknown): ActionStreamEventView | undefined {
  const envelope = EnvelopeSchema.safeParse(value);
  if (!envelope.success) {
    return undefined;
  }
  const type = envelope.data.type;
  if (type === 'action.changed') {
    const raw = (value as { action?: unknown }).action;
    const action = parseActionRecord(raw);
    return action === undefined ? undefined : { type: 'action.changed', action };
  }
  if (type === 'action.plan' || type === 'action.progress' || type === 'action.version') {
    const actionId = envelope.data.actionId;
    if (actionId === undefined) {
      return undefined;
    }
    const named = ActionNameSchema.safeParse(value).data;
    const actionField = named?.action === undefined ? {} : { action: named.action };
    if (type === 'action.plan') {
      const plan = parseActionPlan((value as { plan?: unknown }).plan);
      return plan === undefined
        ? undefined
        : { type: 'action.plan', actionId, ...actionField, plan };
    }
    if (type === 'action.version') {
      const version = parseActionVersionRef((value as { version?: unknown }).version);
      return version === undefined
        ? undefined
        : { type: 'action.version', actionId, ...actionField, version };
    }
    const progress = z
      .object({
        stage: z.string().min(1),
        message: z.string().optional(),
        done: z.number().int().nonnegative().optional(),
        total: z.number().int().nonnegative().optional(),
      })
      .safeParse(value);
    if (!progress.success) {
      return undefined;
    }
    return {
      type: 'action.progress',
      actionId,
      ...actionField,
      stage: progress.data.stage,
      ...(progress.data.message === undefined ? {} : { message: progress.data.message }),
      ...(progress.data.done === undefined ? {} : { done: progress.data.done }),
      ...(progress.data.total === undefined ? {} : { total: progress.data.total }),
    };
  }
  return undefined;
}

/**
 * Parses one SSE `data:` text as an action stream event.
 *
 * @param text - Raw data text of one server-sent event.
 * @returns The typed event, or undefined for non-JSON text and for
 * events of other families (stations, progress), which other parts of
 * the app own.
 */
export function parseActionStreamText(text: string): ActionStreamEventView | undefined {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  return parseActionStreamEvent(decoded);
}
