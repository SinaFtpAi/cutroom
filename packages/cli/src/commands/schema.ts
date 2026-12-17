import { finding } from '@cutwright/core';
import { JSON_SCHEMA_KINDS, jsonSchemaFor, renderJsonSchema } from '@cutwright/schema';
import type { JsonSchemaKind } from '@cutwright/schema';

import type { CommandOutcome } from '../render.js';

/**
 * Runs `cutwright schema <workspace|preset|edit|block|cues>`: prints the
 * JSON Schema of one user file kind, generated from its zod schema so the
 * command, the committed `schemas/` files and editors always agree.
 *
 * @param args - The schema kind as given.
 * @returns The outcome: the schema object, or a usage finding.
 */
export function schemaCommand(args: { kind: string }): CommandOutcome {
  const command = 'schema';
  const isKind = (value: string): value is JsonSchemaKind =>
    (JSON_SCHEMA_KINDS as readonly string[]).includes(value);
  if (!isKind(args.kind)) {
    return {
      command,
      findings: [
        finding('CR-E8001', {
          message: `Unknown schema kind '${args.kind}'.`,
          hint: `Use one of: ${JSON_SCHEMA_KINDS.join(', ')}.`,
          data: { kind: args.kind, kinds: [...JSON_SCHEMA_KINDS] },
        }),
      ],
    };
  }
  return {
    command,
    result: jsonSchemaFor(args.kind),
    findings: [],
    humanLines: [renderJsonSchema(args.kind)],
  };
}
