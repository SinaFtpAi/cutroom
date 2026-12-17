import type { FastifyReply } from 'fastify';

import { CutwrightError } from '@cutwright/core';

import { FORBIDDEN_CODE } from '../auth/service.js';
import type { ProjectEditRecord, ProjectRecord } from '../projects/index.js';
import type { FormatRecord, FormatVersionRecord } from '../versions/index.js';
import type { StationRecord, StationVersionRecord } from '../stations/index.js';
import { sendEnvelope } from './http.js';

/**
 * Maps a project finding code to its HTTP status: unknown projects and
 * edits are 404, a role the project does not grant is 403, and every
 * other project refusal is a plain 400 (P9.11).
 *
 * @param code - The finding code to map.
 * @returns The HTTP status.
 */
export function projectErrorStatus(code: string): number {
  switch (code) {
    case 'CR-E9640':
    case 'CR-E9643':
      return 404;
    case 'CR-E9642':
      return 403;
    default:
      return 400;
  }
}

/**
 * Sends one thrown project finding as an envelope error at its mapped
 * status, keeping the code the client must act on.
 *
 * @param reply - The reply to send through.
 * @param command - Envelope command name (the route id).
 * @param error - The caught error; rethrown when it is no finding.
 * @param startedAtMs - Handler entry reading.
 * @returns The reply, for chaining.
 */
export function sendProjectError(
  reply: FastifyReply,
  command: string,
  error: unknown,
  startedAtMs: number,
): FastifyReply {
  if (!(error instanceof CutwrightError)) {
    throw error;
  }
  return sendEnvelope(
    reply,
    projectErrorStatus(error.finding.code),
    command,
    undefined,
    [error.finding],
    startedAtMs,
  );
}

/**
 * Projects one project record onto the frozen project result shape.
 *
 * @param project - The project record to project.
 * @returns The route result object.
 */
export function projectView(project: ProjectRecord): Record<string, unknown> {
  return {
    id: project.id,
    workspaceId: project.workspaceId,
    name: project.name,
    priority: project.priority,
    dailySlotSeconds: project.dailySlotSeconds,
    archivedAt: project.archivedAt,
  };
}

/**
 * Projects one project edit onto the frozen edit result shape.
 *
 * @param edit - The edit record to project.
 * @returns The route result object.
 */
export function editView(edit: ProjectEditRecord): Record<string, unknown> {
  return {
    id: edit.id,
    projectId: edit.projectId,
    formatId: edit.formatId,
    title: edit.title,
    state: edit.state,
    deadline: edit.deadline,
    createdBy: edit.createdBy,
  };
}

/**
 * Projects one inbox item onto the frozen inbox result shape (the
 * waiting-time seconds stay service-side; clients derive them from
 * `waitingSince` against their own clock reading).
 *
 * @param item - The inbox item to project.
 * @returns The route result object.
 */
export function inboxView(item: {
  id: string;
  editId: string;
  projectId: string;
  name: string;
  state: string;
  assigneeId: string | null;
  rounds: number;
  priority: string;
  deadline: string | null;
  waitingSince: string;
  estimatedReviewSeconds: number;
}): Record<string, unknown> {
  return {
    id: item.id,
    editId: item.editId,
    projectId: item.projectId,
    name: item.name,
    state: item.state,
    assigneeId: item.assigneeId,
    rounds: item.rounds,
    priority: item.priority,
    deadline: item.deadline,
    waitingSince: item.waitingSince,
    estimatedReviewSeconds: item.estimatedReviewSeconds,
  };
}

/**
 * Maps a media or upload finding code to its HTTP status: admission
 * is 507, a stale offset or finished upload is a 409 the client
 * repairs by re-reading its offset, everything else keeps the plain
 * 400/404/416 its code already says.
 *
 * @param code - The finding code to map.
 * @returns The HTTP status.
 */
export function mediaErrorStatus(code: string): number {
  switch (code) {
    case 'CR-E9610':
    case 'CR-E9614':
      return 404;
    case 'CR-E9611':
      return 416;
    case 'CR-E9613':
      return 507;
    case 'CR-E9615':
    case 'CR-E9619':
      return 409;
    case 'CR-E9618':
      return 500;
    case FORBIDDEN_CODE:
      return 403;
    default:
      return 400;
  }
}

/**
 * Sends one thrown media or upload finding as an envelope error at
 * its mapped status, keeping the code the client must act on.
 *
 * @param reply - The reply to send through.
 * @param command - Envelope command name (the route id).
 * @param error - The caught error; rethrown when it is no finding.
 * @param startedAtMs - Handler entry reading.
 * @returns The reply, for chaining.
 */
export function sendMediaError(
  reply: FastifyReply,
  command: string,
  error: unknown,
  startedAtMs: number,
): FastifyReply {
  if (!(error instanceof CutwrightError)) {
    throw error;
  }
  return sendEnvelope(
    reply,
    mediaErrorStatus(error.finding.code),
    command,
    undefined,
    [error.finding],
    startedAtMs,
  );
}

/**
 * Maps a station finding code to its HTTP status: unknown stations
 * and edits are 404, a refused transition, hold or direct-change
 * conflict is a 409 the client resolves from the finding, and every
 * other station refusal is a plain 400.
 *
 * @param code - The finding code to map.
 * @returns The HTTP status.
 */
export function stationErrorStatus(code: string): number {
  switch (code) {
    case 'CR-E9620':
    case 'CR-E9624':
      return 404;
    case 'CR-E9621':
    case 'CR-E9622':
    case 'CR-E9623':
      return 409;
    default:
      return 400;
  }
}

/**
 * Sends one thrown station finding as an envelope error at its mapped
 * status, keeping the code the client must act on.
 *
 * @param reply - The reply to send through.
 * @param command - Envelope command name (the route id).
 * @param error - The caught error; rethrown when it is no finding.
 * @param startedAtMs - Handler entry reading.
 * @returns The reply, for chaining.
 */
export function sendStationError(
  reply: FastifyReply,
  command: string,
  error: unknown,
  startedAtMs: number,
): FastifyReply {
  if (!(error instanceof CutwrightError)) {
    throw error;
  }
  return sendEnvelope(
    reply,
    stationErrorStatus(error.finding.code),
    command,
    undefined,
    [error.finding],
    startedAtMs,
  );
}

/**
 * Projects one station record onto the frozen station result shape of
 * the route table (section 11 fields the API exposes).
 *
 * @param station - The station record to project.
 * @returns The route result object.
 */
export function stationView(station: StationRecord): Record<string, unknown> {
  return {
    id: station.id,
    editId: station.editId,
    name: station.name,
    state: station.state,
    assigneeId: station.assigneeId,
    rounds: station.rounds,
  };
}

/**
 * Projects one edit version onto the route result shape.
 *
 * @param version - Edit version record.
 * @returns The route result object.
 */
export function editVersionView(version: StationVersionRecord): Record<string, unknown> {
  return {
    id: version.id,
    editId: version.editId,
    parentId: version.parentId,
    specSha256: version.specSha256,
    author: version.author,
    reason: version.reason,
    createdAt: version.createdAt,
  };
}

/**
 * Projects one format onto the route result shape.
 *
 * @param format - Format record.
 * @returns The route result object.
 */
export function formatView(format: FormatRecord): Record<string, unknown> {
  return {
    id: format.id,
    workspaceId: format.workspaceId,
    creatorId: format.creatorId,
    kind: format.kind,
    currentVersionId: format.currentVersionId,
  };
}

/**
 * Projects one format version onto the route result shape.
 *
 * @param version - Format version record.
 * @returns The route result object.
 */
export function formatVersionView(version: FormatVersionRecord): Record<string, unknown> {
  return {
    id: version.id,
    formatId: version.formatId,
    preset: version.preset,
    reason: version.reason,
    createdAt: version.createdAt,
  };
}

/**
 * Maps a version or format finding to its HTTP status.
 *
 * @param code - Finding code.
 * @returns The HTTP status.
 */
export function versionErrorStatus(code: string): number {
  switch (code) {
    case 'CR-E9624':
    case 'CR-E9630':
    case 'CR-E9633':
      return 404;
    case 'CR-E9631':
      return 409;
    default:
      return 400;
  }
}

/**
 * Sends one thrown version finding as an envelope error.
 *
 * @param reply - Reply to send through.
 * @param command - Envelope command name.
 * @param error - Caught error; rethrown when not a finding.
 * @param startedAtMs - Handler entry reading.
 * @returns The reply, for chaining.
 */
export function sendVersionError(
  reply: FastifyReply,
  command: string,
  error: unknown,
  startedAtMs: number,
): FastifyReply {
  if (!(error instanceof CutwrightError)) {
    throw error;
  }
  return sendEnvelope(
    reply,
    versionErrorStatus(error.finding.code),
    command,
    undefined,
    [error.finding],
    startedAtMs,
  );
}
