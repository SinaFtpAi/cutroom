import type { FastifyReply, FastifyRequest } from 'fastify';

import type { Actor, Preset } from '@cutwright/schema';
import type { RouteDefinition } from '../routes/route-table.js';
import type { FormatRecord, VersionService } from '../versions/index.js';
import { sendEnvelope } from './http.js';
import {
  editVersionView,
  formatVersionView,
  formatView,
  sendVersionError,
} from './route-helpers.js';

export async function handleVersionRoutes(
  route: RouteDefinition,
  request: FastifyRequest,
  reply: FastifyReply,
  startedAtMs: number,
  versionService: VersionService,
  userId: string,
): Promise<FastifyReply> {
  const params = request.params as Record<string, string>;
  const id = params.id ?? '';
  const actor = `user:${userId}` as Actor;
  try {
    if (route.id === 'edits.versions.list') {
      const versions = await versionService.listEditVersions(id);
      return await sendEnvelope(
        reply,
        200,
        route.id,
        { versions: versions.map((version) => editVersionView(version)) },
        [],
        startedAtMs,
      );
    }
    if (route.id === 'versions.undo') {
      const version = await versionService.undoEditVersion(id, actor);
      return await sendEnvelope(reply, 200, route.id, editVersionView(version), [], startedAtMs);
    }
    if (route.id === 'formats.list') {
      const formats = await versionService.listFormats();
      return await sendEnvelope(
        reply,
        200,
        route.id,
        { formats: formats.map((format) => formatView(format)) },
        [],
        startedAtMs,
      );
    }
    if (route.id === 'formats.create') {
      const body = request.body as {
        workspaceId: string;
        creatorId: string;
        kind: FormatRecord['kind'];
      };
      const format = await versionService.createFormat({
        workspaceId: body.workspaceId,
        creatorId: body.creatorId,
        kind: body.kind,
      });
      return await sendEnvelope(reply, 200, route.id, formatView(format), [], startedAtMs);
    }
    if (route.id === 'formats.versions.list') {
      const versions = await versionService.listFormatVersions(id);
      return await sendEnvelope(
        reply,
        200,
        route.id,
        { versions: versions.map((version) => formatVersionView(version)) },
        [],
        startedAtMs,
      );
    }
    const body = request.body as { preset: Preset; reason: string };
    const version = await versionService.publishFormatVersion(id, {
      preset: body.preset,
      reason: body.reason,
      actor,
    });
    return await sendEnvelope(reply, 200, route.id, formatVersionView(version), [], startedAtMs);
  } catch (error) {
    return sendVersionError(reply, route.id, error, startedAtMs);
  }
}
