import type {
  ActionApiBinding,
  ActionCliBinding,
  ActionCliOption,
  ActionDefinition,
  ActionMcpBinding,
} from './types.js';
import { ACTION_REGISTRY } from './definitions.js';
import { requiresPersonConfirmation } from './registry.js';

/**
 * Generated bindings from the one action registry (P12.08): the API
 * route table, the MCP tools an agent may call and the CLI action
 * bindings. No binding table is hand-written, so adding or renaming a
 * registry action cannot leave one surface stale; the registry test
 * enumerates every action and checks all three outputs.
 */

/**
 * MCP tool name for one registry action: `action_<snake case>`.
 *
 * @param action - Registry action name such as `pick-take`.
 * @returns The MCP tool name, for example `action_pick_take`.
 */
export function actionMcpToolName(action: string): string {
  return `action_${action.replaceAll('-', '_')}`;
}

/**
 * Generates the API route table from the registry.
 *
 * @returns One binding per registry action, in registry order.
 */
export function buildActionApiBindings(): ActionApiBinding[] {
  return ACTION_REGISTRY.map((definition) => ({
    action: definition.name,
    method: definition.api.method,
    path: definition.api.path,
    mode: definition.mode,
    minimumRole: definition.minimumRole,
    requiresConfirmation: requiresPersonConfirmation(definition),
    agentAllowed: definition.agentAllowed,
  }));
}

/**
 * Generates the agent MCP tool bindings from the registry. Actions with
 * `agentAllowed: false` produce no binding, so approve, request-changes
 * and decide-proposal are absent for agents by construction.
 *
 * @returns One write tool per agent-allowed action, in registry order.
 */
export function buildActionMcpBindings(): ActionMcpBinding[] {
  return ACTION_REGISTRY.filter((definition) => definition.agentAllowed).map((definition) => ({
    action: definition.name,
    name: actionMcpToolName(definition.name),
    title: definition.title,
    description: definition.description,
    schema: definition.schema,
    mode: 'write',
    requiresConfirmation: requiresPersonConfirmation(definition),
    agentAllowed: true,
  }));
}

/**
 * Generates the CLI option list for one action binding.
 *
 * @param definition - Registry definition.
 * @returns Flags accepted by `cutroom action <name>`.
 */
function cliOptionsFor(definition: ActionDefinition): ActionCliOption[] {
  const options: ActionCliOption[] = [
    {
      flag: '--input',
      valueName: '<json>',
      description: 'Action input as one JSON object.',
    },
    {
      flag: '--actor',
      valueName: '<user:id>',
      description: 'Acting person for the server action log.',
    },
    {
      flag: '--role',
      valueName: '<role>',
      description: 'Project role of the acting person.',
    },
  ];
  if (requiresPersonConfirmation(definition)) {
    options.push({
      flag: '--confirm',
      description: 'Confirm that this destructive or publish action should run.',
    });
  }
  return options;
}

/**
 * Generates the CLI bindings from the registry. Every action is a leaf
 * of the `cutroom action` command; destructive and publish actions add
 * `--confirm`.
 *
 * @returns One binding per registry action, in registry order.
 */
export function buildActionCliBindings(): ActionCliBinding[] {
  return ACTION_REGISTRY.map((definition) => {
    const confirmSuffix = requiresPersonConfirmation(definition) ? ' --confirm' : '';
    return {
      action: definition.name,
      command: 'action',
      usage: `cutroom action ${definition.name} --input '<json>'${confirmSuffix}`,
      title: definition.title,
      description: definition.description,
      options: cliOptionsFor(definition),
    };
  });
}
