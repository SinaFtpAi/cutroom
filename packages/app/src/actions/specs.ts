import type { ActionMessageKey } from './messages.js';

/**
 * Agent button specs (task P12.09, factory section 4b): one declarative
 * spec per P12.08 agent action — its label, short-form fields, test id
 * and a pure input builder that validates the form before dispatch.
 * Pages place these buttons where the design spec names them; the
 * shared component renders the form and the live action card.
 */

/** Kind of one short-form field. */
export type AgentFieldKind = 'text' | 'number' | 'select';

/** One option of a select field. */
export interface AgentFieldOption {
  /** Value sent to the action. */
  value: string;
  /** Catalogue label shown to the person. */
  labelKey: ActionMessageKey;
}

/** One field of an agent button's short form. */
export interface AgentFieldSpec {
  /** Input key the field fills. */
  name: string;
  /** Catalogue label shown beside the control. */
  labelKey: ActionMessageKey;
  /** Control kind. */
  kind: AgentFieldKind;
  /** Whether the field must hold a value. */
  required?: boolean | undefined;
  /** Options of a select field. */
  options?: readonly AgentFieldOption[] | undefined;
  /** Default value shown before the person types. */
  defaultValue?: string | undefined;
}

/** Result of building one action input from a form. */
export type AgentInputResult =
  { ok: true; input: Record<string, unknown> } | { ok: false; errorKey: ActionMessageKey };

/** One agent action button and its short form. */
export interface AgentActionSpec {
  /** Registry action name dispatched through `POST /api/actions/:name`. */
  action: string;
  /** Button test id shared with the P12.08 app button map. */
  buttonTestId: string;
  /** Catalogue label of the button. */
  labelKey: ActionMessageKey;
  /** Short-form fields in display order; empty runs the action on one click. */
  fields: readonly AgentFieldSpec[];
  /**
   * Builds and validates the action input from the field values and
   * fixed ids the page supplies.
   */
  buildInput(
    values: Readonly<Record<string, string>>,
    fixedInput: Readonly<Record<string, unknown>>,
  ): AgentInputResult;
}

/** Priority choices shared by project actions. */
const PRIORITY_OPTIONS: readonly AgentFieldOption[] = [
  { value: 'urgent', labelKey: 'actions.priority.urgent' },
  { value: 'high', labelKey: 'actions.priority.high' },
  { value: 'normal', labelKey: 'actions.priority.normal' },
  { value: 'low', labelKey: 'actions.priority.low' },
];

/** Format kind choices shared by format actions. */
const FORMAT_KIND_OPTIONS: readonly AgentFieldOption[] = [
  { value: 'reel', labelKey: 'actions.kind.reel' },
  { value: 'story', labelKey: 'actions.kind.story' },
  { value: 'youtube', labelKey: 'actions.kind.youtube' },
];

/**
 * Trims one field value.
 *
 * @param values - Form values by field name.
 * @param name - Field name.
 * @returns The trimmed value, or empty string.
 */
function trimmed(values: Readonly<Record<string, string>>, name: string): string {
  return (values[name] ?? '').trim();
}

/**
 * Reads one non-empty string from the page's fixed input.
 *
 * @param fixedInput - Fixed input supplied by the page.
 * @param name - Key to read.
 * @returns The value, or undefined.
 */
function fixedString(
  fixedInput: Readonly<Record<string, unknown>>,
  name: string,
): string | undefined {
  const value = fixedInput[name];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * Whether a select value names one of its allowed options.
 *
 * @param options - Allowed options.
 * @param value - Candidate value.
 * @returns True when the value is one of the options.
 */
function isOptionValue(options: readonly AgentFieldOption[], value: string): boolean {
  return options.some((option) => option.value === value);
}

/** New project: an agent plans it, shows the plan, and creates it. */
export const NEW_PROJECT_ACTION: AgentActionSpec = {
  action: 'new-project',
  buttonTestId: 'agent-new-project',
  labelKey: 'actions.newProject.button',
  fields: [
    { name: 'name', labelKey: 'actions.field.name', kind: 'text', required: true },
    {
      name: 'priority',
      labelKey: 'actions.field.priority',
      kind: 'select',
      options: PRIORITY_OPTIONS,
      defaultValue: 'normal',
    },
  ],
  buildInput(values) {
    const name = trimmed(values, 'name');
    if (name === '') {
      return { ok: false, errorKey: 'actions.error.nameRequired' };
    }
    const priority = trimmed(values, 'priority');
    return {
      ok: true,
      input: {
        name,
        priority: isOptionValue(PRIORITY_OPTIONS, priority) ? priority : 'normal',
      },
    };
  },
};

/** Add a format: an agent creates the format and writes its first version. */
export const ADD_FORMAT_ACTION: AgentActionSpec = {
  action: 'add-format',
  buttonTestId: 'agent-add-format',
  labelKey: 'actions.addFormat.button',
  fields: [
    { name: 'creatorId', labelKey: 'actions.field.creatorId', kind: 'text', required: true },
    {
      name: 'kind',
      labelKey: 'actions.field.kind',
      kind: 'select',
      options: FORMAT_KIND_OPTIONS,
      defaultValue: 'reel',
    },
    { name: 'reason', labelKey: 'actions.field.reason', kind: 'text' },
  ],
  buildInput(values) {
    const creatorId = trimmed(values, 'creatorId');
    if (creatorId === '') {
      return { ok: false, errorKey: 'actions.error.creatorRequired' };
    }
    const kind = trimmed(values, 'kind');
    if (!isOptionValue(FORMAT_KIND_OPTIONS, kind)) {
      return { ok: false, errorKey: 'actions.error.kindRequired' };
    }
    const reason = trimmed(values, 'reason');
    return {
      ok: true,
      input: { creatorId, kind, ...(reason === '' ? {} : { reason }) },
    };
  },
};

/** Propose a change to an existing format through an agent. */
export const PROPOSE_FORMAT_CHANGE_ACTION: AgentActionSpec = {
  action: 'propose-format-change',
  buttonTestId: 'format-ask-agent',
  labelKey: 'actions.proposeFormatChange.button',
  fields: [
    { name: 'formatId', labelKey: 'actions.field.formatId', kind: 'text', required: true },
    { name: 'request', labelKey: 'actions.field.request', kind: 'text' },
  ],
  buildInput(values) {
    const formatId = trimmed(values, 'formatId');
    if (formatId === '') {
      return { ok: false, errorKey: 'actions.error.formatRequired' };
    }
    const request = trimmed(values, 'request');
    return {
      ok: true,
      input: { formatId, ...(request === '' ? {} : { request }) },
    };
  },
};

/** Make story versions of one edit through an agent. */
export const MAKE_STORY_VERSIONS_ACTION: AgentActionSpec = {
  action: 'make-story-versions',
  buttonTestId: 'agent-story-versions',
  labelKey: 'actions.storyVersions.button',
  fields: [
    {
      name: 'count',
      labelKey: 'actions.field.count',
      kind: 'number',
      required: true,
      defaultValue: '3',
    },
    { name: 'reason', labelKey: 'actions.field.reason', kind: 'text' },
  ],
  buildInput(values, fixedInput) {
    const editId = fixedString(fixedInput, 'editId');
    if (editId === undefined) {
      return { ok: false, errorKey: 'actions.error.targetRequired' };
    }
    const rawCount = trimmed(values, 'count');
    const count = Number(rawCount);
    if (!/^\d+$/u.test(rawCount) || !Number.isInteger(count) || count < 1 || count > 10) {
      return { ok: false, errorKey: 'actions.error.countInvalid' };
    }
    const reason = trimmed(values, 'reason');
    return {
      ok: true,
      input: { editId, count, ...(reason === '' ? {} : { reason }) },
    };
  },
};

/** Fix the judge problems on one station through an agent. */
export const FIX_JUDGE_PROBLEMS_ACTION: AgentActionSpec = {
  action: 'fix-judge-problems',
  buttonTestId: 'agent-fix-judge',
  labelKey: 'actions.fixJudge.button',
  fields: [],
  buildInput(_values, fixedInput) {
    const stationId = fixedString(fixedInput, 'stationId');
    if (stationId === undefined) {
      return { ok: false, errorKey: 'actions.error.targetRequired' };
    }
    const rawProblems = fixedInput.problems;
    const problems =
      Array.isArray(rawProblems) && rawProblems.every((entry) => typeof entry === 'string')
        ? rawProblems
        : undefined;
    const reason = fixedString(fixedInput, 'reason');
    return {
      ok: true,
      input: {
        stationId,
        ...(problems === undefined || problems.length === 0 ? {} : { problems }),
        ...(reason === undefined ? {} : { reason }),
      },
    };
  },
};

/** Import last week's shoots through an agent. */
export const IMPORT_SHOOTS_ACTION: AgentActionSpec = {
  action: 'import-shoots',
  buttonTestId: 'agent-import-shoots',
  labelKey: 'actions.importShoots.button',
  fields: [{ name: 'sourceDir', labelKey: 'actions.field.sourceDir', kind: 'text' }],
  buildInput(values, fixedInput) {
    const projectId = fixedString(fixedInput, 'projectId');
    const sourceDir = trimmed(values, 'sourceDir');
    return {
      ok: true,
      input: {
        ...(projectId === undefined ? {} : { projectId }),
        ...(sourceDir === '' ? {} : { sourceDir }),
      },
    };
  },
};

/**
 * Builds and validates one agent action input from its form values and
 * fixed ids. A thin named helper so tests and the component share one
 * call shape.
 *
 * @param spec - Agent action spec.
 * @param values - Form values by field name.
 * @param fixedInput - Fixed ids supplied by the page.
 * @returns The action input, or the catalogue key of the refusal.
 */
export function buildAgentActionInput(
  spec: AgentActionSpec,
  values: Readonly<Record<string, string>>,
  fixedInput: Readonly<Record<string, unknown>> = {},
): AgentInputResult {
  return spec.buildInput(values, fixedInput);
}

/**
 * The short form's initial values from each field's default.
 *
 * @param spec - Agent action spec.
 * @returns Values by field name.
 */
export function initialAgentFieldValues(spec: AgentActionSpec): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of spec.fields) {
    values[field.name] = field.defaultValue ?? '';
  }
  return values;
}
