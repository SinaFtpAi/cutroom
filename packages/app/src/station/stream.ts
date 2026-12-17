import {
  ActorSchema,
  NoteSchema,
  StationEventKindSchema,
  StationNameSchema,
  StationStateSchema,
} from '@cutwright/schema';
import { z } from 'zod';

import type { StationFrameRange } from './types.js';

/**
 * The station event-stream messages at the app boundary (task
 * P10.03): the frozen `StationStreamEvent` union of
 * `packages/server/src/contracts/stations.ts` (P9.08 sends them,
 * P10 shows them), mirrored with zod because the app may import only
 * `@cutwright/schema`. Unknown keys are stripped rather than rejected:
 * a newer server adding a field must not silence every event on an
 * older app, while a malformed or unknown event type is dropped
 * whole so the frame state can never be half updated.
 */

/**
 * Boundary schema for one frame range on the stream.
 */
const StationFrameRangeSchema = z.object({
  start: z.number(),
  end: z.number(),
});

/**
 * Boundary schema for one hold on the stream. `userName` is optional:
 * the frozen contract carries only the user id, so a server that can
 * name the holder may add it without breaking older apps.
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
 * Boundary schema for one `station_events` row on the stream.
 */
const StationEventViewSchema = z.object({
  id: z.string().min(1),
  stationId: z.string().min(1),
  fromState: StationStateSchema.nullable(),
  toState: StationStateSchema,
  event: StationEventKindSchema,
  actor: ActorSchema,
  reason: z.string(),
  changedRanges: z.array(StationFrameRangeSchema).nullable(),
  at: z.string().min(1),
});

/**
 * One `station_events` row as the frame consumes it.
 */
export type StationEventView = z.infer<typeof StationEventViewSchema>;

/**
 * Boundary schema for the frozen station stream union.
 */
const StationStreamEventViewSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('station.changed'),
    edit: z.string().min(1),
    event: StationEventViewSchema,
  }),
  z.object({
    type: z.literal('station.invalidated'),
    edit: z.string().min(1),
    station: z.string().min(1),
    name: StationNameSchema,
    changedKeys: z.array(z.string()),
    changedRanges: z.array(StationFrameRangeSchema),
  }),
  z.object({
    type: z.literal('hold.acquired'),
    edit: z.string().min(1),
    hold: StationHoldViewSchema,
  }),
  z.object({
    type: z.literal('hold.renewed'),
    edit: z.string().min(1),
    hold: StationHoldViewSchema,
  }),
  z.object({
    type: z.literal('hold.released'),
    edit: z.string().min(1),
    station: z.string().min(1),
    userId: z.string().min(1),
  }),
  z.object({
    type: z.literal('hold.expired'),
    edit: z.string().min(1),
    station: z.string().min(1),
    userId: z.string().min(1),
  }),
  z.object({
    type: z.literal('hold.taken-over'),
    edit: z.string().min(1),
    hold: StationHoldViewSchema,
    previousUserId: z.string().min(1),
  }),
  z.object({
    type: z.literal('note.added'),
    edit: z.string().min(1),
    station: z.string().min(1),
    note: NoteSchema,
  }),
  z.object({
    type: z.literal('note.resolved'),
    edit: z.string().min(1),
    station: z.string().min(1),
    noteId: z.string().min(1),
    versionId: z.string().min(1),
  }),
]);

/**
 * One parsed station stream event, in arrival order.
 */
export type StationStreamEventView = z.infer<typeof StationStreamEventViewSchema>;

/**
 * Parses one already-decoded stream payload at the boundary.
 *
 * @param value - The decoded JSON value from one SSE `data:` line.
 * @returns The typed event, or `undefined` when the value names no
 * known station event (the frame then ignores it).
 */
export function parseStationStreamEvent(value: unknown): StationStreamEventView | undefined {
  const parsed = StationStreamEventViewSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Parses one SSE `data:` text as a station stream event.
 *
 * @param text - The raw data text of one server-sent event.
 * @returns The typed event, or `undefined` for non-JSON text and for
 * events of other families (progress, jobs), which other parts of
 * the app own.
 */
export function parseStationStreamText(text: string): StationStreamEventView | undefined {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  return parseStationStreamEvent(decoded);
}

/**
 * The frame ranges of one parsed event schema value, widened to the
 * frame's plain shape (the zod inference and {@link StationFrameRange}
 * agree; this keeps one spelling at the call sites).
 *
 * @param ranges - Parsed ranges, possibly null.
 * @returns The ranges, or an empty list for null.
 */
export function streamRanges(ranges: readonly StationFrameRange[] | null): StationFrameRange[] {
  return ranges?.map((range) => ({ start: range.start, end: range.end })) ?? [];
}
