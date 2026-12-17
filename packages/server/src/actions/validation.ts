import { CutwrightError, finding } from '@cutwright/core';
import { ActorSchema, ProjectRoleSchema } from '@cutwright/schema';
import type { ProjectRole } from '@cutwright/schema';

import {
  ACTION_AGENT_FORBIDDEN_CODE,
  ACTION_INVALID_INPUT_CODE,
  ACTION_ROLE_CODE,
  ACTION_UNKNOWN_CODE,
} from './codes.js';
import { getActionDefinition, roleMeetsMinimum } from './registry.js';
import type { ActionActor, ActionDefinition } from './types.js';

/**
 * Boundary validation shared by the action engine (P12.08): action name
 * lookup, actor and role parsing, strict input parsing and the agent and
 * role gates. Every refusal throws a `CutwrightError` with a registered
 * CR-E935x finding before an action row is created or a handler runs.
 */

/**
 * Builds a typed action error in the one shape callers here throw.
 *
 * @param code - Registered CR-E935x finding code.
 * @param message - One sentence naming the problem.
 * @param hint - The exact fix.
 * @param data - Optional structured data for the complete envelope.
 * @returns The error to throw.
 */
export function actionError(
  code: string,
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(
    finding(code, {
      message,
      hint,
      ...(data === undefined ? {} : { data }),
    }),
  );
}

/**
 * Looks up a registry action, refusing unknown names with CR-E9350.
 *
 * @param name - Registry action name from a request or plan step.
 * @returns The matching definition.
 * @throws {CutwrightError} `CR-E9350` when the name is not in the registry.
 */
export function requireDefinition(name: string): ActionDefinition {
  const definition = getActionDefinition(name);
  if (definition === undefined) {
    throw actionError(
      ACTION_UNKNOWN_CODE,
      `Unknown action '${name}'.`,
      'List the registry actions with cutwright action or GET /api/actions.',
      { action: name },
    );
  }
  return definition;
}

/**
 * Parses an actor string at the boundary and refuses `server`/`import`
 * actors, which never call the action registry.
 *
 * @param actor - Raw actor string from the request.
 * @returns A `user:<id>` or `agent:<run id>` actor.
 * @throws {CutwrightError} `CR-E9351` when the actor is malformed or not a
 *   person or agent.
 */
export function parseActionActor(actor: string): ActionActor {
  const parsed = ActorSchema.safeParse(actor);
  if (
    !parsed.success ||
    (parsed.data !== 'server' &&
      parsed.data !== 'import' &&
      !parsed.data.startsWith('user:') &&
      !parsed.data.startsWith('agent:'))
  ) {
    throw actionError(
      ACTION_INVALID_INPUT_CODE,
      `Action actor '${actor}' is not user:<id> or agent:<run id>.`,
      'Pass user:<id> for a person or agent:<run id> for an agent run.',
      { actor },
    );
  }
  if (parsed.data === 'server' || parsed.data === 'import') {
    throw actionError(
      ACTION_INVALID_INPUT_CODE,
      `Action actor '${parsed.data}' cannot call the action registry.`,
      'Actions run as a person (user:<id>) or an agent run (agent:<run id>).',
      { actor },
    );
  }
  return parsed.data;
}

/**
 * Parses a project role string at the boundary.
 *
 * @param role - Raw role string from the request.
 * @returns The matching project role.
 * @throws {CutwrightError} `CR-E9351` when the role is unknown.
 */
export function parseActionRole(role: string): ProjectRole {
  const parsed = ProjectRoleSchema.safeParse(role);
  if (!parsed.success) {
    throw actionError(
      ACTION_INVALID_INPUT_CODE,
      `Unknown project role '${role}'.`,
      'Use owner, approver, operator or viewer.',
      { role },
    );
  }
  return parsed.data;
}

/**
 * Whether an actor is an agent run.
 *
 * @param actor - Parsed action actor.
 * @returns True for `agent:<run id>`.
 */
export function isAgentActor(actor: ActionActor): boolean {
  return actor.startsWith('agent:');
}

/**
 * Refuses an agent calling a person-only action with CR-E9353.
 *
 * @param definition - Action definition being called.
 * @param actor - Parsed actor.
 * @throws {CutwrightError} `CR-E9353` when an agent calls an action marked
 *   not allowed to agents.
 */
export function enforceAgentAllowed(definition: ActionDefinition, actor: ActionActor): void {
  if (isAgentActor(actor) && !definition.agentAllowed) {
    throw actionError(
      ACTION_AGENT_FORBIDDEN_CODE,
      `Agent action '${definition.name}' is not allowed; a person must do it.`,
      'Let a person approve a station, request changes or decide a proposal.',
      { action: definition.name, actor },
    );
  }
}

/**
 * Refuses an actor whose role is below the action minimum with CR-E9352.
 *
 * @param definition - Action definition being called.
 * @param role - Parsed project role of the actor.
 * @throws {CutwrightError} `CR-E9352` when the role is too low.
 */
export function enforceMinimumRole(definition: ActionDefinition, role: ProjectRole): void {
  if (!roleMeetsMinimum(role, definition.minimumRole)) {
    throw actionError(
      ACTION_ROLE_CODE,
      `Action '${definition.name}' needs the ${definition.minimumRole} role; the actor has ${role}.`,
      `Ask a project member with the ${definition.minimumRole} role to run this action.`,
      { action: definition.name, role, minimumRole: definition.minimumRole },
    );
  }
}

/**
 * Parses an action input with its strict schema, returning a plain
 * record for storage and handlers.
 *
 * @param definition - Action definition holding the schema.
 * @param input - Raw input from the request (defaults to `{}`).
 * @returns The parsed input as a plain record.
 * @throws {CutwrightError} `CR-E9351` with the first schema issue path.
 */
export function parseActionInput(
  definition: ActionDefinition,
  input: unknown,
): Record<string, unknown> {
  const parsed = definition.schema.safeParse(input ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue === undefined ? '' : issue.path.map(String).join('.');
    const detail = issue === undefined ? 'Invalid input.' : issue.message;
    throw actionError(
      ACTION_INVALID_INPUT_CODE,
      `Action '${definition.name}' input is invalid${path === '' ? '' : ` at '${path}'`}: ${detail}`,
      `Fix the input to match the '${definition.name}' schema from GET /api/actions.`,
      {
        action: definition.name,
        path,
        issues: parsed.error.issues.map((item) => ({
          path: item.path.map(String).join('.'),
          message: item.message,
        })),
      },
    );
  }
  return parsed.data;
}
