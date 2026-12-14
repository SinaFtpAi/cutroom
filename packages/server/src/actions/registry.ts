import type { ProjectRole } from '@cutroom/schema';

import { ACTION_REGISTRY } from './definitions.js';
import type { ActionDefinition } from './types.js';

/**
 * Registry lookup helpers and the app button map (P12.08): one place
 * answers "what is this action", "does this role meet its minimum", "may
 * an agent call it" and "which registry action does this P10 button
 * call". Routes, MCP, CLI and the app all read these helpers instead of
 * keeping their own action lists.
 */

/** Rank of each project role, from least to most power. */
const ROLE_RANKS: Readonly<Record<ProjectRole, number>> = {
  viewer: 0,
  operator: 1,
  approver: 2,
  owner: 3,
};

/** Registry definitions by action name, built once from {@link ACTION_REGISTRY}. */
const ACTION_BY_NAME: ReadonlyMap<string, ActionDefinition> = new Map(
  ACTION_REGISTRY.map((definition) => [definition.name, definition]),
);

/** All registry action names in registry order. */
export const ACTION_NAMES: readonly string[] = ACTION_REGISTRY.map((definition) => definition.name);

/**
 * Finds one action definition by name.
 *
 * @param name - Registry action name.
 * @returns The definition, or undefined for an unknown name.
 */
export function getActionDefinition(name: string): ActionDefinition | undefined {
  return ACTION_BY_NAME.get(name);
}

/**
 * Ranks one project role so role gates compare numbers instead of
 * duplicating order checks. `owner` is highest, matching
 * `plan/factory.md` section 4a.
 *
 * @param role - Project role to rank.
 * @returns Numeric rank: viewer 0, operator 1, approver 2, owner 3.
 */
export function actionRoleRank(role: ProjectRole): number {
  return ROLE_RANKS[role];
}

/**
 * Whether a role meets an action's minimum role.
 *
 * @param role - The actor's project role.
 * @param minimumRole - The action's required minimum role.
 * @returns True when the actor may perform the action.
 */
export function roleMeetsMinimum(role: ProjectRole, minimumRole: ProjectRole): boolean {
  return actionRoleRank(role) >= actionRoleRank(minimumRole);
}

/**
 * Whether an action is marked destructive or publish, which forces a
 * person's confirmation before execution (`plan/factory.md` section 4b).
 *
 * @param definition - Registry definition to inspect.
 * @returns True when a person must confirm before the action runs.
 */
export function requiresPersonConfirmation(definition: ActionDefinition): boolean {
  return definition.destructive || definition.publish;
}

/**
 * Registry action names an agent may call through a scoped invoker or
 * MCP binding. Person-only decisions (`approve-station`,
 * `request-changes`, `decide-proposal`) and station holds are excluded.
 *
 * @returns Agent-allowed action names in registry order.
 */
export function agentActionNames(): readonly string[] {
  return ACTION_REGISTRY.filter((definition) => definition.agentAllowed).map(
    (definition) => definition.name,
  );
}

/**
 * Every P10 app button that changes server data, mapped to the registry
 * action the button calls. Local-only controls (play/pause, layer
 * toggles, read-sheet paging, navigation) change no server state and
 * stay out of this map. Agent buttons from P12.09 reuse the same names.
 */
export const APP_BUTTON_ACTIONS: Readonly<Record<string, string>> = {
  'project-create': 'new-project',
  'project-save': 'update-project',
  'project-priority': 'set-priority',
  'project-member-add': 'add-project-member',
  'edit-create': 'create-edit',
  'upload-start': 'register-upload',
  'hold-take': 'hold-station',
  'hold-release': 'release-station',
  'note-add': 'add-note',
  'range-note-submit': 'add-note',
  'station-approve': 'approve-station',
  'station-request-changes': 'request-changes',
  'station-redo': 'redo-station',
  'station-assign': 'assign-station',
  'script-save': 'save-script',
  'take-pick': 'pick-take',
  'caption-word-save': 'fix-caption-word',
  'cut-nudge': 'nudge-cut',
  'cue-toggle': 'toggle-cue',
  'queue-cancel': 'cancel-job',
  'format-save': 'save-format-version',
  'version-undo': 'undo-version',
  'delete-confirm': 'delete-edit',
  'agent-new-project': 'new-project',
  'agent-add-format': 'add-format',
  'agent-story-versions': 'make-story-versions',
  'agent-fix-judge': 'fix-judge-problems',
  'agent-import-shoots': 'import-shoots',
};

/** Alias kept for callers that spell the map with the `ACTION_` prefix. */
export const ACTION_APP_BUTTONS = APP_BUTTON_ACTIONS;
