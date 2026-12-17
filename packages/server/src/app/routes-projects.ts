import type { FastifyReply, FastifyRequest } from 'fastify';

import type { ProjectRole } from '@cutwright/schema';
import type { RouteDefinition } from '../routes/route-table.js';
import type { InboxService } from '../inbox/index.js';
import type { ProjectService } from '../projects/index.js';
import { sendEnvelope } from './http.js';
import { editView, inboxView, projectView, sendProjectError } from './route-helpers.js';

export async function handleProjectRoutes(
  route: RouteDefinition,
  request: FastifyRequest,
  reply: FastifyReply,
  startedAtMs: number,
  projectService: ProjectService,
  inboxService: InboxService,
  userId: string,
  isAdmin: boolean,
): Promise<FastifyReply> {
  const params = request.params as Record<string, string>;
  try {
    if (route.id === 'me.inbox') {
      const items = await inboxService.inboxForUser(userId, { isAdmin });
      return await sendEnvelope(
        reply,
        200,
        route.id,
        { stations: items.map((item) => inboxView(item)) },
        [],
        startedAtMs,
      );
    }
    if (route.id === 'projects.list') {
      const projects = await projectService.listProjectsForUser(userId, isAdmin);
      return await sendEnvelope(
        reply,
        200,
        route.id,
        { projects: projects.map((project) => projectView(project)) },
        [],
        startedAtMs,
      );
    }
    if (route.id === 'projects.create') {
      const body = request.body as {
        name: string;
        workspaceId?: string;
        priority?: 'urgent' | 'high' | 'normal' | 'low';
        dailySlotSeconds?: number | null;
      };
      const project = await projectService.createProject({
        name: body.name,
        ...(body.workspaceId !== undefined ? { workspaceId: body.workspaceId } : {}),
        ...(body.priority !== undefined ? { priority: body.priority } : {}),
        ...(body.dailySlotSeconds !== undefined ? { dailySlotSeconds: body.dailySlotSeconds } : {}),
        createdBy: userId,
      });
      return await sendEnvelope(reply, 200, route.id, projectView(project), [], startedAtMs);
    }
    if (route.id === 'projects.members.list') {
      const projectId = params.id ?? '';
      await projectService.requireProjectRole(projectId, userId, 'viewer', isAdmin);
      const members = await projectService.listMembers(projectId);
      return await sendEnvelope(
        reply,
        200,
        route.id,
        { members: members.map((member) => ({ userId: member.userId, role: member.role })) },
        [],
        startedAtMs,
      );
    }
    if (route.id === 'projects.members.add') {
      const body = request.body as { userId: string; role: ProjectRole };
      const member = await projectService.addMember(
        params.id ?? '',
        userId,
        isAdmin,
        body.userId,
        body.role,
      );
      return await sendEnvelope(
        reply,
        200,
        route.id,
        { userId: member.userId, role: member.role },
        [],
        startedAtMs,
      );
    }
    if (route.id === 'edits.list') {
      const edits = await projectService.listEditsForUser(userId, isAdmin);
      return await sendEnvelope(
        reply,
        200,
        route.id,
        { edits: edits.map((edit) => editView(edit)) },
        [],
        startedAtMs,
      );
    }
    if (route.id === 'edits.create') {
      const body = request.body as {
        projectId: string;
        title: string;
        formatId?: string;
        deadline?: string;
      };
      await projectService.requireProjectRole(body.projectId, userId, 'operator', isAdmin);
      const edit = await projectService.createEdit({
        projectId: body.projectId,
        title: body.title,
        ...(body.formatId !== undefined ? { formatId: body.formatId } : {}),
        ...(body.deadline !== undefined ? { deadline: body.deadline } : {}),
        createdBy: userId,
      });
      return await sendEnvelope(reply, 200, route.id, editView(edit), [], startedAtMs);
    }
    const edit = await projectService.requireEdit(params.id ?? '');
    await projectService.requireProjectRole(edit.projectId, userId, 'viewer', isAdmin);
    return await sendEnvelope(reply, 200, route.id, editView(edit), [], startedAtMs);
  } catch (error) {
    return sendProjectError(reply, route.id, error, startedAtMs);
  }
}
