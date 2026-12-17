import { z } from 'zod';

import { buildActionMcpBindings } from '@cutwright/server';

/**
 * MCP action bindings (P12.08): one write tool per agent-allowed action
 * of the server's action registry, generated from that registry so the
 * MCP surface can never drift from the API, CLI or command box. Person
 * decisions (`approve-station`, `request-changes`, `decide-proposal`)
 * have no binding because the registry marks them not allowed to agents.
 *
 * Every action tool carries the MCP `confirm` input beside the action
 * schema: the write guard refuses a call without `confirm: true` before
 * the CLI runs, and destructive or publish actions also pass `--confirm`
 * so the server can hand the decision to a person. The caller never names
 * an actor or role; the server derives both from its authenticated
 * session and project membership (P12.08 fix round, finding 12).
 */

/**
 * Input keys of an action that hold paths and must stay inside the
 * scoped edit. Every other action input holds row ids, names or text.
 */
const ACTION_PATH_KEYS: Readonly<Record<string, readonly string[]>> = {
  'import-shoots': ['sourceDir'],
};

/** One MCP action tool as data: name, schema, confirmation flag and CLI argv. */
export interface McpActionToolSpec {
  /** MCP tool name, `action_<snake case of the action name>`. */
  name: string;
  /** Short human title shown by MCP clients. */
  title: string;
  /** What the tool does, in plain words. */
  description: string;
  /** MCP action tools always write state; clients must treat them as writes. */
  mode: 'write';
  /** Registry action name the tool invokes. */
  action: string;
  /** Whether a person must confirm before the action runs. */
  requiresConfirmation: boolean;
  /** Strict input schema, plus `confirm` for the MCP write guard. */
  schema: z.ZodObject<z.ZodRawShape>;
  /** Input keys holding paths that must stay inside an edit scope. */
  pathKeys: readonly string[];
  /**
   * Builds the `cutwright` arguments for one validated action input.
   *
   * @param input - Validated action input.
   * @returns Arguments after `cutwright`, including `action` and `--input`.
   */
  build: (input: Record<string, unknown>) => string[];
}

/**
 * Every MCP action tool generated from the server registry, in registry
 * order. Each binds to `cutwright action <name> --input <json>`, the same
 * CLI entry a person uses, so no path bypasses the registry.
 */
export const ACTION_MCP_TOOLS: readonly McpActionToolSpec[] = buildActionMcpBindings().map(
  (binding) => ({
    name: binding.name,
    title: binding.title,
    description: binding.description,
    mode: 'write',
    action: binding.action,
    requiresConfirmation: binding.requiresConfirmation,
    schema: binding.schema.extend({ confirm: z.boolean().optional() }),
    pathKeys: ACTION_PATH_KEYS[binding.action] ?? [],
    build: (input: Record<string, unknown>): string[] => {
      // `confirm` is the MCP guard flag, not an action input: the action
      // schema is strict, so it must never reach `--input`.
      const { confirm, ...actionInput } = input;
      return [
        'action',
        binding.action,
        '--input',
        JSON.stringify(actionInput),
        ...(confirm === true ? ['--confirm'] : []),
      ];
    },
  }),
);

/**
 * Finds one generated action tool by MCP tool name.
 *
 * @param name - MCP tool name, for example `action_pick_take`.
 * @returns The tool spec, or undefined when the tool is not exposed to agents.
 */
export function findActionTool(name: string): McpActionToolSpec | undefined {
  return ACTION_MCP_TOOLS.find((tool) => tool.name === name);
}

/**
 * Finds one generated action tool by registry action name.
 *
 * @param action - Registry action name, for example `pick-take`.
 * @returns The tool spec, or undefined when the action is not allowed to agents.
 */
export function findActionToolByAction(action: string): McpActionToolSpec | undefined {
  return ACTION_MCP_TOOLS.find((tool) => tool.action === action);
}
