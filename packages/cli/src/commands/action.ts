import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import {
  ACTION_EXECUTION_CODE,
  ACTION_UNKNOWN_CODE,
  buildActionCliBindings,
  getActionDefinition,
  requiresPersonConfirmation,
} from '@cutwright/server';
import type { ActionCliBinding } from '@cutwright/server';

import type { CommandContext, CommandOutcome } from '../render.js';

/**
 * Environment variable carrying the server authorization token. Matches
 * the name P9.12 sync and the server-mode MCP client read, so one exported
 * `CUTWRIGHT_TOKEN` authenticates every CLI command.
 */
export const CUTWRIGHT_TOKEN_ENV = 'CUTWRIGHT_TOKEN';

/**
 * `cutwright action` (P12.08): the CLI binding generated from the server
 * action registry. With no action name it lists every registry binding;
 * with an action name it validates input against the action's strict
 * schema and forwards one request to the injected server transport.
 * Destructive and publish actions require `--confirm`; the server still
 * asks a person before running them. The caller never sends an actor or
 * role: the server derives both from its authenticated session and the
 * project membership.
 */

/** Arguments parsed from the CLI for one action invocation. */
export interface ActionCommandArgs {
  /** Registry action name; omitted to list the registry. */
  action?: string;
  /** Action input as one JSON object string; defaults to `{}`. */
  input?: string;
  /** Confirm a destructive or publish action. */
  confirm?: boolean;
}

/** One validated action request sent to the server transport. */
export interface ActionCliExecutorRequest {
  /** Registry action name. */
  name: string;
  /** Parsed input object validated against the action schema. */
  input: Record<string, unknown>;
  /** Whether the person confirmed a destructive or publish action. */
  confirmed: boolean;
}

/** Result the server transport returns for one action request. */
export interface ActionCliExecutorResult {
  /** True when the action finished successfully. */
  ok: boolean;
  /** Action result payload when successful. */
  result?: unknown;
  /** Findings explaining a refusal or failure. */
  findings?: readonly Finding[];
}

/** Server transport that runs one validated action request. */
export type ActionCliExecutor = (
  request: ActionCliExecutorRequest,
) => Promise<ActionCliExecutorResult>;

/**
 * Returns the CLI bindings generated from the server action registry.
 *
 * @returns One CLI binding per registry action, in registry order.
 */
export function actionCliBindings(): ActionCliBinding[] {
  return buildActionCliBindings();
}

/**
 * Builds one refusal outcome with a single finding.
 *
 * @param code - Registered finding code.
 * @param message - One sentence naming the problem.
 * @param hint - Exact fix.
 * @param data - Optional structured data.
 * @returns The command outcome.
 */
function refusal(
  code: string,
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): CommandOutcome {
  return {
    command: 'action',
    findings: [finding(code, { message, hint, ...(data === undefined ? {} : { data }) })],
  };
}

/**
 * Parses the `--input` JSON text into a plain object, refusing malformed
 * JSON or a non-object value with CR-E9351 before schema validation.
 *
 * @param raw - Raw JSON text.
 * @returns Either the parsed record or a refusal outcome.
 */
function parseInputJson(
  raw: string,
): { parsed: Record<string, unknown> } | { outcome: CommandOutcome } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      outcome: refusal(
        'CR-E9351',
        'Action input is not valid JSON.',
        'Pass --input with one JSON object, for example --input \'{"name":"Demo"}\'.',
      ),
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      outcome: refusal(
        'CR-E9351',
        'Action input must be one JSON object.',
        'Pass --input with a JSON object such as {} or {"name":"Demo"}.',
      ),
    };
  }
  return { parsed: parsed as Record<string, unknown> };
}

/**
 * Builds the default server transport for `cutwright action` from the
 * CLI environment. `CUTWRIGHT_SERVER_URL` names the server; `CUTWRIGHT_TOKEN`,
 * when set, authenticates the request so the server can derive the person
 * and role. Without a server URL the command has no transport and says so.
 *
 * @param context - Command context carrying the environment.
 * @returns The transport, or undefined when no server URL is configured.
 */
export function createServerActionExecutor(context: CommandContext): ActionCliExecutor | undefined {
  const serverUrl = context.env.CUTWRIGHT_SERVER_URL?.trim();
  if (serverUrl === undefined || serverUrl === '') {
    return undefined;
  }
  const serverToken = context.env[CUTWRIGHT_TOKEN_ENV];
  return async (request) => {
    try {
      const response = await fetch(
        `${serverUrl.replace(/\/+$/u, '')}/api/actions/${encodeURIComponent(request.name)}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(serverToken === undefined || serverToken === ''
              ? {}
              : { authorization: `Bearer ${serverToken}` }),
          },
          // The frozen P9.13 action body carries the input only; the
          // server derives the actor and role from the session.
          body: JSON.stringify({ input: request.input }),
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        },
      );
      const body = (await response.json()) as {
        ok?: boolean;
        result?: unknown;
        findings?: readonly Finding[];
      };
      return {
        ok: body.ok ?? response.ok,
        ...(body.result === undefined ? {} : { result: body.result }),
        ...(body.findings === undefined ? {} : { findings: body.findings }),
      };
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        findings: [
          finding(ACTION_EXECUTION_CODE, {
            message: `Could not reach the Cutwright server: ${reason}.`,
            hint: 'Check CUTWRIGHT_SERVER_URL and CUTWRIGHT_TOKEN, start the server, then run the action again.',
            data: { action: request.name },
          }),
        ],
      };
    }
  };
}

/**
 * Runs `cutwright action [name]`: lists generated bindings when no action
 * is named, otherwise validates the action name, JSON input, schema and
 * confirmation flag and forwards the request to `execute`.
 *
 * @param args - Action name, input text and confirmation flag.
 * @param context - Command context carrying the server environment.
 * @param execute - Server transport; the command never sends an actor or role.
 * @returns The command outcome; findings carry registered CR-E935x codes.
 */
export async function actionCommand(
  args: ActionCommandArgs,
  context: CommandContext,
  execute?: ActionCliExecutor,
): Promise<CommandOutcome> {
  const bindings = actionCliBindings();
  const actionName = args.action?.trim() ?? '';
  if (actionName === '') {
    return {
      command: 'action',
      result: { actions: bindings },
      findings: [],
      humanLines: bindings.map((binding) => `${binding.usage} - ${binding.title}`),
    };
  }
  const definition = getActionDefinition(actionName);
  if (definition === undefined) {
    return refusal(
      ACTION_UNKNOWN_CODE,
      `Unknown action '${actionName}'.`,
      'Run cutwright action with no name to list the registry actions.',
      { action: actionName },
    );
  }
  const parsedInput = parseInputJson(args.input ?? '{}');
  if ('outcome' in parsedInput) {
    return parsedInput.outcome;
  }
  const validation = definition.schema.safeParse(parsedInput.parsed);
  if (!validation.success) {
    const issue = validation.error.issues[0];
    const path = issue === undefined ? '' : issue.path.map(String).join('.');
    return refusal(
      'CR-E9351',
      `Action '${actionName}' input is invalid${path === '' ? '' : ` at '${path}'`}: ${issue?.message ?? 'invalid input'}.`,
      `Fix the input to match the '${actionName}' schema from GET /api/actions.`,
      { action: actionName, path },
    );
  }
  if (requiresPersonConfirmation(definition) && args.confirm !== true) {
    return refusal(
      'CR-E9354',
      `Action '${actionName}' is ${definition.publish ? 'publish' : 'destructive'} and needs --confirm.`,
      `Review the action, then run cutwright action ${actionName} with --confirm.`,
      { action: actionName },
    );
  }
  const transport = execute ?? createServerActionExecutor(context);
  if (transport === undefined) {
    return refusal(
      ACTION_EXECUTION_CODE,
      'The CLI action command has no server transport.',
      'Set CUTWRIGHT_SERVER_URL and CUTWRIGHT_TOKEN for the Cutwright server, or run the action through the server API.',
      { action: actionName },
    );
  }
  const response = await transport({
    name: actionName,
    input: validation.data,
    confirmed: args.confirm === true,
  });
  const findings = response.findings ?? [];
  if (!response.ok && findings.length === 0) {
    return refusal(
      ACTION_EXECUTION_CODE,
      `Action '${actionName}' failed without a finding.`,
      'Check the server log for this action, then try again.',
      { action: actionName },
    );
  }
  return {
    command: 'action',
    ...(response.result === undefined ? {} : { result: response.result }),
    findings,
  };
}
