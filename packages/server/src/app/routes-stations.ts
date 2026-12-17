import type { FastifyReply, FastifyRequest } from 'fastify';

import type { RouteDefinition } from '../routes/route-table.js';
import type { StationService } from '../stations/index.js';
import type { DirectChange } from '../contracts/stations.js';
import type { NoteInput } from '@cutwright/schema';
import { sendEnvelope } from './http.js';
import { sendStationError, stationView } from './route-helpers.js';

export async function handleStationRoutes(
  route: RouteDefinition,
  request: FastifyRequest,
  reply: FastifyReply,
  startedAtMs: number,
  stationService: StationService,
  userId: string,
): Promise<FastifyReply> {
  const params = request.params as Record<string, string>;
  const stationId = params.id ?? '';
  try {
    if (route.id === 'edits.stations.list') {
      const stations = await stationService.listStationsForEdit(stationId);
      return await sendEnvelope(
        reply,
        200,
        route.id,
        { stations: stations.map((station) => stationView(station)) },
        [],
        startedAtMs,
      );
    }
    if (route.id === 'stations.hold') {
      const hold = await stationService.acquireHold(stationId, userId);
      return await sendEnvelope(reply, 200, route.id, { ...hold }, [], startedAtMs);
    }
    if (route.id === 'stations.release') {
      const station = await stationService.releaseHold(stationId, userId);
      return await sendEnvelope(reply, 200, route.id, stationView(station), [], startedAtMs);
    }
    if (route.id === 'stations.approve') {
      const body = request.body as { reason?: string };
      const station = await stationService.approveStation(stationId, userId, body.reason);
      return await sendEnvelope(reply, 200, route.id, stationView(station), [], startedAtMs);
    }
    if (route.id === 'stations.request-changes') {
      const body = request.body as { reason?: string };
      const station = await stationService.requestChangesStation(stationId, userId, body.reason);
      return await sendEnvelope(reply, 200, route.id, stationView(station), [], startedAtMs);
    }
    if (route.id === 'stations.redo') {
      const body = request.body as { reason?: string };
      const station = await stationService.redoStation(stationId, userId, body.reason ?? '');
      return await sendEnvelope(reply, 200, route.id, stationView(station), [], startedAtMs);
    }
    if (route.id === 'stations.direct-change') {
      const body = request.body as { change: DirectChange; confirm?: boolean };
      const outcome = await stationService.applyDirectChange(stationId, userId, body.change, {
        confirm: body.confirm === true,
      });
      return await sendEnvelope(
        reply,
        200,
        route.id,
        { station: stationView(outcome.station), versionId: outcome.versionId },
        [],
        startedAtMs,
      );
    }
    if (route.id === 'stations.notes.create') {
      const note = await stationService.addNote(stationId, userId, request.body as NoteInput);
      return await sendEnvelope(reply, 200, route.id, { ...note }, [], startedAtMs);
    }
    const notes = await stationService.listNotes(stationId);
    return await sendEnvelope(
      reply,
      200,
      route.id,
      { notes: notes.map((note) => ({ ...note })) },
      [],
      startedAtMs,
    );
  } catch (error) {
    return sendStationError(reply, route.id, error, startedAtMs);
  }
}
