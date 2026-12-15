import type { CommandEditContext, CommandPageContext } from '../actions/api.js';
import type { EditSummary } from '../api/client.js';
import type { ResolvedRoute } from '../router/router.js';
import { stationEditIdFromSearch } from '../router/router.js';

/**
 * Page context of the command box (task P12.09, design spec section
 * 6): every page sends the ids it owns to `POST /api/command`, so the
 * server can resolve "this reel" or "this station" in that page's
 * context. A pure helper so the mapping is unit-tested without a DOM.
 */

/**
 * Projects one loaded project's edits into the edit references the
 * command parser resolves reel titles and numbers against.
 *
 * @param project - The loaded project detail with its edits.
 * @returns Edit references in the project's loaded order.
 */
export function commandEditsForProject(project: {
  id: string;
  edits: readonly Pick<EditSummary, 'id' | 'title' | 'projectId'>[];
}): CommandEditContext[] {
  return project.edits.map((edit) => ({
    id: edit.id,
    title: edit.title,
    projectId: edit.projectId === '' ? project.id : edit.projectId,
  }));
}

/**
 * Builds the context ids for one route, before loaded edits attach.
 *
 * @param route - The route the shell resolved.
 * @param search - The address bar query string, such as `?edit=edit-1`.
 * @returns The route's page context.
 */
function routeContext(route: ResolvedRoute, search: string): CommandPageContext {
  switch (route.name) {
    case 'project':
      return { projectId: route.projectId };
    case 'edit':
      return { editId: route.editId };
    case 'upload':
      return { editId: route.editId };
    case 'station': {
      const editId = stationEditIdFromSearch(search);
      return {
        stationId: route.stationId,
        ...(editId === undefined ? {} : { editId }),
      };
    }
    case 'login':
    case 'inbox':
    case 'projects':
    case 'newEdit':
    case 'redirect':
      return {};
  }
}

/**
 * Builds the command-box page context for one resolved route and the
 * page's loaded project edits.
 *
 * @param route - The route the shell resolved.
 * @param search - The address bar query string, such as `?edit=edit-1`.
 * @param edits - Loaded edits from {@link commandEditsForProject}, when any.
 * @returns The page context, with absent ids and empty edits omitted.
 */
export function commandContextForRoute(
  route: ResolvedRoute,
  search: string,
  edits: readonly CommandEditContext[] = [],
): CommandPageContext {
  const context = routeContext(route, search);
  return edits.length === 0 ? context : { ...context, edits };
}
