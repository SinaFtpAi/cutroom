import { CutwrightError, finding } from '@cutwright/core';
import { NoteInputSchema, NoteScopeSchema, NoteTopicSchema } from '@cutwright/schema';
import { z } from 'zod';

import type { CommandEnvelope } from '../runner.js';

import type { ServerModeClient } from './client.js';

/**
 * One server-mode tool as data (task P10.12): its name, the words a
 * client shows, whether it only reads or also adds a note, its zod
 * input schema, and the allowlisted HTTP calls it makes through the
 * server-mode client. No tool approves, redoes or directly changes a
 * station, and the client refuses every station-changing route, so a
 * server-mode agent can look and write notes but never move a station.
 */
export interface ServerModeToolSpec {
  /** Tool name the client calls, such as `inbox`. */
  name: string;
  /** Short human title for the client's tool list. */
  title: string;
  /** What the tool does, in plain words, for the agent reading it. */
  description: string;
  /** `read` tools only read; `note` tools add a note and nothing else. */
  mode: 'read' | 'note';
  /** Input schema; the SDK validates and hands back parsed data. */
  schema: z.ZodObject<z.ZodRawShape>;
  /**
   * Runs the tool through the client and returns the envelope to show.
   *
   * @param client - Server-mode client bound to the factory server.
   * @param input - Validated tool input.
   * @param signal - Abort signal for the underlying requests.
   * @returns The envelope the tool result carries.
   */
  execute: (
    client: ServerModeClient,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<CommandEnvelope>;
}

/**
 * Reads one required string input the tool schema already validated.
 *
 * @param input - Validated tool input.
 * @param key - Input key holding the value.
 * @returns The string value, or an empty string when absent.
 */
function stringInput(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === 'string' ? value : '';
}

/**
 * Unwraps a named field of a result object, or returns the result as
 * sent. The edit routes answer a bare row while list routes answer a
 * named array field, so `edit_status` accepts either shape here.
 *
 * @param result - The envelope result value.
 * @param key - Field name to unwrap, such as `edit` or `stations`.
 * @returns The unwrapped value, or null when no result came back.
 */
function unwrapField(result: unknown, key: string): unknown {
  if (typeof result === 'object' && result !== null && key in result) {
    return (result as Record<string, unknown>)[key] ?? null;
  }
  return result ?? null;
}

/**
 * Builds the frozen note body (the server's note input schema) from the
 * validated tool input, keeping only the fields the caller gave, and
 * validates the scope rules the schema carries: a range note needs
 * frames on both ends, a frame note a start frame, and a caption or
 * take note a reference.
 *
 * @param input - Validated tool input, station id included.
 * @returns The note body to POST.
 * @throws CutwrightError with `CR-E8001` when the scope fields are wrong.
 */
function noteBody(input: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = { scope: stringInput(input, 'scope') };
  for (const key of ['startFrame', 'endFrame', 'ref', 'topic', 'text']) {
    const value = input[key];
    if (value !== undefined) {
      body[key] = value;
    }
  }
  const parsed = NoteInputSchema.safeParse(body);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const fieldPath = firstIssue?.path.join('.') ?? 'note';
    throw new CutwrightError(
      finding('CR-E8001', {
        message: `Invalid note at ${fieldPath}: ${firstIssue?.message ?? 'the note is invalid'}.`,
        hint: 'Pass the fields the note scope needs: range needs startFrame and endFrame, frame needs startFrame, and caption or take needs ref.',
        data: { field: fieldPath },
      }),
    );
  }
  return body;
}

/** Optional edit filter shared by the queue and progress tools. */
const EDIT_FILTER_INPUT = { editId: z.string().min(1).optional() };

const STATION_ID_INPUT = { stationId: z.string().min(1) };

/**
 * The eight server-mode tools (task P10.12, feature F-119): six reads
 * named by the plan (inbox, queue, progress, edit status, issues,
 * metrics) plus the two note tools. `progress` is a snapshot of one
 * edit's jobs from the jobs route, because live per-frame progress
 * streams over the app's event stream, not a request/response read.
 */
export const SERVER_MODE_TOOLS: readonly ServerModeToolSpec[] = [
  {
    name: 'inbox',
    title: 'Read the inbox',
    description: 'List the stations waiting on the signed-in user. Read-only.',
    mode: 'read',
    schema: z.object({}),
    execute: (client, _input, signal) => client.get('/api/me/inbox', signal),
  },
  {
    name: 'queue',
    title: 'Read the queue',
    description: 'List factory jobs, optionally only the jobs of one edit. Read-only.',
    mode: 'read',
    schema: z.object({ ...EDIT_FILTER_INPUT }),
    execute: (client, input, signal) => {
      const editId = stringInput(input, 'editId');
      const path = editId === '' ? '/api/jobs' : `/api/jobs?edit=${encodeURIComponent(editId)}`;
      return client.get(path, signal);
    },
  },
  {
    name: 'progress',
    title: 'Read one edit progress',
    description:
      "Snapshot of one edit's jobs from the jobs route: states, attempts and queue fields the server sends. Read-only.",
    mode: 'read',
    schema: z.object({ editId: z.string().min(1) }),
    execute: (client, input, signal) =>
      client.get(`/api/jobs?edit=${encodeURIComponent(stringInput(input, 'editId'))}`, signal),
  },
  {
    name: 'edit_status',
    title: 'Read one edit status',
    description:
      'One edit with its current state, plus its stations with names, states and rounds. Read-only.',
    mode: 'read',
    schema: z.object({ editId: z.string().min(1) }),
    execute: async (client, input, signal) => {
      const editId = encodeURIComponent(stringInput(input, 'editId'));
      const editEnvelope = await client.get(`/api/edits/${editId}`, signal);
      const stationsEnvelope = await client.get(`/api/edits/${editId}/stations`, signal);
      const findings = [...editEnvelope.findings, ...stationsEnvelope.findings];
      return {
        ok: !findings.some((item) => item.severity === 'error'),
        command: 'edit_status',
        version: editEnvelope.version,
        durationMs: editEnvelope.durationMs + stationsEnvelope.durationMs,
        result: {
          edit: unwrapField(editEnvelope.result, 'edit'),
          stations: unwrapField(stationsEnvelope.result, 'stations'),
        },
        findings,
      };
    },
  },
  {
    name: 'issues',
    title: 'List issues',
    description: 'List factory issues grouped by fingerprint. Read-only.',
    mode: 'read',
    schema: z.object({}),
    execute: (client, _input, signal) => client.get('/api/issues', signal),
  },
  {
    name: 'metrics',
    title: 'Read factory metrics',
    description: 'Read the factory metrics series for the dashboard. Read-only.',
    mode: 'read',
    schema: z.object({}),
    execute: (client, _input, signal) => client.get('/api/metrics', signal),
  },
  {
    name: 'notes_list',
    title: 'List one station notes',
    description: 'List the notes of one station. Read-only.',
    mode: 'read',
    schema: z.object({ ...STATION_ID_INPUT }),
    execute: (client, input, signal) =>
      client.get(
        `/api/stations/${encodeURIComponent(stringInput(input, 'stationId'))}/notes`,
        signal,
      ),
  },
  {
    name: 'note_add',
    title: 'Add a note to a station',
    description:
      'Add a note to one station, at a range, frame, caption, take or the whole station. A note never approves, redoes or changes the station draft or state.',
    mode: 'note',
    schema: z.object({
      ...STATION_ID_INPUT,
      scope: NoteScopeSchema,
      startFrame: z.number().int().nonnegative().optional(),
      endFrame: z.number().int().nonnegative().optional(),
      ref: z.string().trim().min(1).optional(),
      topic: NoteTopicSchema.optional(),
      text: z.string().trim().min(1),
    }),
    execute: (client, input, signal) =>
      client.post(
        `/api/stations/${encodeURIComponent(stringInput(input, 'stationId'))}/notes`,
        noteBody(input),
        signal,
      ),
  },
];

/**
 * Finds one server-mode tool spec by name.
 *
 * @param name - Tool name a client called.
 * @returns The spec, or undefined for an unknown tool.
 */
export function findServerModeTool(name: string): ServerModeToolSpec | undefined {
  return SERVER_MODE_TOOLS.find((tool) => tool.name === name);
}
