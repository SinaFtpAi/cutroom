import type { z } from 'zod';

import { ACTION_HANDLERS } from './handlers.js';
import { ACTION_INPUT_SCHEMAS } from './schemas.js';
import type {
  ActionApiRoute,
  ActionContext,
  ActionDefinition,
  ActionHandlerOutcome,
} from './types.js';

/**
 * The action registry definitions (P12.08): the single list of every
 * action the app, command box, API routes, MCP tools, CLI and agent jobs
 * may call. Each entry names its schema, minimum project role, direct or
 * agent mode, API route and confirmation risk; the generated bindings in
 * `bindings.ts` read only this list.
 */

/**
 * Route of one action that has no dedicated route in the frozen §12 table:
 * the generic `POST /api/actions/:name` family, with the name filled in so
 * every generated binding is unambiguous.
 *
 * @param name - Registry action name.
 * @returns The concrete action route.
 */
function actionRoute(name: string): ActionApiRoute {
  return { method: 'POST', path: `/api/actions/${name}` };
}

/**
 * Checks one definition through the shared erasure helper below:
 * schemas are strict objects; direct actions receive typed input after
 * the engine parsed it with the same schema.
 *
 * @param definition - Definition parts with a typed schema and handler.
 * @returns The erased registry definition.
 */
function defineAction<S extends z.ZodObject<z.ZodRawShape>>(definition: {
  name: string;
  title: string;
  description: string;
  mode: 'direct' | 'agent';
  schema: S;
  minimumRole: ActionDefinition['minimumRole'];
  agentAllowed?: boolean;
  destructive?: boolean;
  publish?: boolean;
  api: ActionApiRoute;
  execute?: (input: z.infer<S>, context: ActionContext) => Promise<ActionHandlerOutcome>;
}): ActionDefinition {
  const execute = definition.execute;
  return {
    name: definition.name,
    title: definition.title,
    description: definition.description,
    mode: definition.mode,
    schema: definition.schema,
    minimumRole: definition.minimumRole,
    agentAllowed: definition.agentAllowed ?? true,
    destructive: definition.destructive ?? false,
    publish: definition.publish ?? false,
    api: definition.api,
    ...(execute === undefined
      ? {}
      : {
          execute: (input: Record<string, unknown>, context: ActionContext) =>
            execute(input as unknown as z.infer<S>, context),
        }),
  };
}

/**
 * Every registry action in presentation order: station direct changes,
 * station lifecycle and review, projects/edits/formats/versions, event
 * logging, then agent actions. The order drives `GET /api/actions`, CLI
 * listings and generated bindings, so it stays stable.
 */
export const ACTION_REGISTRY: readonly ActionDefinition[] = [
  defineAction({
    name: 'pick-take',
    title: 'Pick a take',
    description: 'Choose one take for a script line and re-plan its range.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['pick-take'],
    minimumRole: 'operator',
    api: actionRoute('pick-take'),
    execute: ACTION_HANDLERS['pick-take'],
  }),
  defineAction({
    name: 'fix-caption-word',
    title: 'Fix a caption word',
    description: 'Replace the text of one caption line and re-render its range.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['fix-caption-word'],
    minimumRole: 'operator',
    api: actionRoute('fix-caption-word'),
    execute: ACTION_HANDLERS['fix-caption-word'],
  }),
  defineAction({
    name: 'nudge-cut',
    title: 'Nudge a cut',
    description: 'Move one cut by a whole number of frames and re-plan its ripple.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['nudge-cut'],
    minimumRole: 'operator',
    api: actionRoute('nudge-cut'),
    execute: ACTION_HANDLERS['nudge-cut'],
  }),
  defineAction({
    name: 'toggle-cue',
    title: 'Toggle a cue',
    description: 'Turn one graphics or sound cue on or off and re-render its range.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['toggle-cue'],
    minimumRole: 'operator',
    api: actionRoute('toggle-cue'),
    execute: ACTION_HANDLERS['toggle-cue'],
  }),
  defineAction({
    name: 'merge-captions',
    title: 'Merge captions',
    description: 'Merge two adjacent caption chunks into one and re-render their range.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['merge-captions'],
    minimumRole: 'operator',
    api: actionRoute('merge-captions'),
    execute: ACTION_HANDLERS['merge-captions'],
  }),
  defineAction({
    name: 'split-caption',
    title: 'Split a caption',
    description: 'Split one caption chunk at a frame and re-render both ranges.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['split-caption'],
    minimumRole: 'operator',
    api: actionRoute('split-caption'),
    execute: ACTION_HANDLERS['split-caption'],
  }),
  defineAction({
    name: 'set-priority',
    title: 'Set project priority',
    description: 'Change a project priority so the scheduler and inbox order it correctly.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['set-priority'],
    minimumRole: 'owner',
    api: actionRoute('set-priority'),
    execute: ACTION_HANDLERS['set-priority'],
  }),
  defineAction({
    name: 'assign-station',
    title: 'Assign a station',
    description: 'Assign a station to one person in the project.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['assign-station'],
    minimumRole: 'approver',
    api: actionRoute('assign-station'),
    execute: ACTION_HANDLERS['assign-station'],
  }),
  defineAction({
    name: 'hold-station',
    title: 'Take a station hold',
    description: 'Take the soft hold on a station so others see who is reviewing it.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['hold-station'],
    minimumRole: 'approver',
    agentAllowed: false,
    api: { method: 'POST', path: '/api/stations/:id/hold' },
    execute: ACTION_HANDLERS['hold-station'],
  }),
  defineAction({
    name: 'release-station',
    title: 'Release a station hold',
    description: 'Release your soft hold on a station.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['release-station'],
    minimumRole: 'approver',
    agentAllowed: false,
    api: { method: 'POST', path: '/api/stations/:id/release' },
    execute: ACTION_HANDLERS['release-station'],
  }),
  defineAction({
    name: 'approve-station',
    title: 'Approve a station',
    description: 'Approve a station draft; only a person with the approver role may do this.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['approve-station'],
    minimumRole: 'approver',
    agentAllowed: false,
    api: { method: 'POST', path: '/api/stations/:id/approve' },
    execute: ACTION_HANDLERS['approve-station'],
  }),
  defineAction({
    name: 'request-changes',
    title: 'Request changes',
    description: 'Send a station draft back for revision with a note on behalf of a person.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['request-changes'],
    minimumRole: 'approver',
    agentAllowed: false,
    api: { method: 'POST', path: '/api/stations/:id/request-changes' },
    execute: ACTION_HANDLERS['request-changes'],
  }),
  defineAction({
    name: 'redo-station',
    title: 'Redo a station',
    description: 'Throw away a station draft and start a fresh draft with a reason.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['redo-station'],
    minimumRole: 'approver',
    api: { method: 'POST', path: '/api/stations/:id/redo' },
    execute: ACTION_HANDLERS['redo-station'],
  }),
  defineAction({
    name: 'add-note',
    title: 'Add a station note',
    description: 'Add a range, frame, caption, take or station note to a station.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['add-note'],
    minimumRole: 'operator',
    api: { method: 'POST', path: '/api/stations/:id/notes' },
    execute: ACTION_HANDLERS['add-note'],
  }),
  defineAction({
    name: 'save-script',
    title: 'Save the script',
    description: 'Save the edit script as a new version with an audit author.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['save-script'],
    minimumRole: 'operator',
    api: actionRoute('save-script'),
    execute: ACTION_HANDLERS['save-script'],
  }),
  defineAction({
    name: 'delete-edit',
    title: 'Delete an edit',
    description: 'Delete an edit and its generated files; waits for a person to confirm.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['delete-edit'],
    minimumRole: 'owner',
    destructive: true,
    api: actionRoute('delete-edit'),
    execute: ACTION_HANDLERS['delete-edit'],
  }),
  defineAction({
    name: 'cancel-job',
    title: 'Cancel a job',
    description: 'Cancel one queued or running job from the Queue page.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['cancel-job'],
    minimumRole: 'operator',
    api: { method: 'POST', path: '/api/jobs/:id/cancel' },
    execute: ACTION_HANDLERS['cancel-job'],
  }),
  defineAction({
    name: 'add-project-member',
    title: 'Add a project member',
    description: 'Add or update one person role on a project; owners only.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['add-project-member'],
    minimumRole: 'owner',
    api: { method: 'POST', path: '/api/projects/:id/members' },
    execute: ACTION_HANDLERS['add-project-member'],
  }),
  defineAction({
    name: 'update-project',
    title: 'Update a project',
    description: 'Rename a project or change its priority; owners only.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['update-project'],
    minimumRole: 'owner',
    api: actionRoute('update-project'),
    execute: ACTION_HANDLERS['update-project'],
  }),
  defineAction({
    name: 'move-edit',
    title: 'Move an edit',
    description: 'Move an edit before another edit in its project list.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['move-edit'],
    minimumRole: 'owner',
    api: actionRoute('move-edit'),
    execute: ACTION_HANDLERS['move-edit'],
  }),
  defineAction({
    name: 'create-project',
    title: 'Create a project row',
    description: 'Create one project row with its priority; used by the new-project agent plan.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['create-project'],
    minimumRole: 'operator',
    // The frozen P9.03 projects.create route owns POST /api/projects as a
    // synchronous direct action returning the project row.
    api: { method: 'POST', path: '/api/projects' },
    execute: ACTION_HANDLERS['create-project'],
  }),
  defineAction({
    name: 'create-edit',
    title: 'Create an edit',
    description: 'Create an edit from a format in a project.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['create-edit'],
    minimumRole: 'operator',
    api: { method: 'POST', path: '/api/edits' },
    execute: ACTION_HANDLERS['create-edit'],
  }),
  defineAction({
    name: 'create-format',
    title: 'Create a format row',
    description: 'Create a format for a creator and write its first version.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['create-format'],
    minimumRole: 'owner',
    api: { method: 'POST', path: '/api/formats' },
    execute: ACTION_HANDLERS['create-format'],
  }),
  defineAction({
    name: 'save-format-version',
    title: 'Save a format version',
    description: 'Write a new preset, playbook, rubric or stations version for a format.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['save-format-version'],
    minimumRole: 'owner',
    api: { method: 'POST', path: '/api/formats/:id/versions' },
    execute: ACTION_HANDLERS['save-format-version'],
  }),
  defineAction({
    name: 'write-edit-version',
    title: 'Write an edit version',
    description: 'Write one edit version with a reason; agent plans call this step.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['write-edit-version'],
    minimumRole: 'operator',
    api: { method: 'POST', path: '/api/actions/write-edit-version' },
    execute: ACTION_HANDLERS['write-edit-version'],
  }),
  defineAction({
    name: 'undo-version',
    title: 'Undo a version',
    description: 'Undo one edit or format version and restore its parent version.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['undo-version'],
    minimumRole: 'approver',
    api: { method: 'POST', path: '/api/versions/:id/undo' },
    execute: ACTION_HANDLERS['undo-version'],
  }),
  defineAction({
    name: 'register-upload',
    title: 'Register an upload',
    description: 'Attach a finished upload to an edit and queue its intake.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['register-upload'],
    minimumRole: 'operator',
    api: { method: 'POST', path: '/api/uploads' },
    execute: ACTION_HANDLERS['register-upload'],
  }),
  defineAction({
    name: 'record-issue-event',
    title: 'Record an issue event',
    description: 'Record one issue event from the app flag button or a sync client.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['record-issue-event'],
    minimumRole: 'operator',
    api: { method: 'POST', path: '/api/issue-events' },
    execute: ACTION_HANDLERS['record-issue-event'],
  }),
  defineAction({
    name: 'issue-verdict',
    title: 'Set an issue verdict',
    description: 'Set the verdict on one issue group; owners only.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['issue-verdict'],
    minimumRole: 'owner',
    api: { method: 'POST', path: '/api/issues/:id/verdict' },
    execute: ACTION_HANDLERS['issue-verdict'],
  }),
  defineAction({
    name: 'record-feedback-event',
    title: 'Record a feedback event',
    description: 'Record one note, direct-change, redo or approve feedback event.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['record-feedback-event'],
    minimumRole: 'operator',
    api: { method: 'POST', path: '/api/feedback-events' },
    execute: ACTION_HANDLERS['record-feedback-event'],
  }),
  defineAction({
    name: 'create-proposal',
    title: 'Create a proposal',
    description: 'Create a draft proposal on a format with its evidence ids.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['create-proposal'],
    minimumRole: 'owner',
    api: { method: 'POST', path: '/api/proposals' },
    execute: ACTION_HANDLERS['create-proposal'],
  }),
  defineAction({
    name: 'decide-proposal',
    title: 'Decide a proposal',
    description: 'Approve, reject or request changes on a proposal; only the owner may decide.',
    mode: 'direct',
    schema: ACTION_INPUT_SCHEMAS['decide-proposal'],
    minimumRole: 'owner',
    agentAllowed: false,
    api: { method: 'POST', path: '/api/proposals/:id/decide' },
    execute: ACTION_HANDLERS['decide-proposal'],
  }),
  defineAction({
    name: 'new-project',
    title: 'New project',
    description: 'Start a new project: an agent plans it, shows the plan, and creates it.',
    mode: 'agent',
    schema: ACTION_INPUT_SCHEMAS['new-project'],
    minimumRole: 'owner',
    // Agent actions return an action id, so they stay on the generic
    // POST /api/actions/:name family instead of the direct create route.
    api: actionRoute('new-project'),
  }),
  defineAction({
    name: 'add-format',
    title: 'Add a format',
    description:
      'Add a format for a creator: an agent plans it, writes its first version with a reason, and makes it undoable.',
    mode: 'agent',
    schema: ACTION_INPUT_SCHEMAS['add-format'],
    minimumRole: 'owner',
    api: actionRoute('add-format'),
  }),
  defineAction({
    name: 'propose-format-change',
    title: 'Propose a format change',
    description:
      'Ask an agent to propose a change to an existing format; it plans the change, shows it, and writes a version or proposal with a reason.',
    mode: 'agent',
    schema: ACTION_INPUT_SCHEMAS['propose-format-change'],
    minimumRole: 'owner',
    api: actionRoute('propose-format-change'),
  }),
  defineAction({
    name: 'make-story-versions',
    title: 'Make story versions',
    description:
      'Draft several story versions of an edit through an agent, each with a reason and undo.',
    mode: 'agent',
    schema: ACTION_INPUT_SCHEMAS['make-story-versions'],
    minimumRole: 'operator',
    api: actionRoute('make-story-versions'),
  }),
  defineAction({
    name: 'fix-judge-problems',
    title: 'Fix judge problems',
    description:
      'Fix the judge problems named for a station through an agent and store a new version.',
    mode: 'agent',
    schema: ACTION_INPUT_SCHEMAS['fix-judge-problems'],
    minimumRole: 'approver',
    api: actionRoute('fix-judge-problems'),
  }),
  defineAction({
    name: 'import-shoots',
    title: 'Import shoots',
    description:
      'Import last week shoots through an agent that creates edits and registers uploads.',
    mode: 'agent',
    schema: ACTION_INPUT_SCHEMAS['import-shoots'],
    minimumRole: 'operator',
    api: actionRoute('import-shoots'),
  }),
];
