import { z } from 'zod';

/**
 * Contract fixtures for the command-box Playwright fake (task P12.09):
 * mirrors the P12.08 `/api/command` parser cases and strict action
 * input schemas for the actions these journeys call, so the fake
 * validates every request body instead of returning hardcoded success.
 */

/** One edit reference accepted in the command page context. */
const ContractEditSchema = z.strictObject({
  id: z.string().trim().min(1),
  title: z.string().trim().min(1),
  projectId: z.string().trim().min(1),
});

/** Request body of `POST /api/command` as P12.08's route accepts it. */
export const CommandRequestSchema = z.strictObject({
  text: z.string().trim().min(1),
  context: z.strictObject({
    edits: z.array(ContractEditSchema).optional(),
    projectId: z.string().trim().min(1).optional(),
    editId: z.string().trim().min(1).optional(),
    stationId: z.string().trim().min(1).optional(),
  }),
});

/** Validated command request body. */
export type CommandRequest = z.infer<typeof CommandRequestSchema>;

/** One proposed action as the parser returns it. */
export interface ContractProposal {
  /** Registry action name. */
  action: string;
  /** Validated action input. */
  input: Record<string, unknown>;
  /** Whether the person must confirm before it runs. */
  requiresConfirmation: boolean;
}

/** One command input and the proposals the parser returns for it. */
export interface CommandContractCase {
  /** Typed command text. */
  text: string;
  /** Page context sent with the text. */
  context: CommandRequest['context'];
  /** Proposals the parser returns. */
  proposals: readonly ContractProposal[];
}

/**
 * Command cases used by the journeys. The reel sentence mirrors the
 * P12.08 parser test; the delete sentence pins the UI second-click path
 * for a destructive proposal (the current parser has no destructive
 * phrase); unknown text proposes nothing.
 */
export const COMMAND_CONTRACT_CASES: readonly CommandContractCase[] = [
  {
    text: 'make reel 16 urgent and move it before 17',
    context: {
      editId: 'edit-16',
      edits: [
        { id: 'edit-16', title: 'reel 16', projectId: 'project-16' },
        { id: 'edit-17', title: 'reel 17', projectId: 'project-16' },
      ],
    },
    proposals: [
      {
        action: 'set-priority',
        input: { projectId: 'project-16', priority: 'urgent' },
        requiresConfirmation: false,
      },
      {
        action: 'move-edit',
        input: { editId: 'edit-16', beforeEditId: 'edit-17' },
        requiresConfirmation: false,
      },
    ],
  },
  {
    text: 'delete reel 16',
    context: {
      projectId: 'project-16',
      edits: [
        { id: 'edit-16', title: 'reel 16', projectId: 'project-16' },
        { id: 'edit-17', title: 'reel 17', projectId: 'project-16' },
      ],
    },
    proposals: [
      {
        action: 'delete-edit',
        input: { editId: 'edit-16' },
        requiresConfirmation: true,
      },
    ],
  },
];

/**
 * Serialises a value with sorted object keys for exact comparison.
 *
 * @param value - JSON-like value to serialise.
 * @returns The canonical JSON text.
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Returns the proposals for one validated command body, matching only
 * a full fixture case so a missing `edits` context or extra key returns
 * no proposals exactly as the parser does for unresolved text.
 *
 * @param body - Validated command request body.
 * @returns The matching proposals, or an empty list.
 */
export function proposalsForCommand(body: CommandRequest): readonly ContractProposal[] {
  const matched = COMMAND_CONTRACT_CASES.find(
    (entry) =>
      entry.text === body.text && canonicalJson(entry.context) === canonicalJson(body.context),
  );
  return matched?.proposals ?? [];
}

/** Strict input schemas for the actions these journeys dispatch. */
const ACTION_INPUT_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  'set-priority': z.strictObject({
    projectId: z.string().trim().min(1),
    priority: z.enum(['urgent', 'high', 'normal', 'low']),
  }),
  'move-edit': z.strictObject({
    editId: z.string().trim().min(1),
    beforeEditId: z.string().trim().min(1).nullable().optional(),
  }),
  'new-project': z.strictObject({
    name: z.string().trim().min(1),
    priority: z.enum(['urgent', 'high', 'normal', 'low']).optional(),
  }),
  'undo-version': z.strictObject({ versionId: z.string().trim().min(1) }),
  'delete-edit': z.strictObject({ editId: z.string().trim().min(1) }),
};

/** Request body envelope of `POST /api/actions/:name`. */
const DispatchBodySchema = z.strictObject({
  input: z.record(z.string(), z.unknown()),
  confirmed: z.boolean().optional(),
});

/** Request body of `POST /api/actions/:id/confirm`. */
export const ConfirmBodySchema = z.strictObject({});

/** Validated action dispatch payload. */
export interface ContractDispatch {
  /** Parsed strict action input. */
  input: Record<string, unknown>;
  /** Explicit person confirmation, when the body carried one. */
  confirmed?: boolean | undefined;
}

/**
 * Validates one dispatch body against the strict fake registry schema.
 *
 * @param name - Action name from the route path.
 * @param raw - Parsed JSON request body.
 * @returns The validated input and confirmation flag, or undefined.
 */
export function parseActionDispatch(name: string, raw: unknown): ContractDispatch | undefined {
  const schema = ACTION_INPUT_SCHEMAS[name];
  if (schema === undefined) {
    return undefined;
  }
  const body = DispatchBodySchema.safeParse(raw);
  if (!body.success) {
    return undefined;
  }
  const input = schema.safeParse(body.data.input);
  if (!input.success || input.data === null || typeof input.data !== 'object') {
    return undefined;
  }
  return {
    input: input.data as Record<string, unknown>,
    ...(body.data.confirmed === undefined ? {} : { confirmed: body.data.confirmed }),
  };
}
