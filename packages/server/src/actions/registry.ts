import type { ProjectRole } from '@cutwright/schema';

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
 * One P10 app button (or button family) and the registry action it calls.
 * A `button` ending in `*` is a family whose id ends in a row id, such as
 * `cue-toggle-<cue id>`; the suffix is matched, never stored.
 */
export interface P10AppButton {
  /** Exact button test id, or a prefix ending in `*` for per-row buttons. */
  button: string;
  /** Registry action the button calls. */
  action: string;
}

/**
 * Every P10 app button that changes server data, mapped to the registry
 * action the button calls. Local-only controls (play/pause, layer
 * toggles, read-sheet paging, navigation) change no server state and
 * stay out of this list. Agent buttons from P12.09 reuse the same names.
 * This list is the shared constant the app, the registry test and the
 * command box read, so a renamed button cannot silently unmap.
 */
export const P10_APP_BUTTONS: readonly P10AppButton[] = [
  { button: 'project-create', action: 'new-project' },
  { button: 'project-save', action: 'update-project' },
  { button: 'project-priority', action: 'set-priority' },
  { button: 'project-add-member', action: 'add-project-member' },
  { button: 'edit-create', action: 'create-edit' },
  { button: 'upload-start', action: 'register-upload' },
  { button: 'hold-take', action: 'hold-station' },
  { button: 'hold-release', action: 'release-station' },
  { button: 'note-add', action: 'add-note' },
  { button: 'range-note-submit', action: 'add-note' },
  { button: 'final-note-submit', action: 'add-note' },
  { button: 'take-line-note-add', action: 'add-note' },
  { button: 'station-approve', action: 'approve-station' },
  { button: 'station-request-changes', action: 'request-changes' },
  { button: 'station-redo', action: 'redo-station' },
  { button: 'script-save', action: 'save-script' },
  { button: 'take-use', action: 'pick-take' },
  { button: 'take-agent-pick', action: 'pick-take' },
  { button: 'caption-save', action: 'fix-caption-word' },
  { button: 'caption-merge', action: 'merge-captions' },
  { button: 'caption-split', action: 'split-caption' },
  { button: 'rough-nudge-*', action: 'nudge-cut' },
  { button: 'cue-toggle-*', action: 'toggle-cue' },
  { button: 'queue-cancel', action: 'cancel-job' },
  { button: 'job-cancel', action: 'cancel-job' },
  { button: 'format-save', action: 'save-format-version' },
  { button: 'format-ask-agent', action: 'propose-format-change' },
  { button: 'version-undo-*', action: 'undo-version' },
  { button: 'delete-confirm', action: 'delete-edit' },
  { button: 'agent-new-project', action: 'new-project' },
  { button: 'agent-add-format', action: 'add-format' },
  { button: 'agent-story-versions', action: 'make-story-versions' },
  { button: 'agent-fix-judge', action: 'fix-judge-problems' },
  { button: 'agent-import-shoots', action: 'import-shoots' },
  { button: 'flag-problem-submit', action: 'record-issue-event' },
  { button: 'issue-verdict-submit-*', action: 'issue-verdict' },
  { button: 'proposal-approve-*', action: 'decide-proposal' },
  { button: 'proposal-ask-*', action: 'decide-proposal' },
  { button: 'proposal-reject-*', action: 'decide-proposal' },
];

/**
 * Every exact P10 button id keyed to its registry action, derived from
 * {@link P10_APP_BUTTONS}. Per-row families (`*` entries) are reachable
 * only through {@link actionForAppButton}.
 */
export const APP_BUTTON_ACTIONS: Readonly<Record<string, string>> = Object.fromEntries(
  P10_APP_BUTTONS.filter((entry) => !entry.button.endsWith('*')).map((entry) => [
    entry.button,
    entry.action,
  ]),
);

/**
 * Resolves one app button id to the registry action it calls, including
 * per-row families such as `cue-toggle-<cue id>`.
 *
 * @param button - Button test id as the app renders it.
 * @returns The registry action name, or undefined for a local-only button.
 */
export function actionForAppButton(button: string): string | undefined {
  for (const entry of P10_APP_BUTTONS) {
    if (entry.button.endsWith('*')) {
      if (button.startsWith(entry.button.slice(0, -1))) {
        return entry.action;
      }
    } else if (entry.button === button) {
      return entry.action;
    }
  }
  return undefined;
}

/** Alias kept for callers that spell the map with the `ACTION_` prefix. */
export const ACTION_APP_BUTTONS = APP_BUTTON_ACTIONS;
