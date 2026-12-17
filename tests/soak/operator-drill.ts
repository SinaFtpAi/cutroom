import { postAsOperator, httpRequest, loginOperator } from './http-client.js';
import type { HttpEnvelope, OperatorSession } from './http-client.js';
import type { SoakSetupPayload, SoakSetupResult } from './protocol.js';
import type {
  SoakDraftObservation,
  SoakEditObservation,
  SoakOperatorAction,
  SoakOperatorObservation,
} from './types.js';
import type { ProjectPriority } from '../../packages/schema/src/index.js';

/**
 * Scripted API-client operator drill for P14.04: five operators work on
 * three projects and twenty fixture edits over real HTTP. Setup creates
 * the edits and fake-agent drafts in the server child process; actions
 * are scheduled across the 24-hour logical window and executed at their
 * tick with a real awaited delay, interleaved with the scheduler run.
 */

/** Deterministic project ids; UUID-shaped for the frozen route schemas. */
export const DRILL_PROJECT_IDS = [
  '0193b0c4-7a2e-7c3d-8f00-0000000000a1',
  '0193b0c4-7a2e-7c3d-8f00-0000000000a2',
  '0193b0c4-7a2e-7c3d-8f00-0000000000a3',
] as const;

/** Generic project names (C17: no company, person or private path). */
export const DRILL_PROJECT_NAMES = ['Alpha reels', 'Beta stories', 'Gamma channel'] as const;

/** Fixture edits per project; totals twenty. */
export const DRILL_PROJECT_EDIT_COUNTS = [7, 7, 6] as const;

/** Starting instant for the drill's clocked records. */
export const DRILL_START_ISO = '2026-12-17T00:00:00.000Z';

/** Real awaited delay before each scripted operator action, in ms. */
export const OPERATOR_ACTION_DELAY_MS = 2;

/** One planned operator action bound to its edit and operator. */
export interface PlannedOperatorAction {
  editId: string;
  operatorId: string;
  kind: SoakOperatorAction['kind'];
  atHour: number;
}

/** Mutable setup state updated when the server child process restarts. */
export interface OperatorScenarioState {
  operators: SoakOperatorObservation[];
  projects: { id: string; name: string; priority: ProjectPriority; edits: number }[];
  edits: SoakEditObservation[];
  drafts: SoakDraftObservation[];
  sessions: Map<string, OperatorSession>;
  stationByEditId: Map<string, string>;
  actions: PlannedOperatorAction[];
}

/**
 * Builds the deterministic edit id for one fixture edit.
 *
 * @param index - Zero-based edit index from 0 to 19.
 * @returns A UUID-shaped edit id.
 */
export function drillEditId(index: number): string {
  return `0193b0c4-7a2e-7c3d-8f00-${String(index + 1).padStart(12, '0')}`;
}

/**
 * Builds the setup payload for five operators, three projects and the
 * twenty fixture edits interleaved across projects.
 *
 * @returns The child process setup payload.
 */
export function operatorSetupPayload(): SoakSetupPayload {
  const operatorNames = Array.from(
    { length: 5 },
    (_value, index) => `operator-${String(index + 1)}`,
  );
  const projects = DRILL_PROJECT_IDS.map((id, index) => ({
    id,
    name: DRILL_PROJECT_NAMES[index] ?? `Project ${String(index)}`,
    priority: 'normal' as const,
  }));
  const edits = Array.from({ length: 20 }, (_value, index) => {
    const projectIndex = index % DRILL_PROJECT_IDS.length;
    return {
      id: drillEditId(index),
      projectId: DRILL_PROJECT_IDS[projectIndex] ?? DRILL_PROJECT_IDS[0],
      title: `Fixture edit ${String(index + 1)}`,
    };
  });
  return { operatorNames, projects, edits };
}

/**
 * Computes the four action hours for one edit, keeping every action of an
 * edit on one side of the hour-12 server restart so no station state has
 * to survive the process replacement.
 *
 * @param editIndex - Zero-based edit index.
 * @returns Base hour for hold; note, direct-change and approve follow.
 */
function actionBaseHour(editIndex: number): number {
  const block = editIndex % 2;
  const slot = Math.floor(editIndex / 2);
  return Number(((block === 0 ? 0.5 : 12.5) + slot * 1.05).toFixed(3));
}

/**
 * Applies one child setup result into the mutable operator scenario state,
 * logging the five operator sessions in over real HTTP and planning the
 * actions scheduled across the logical day.
 *
 * @param state - Scenario state to populate or refresh after a restart.
 * @param baseUrl - Current child server base URL.
 * @param setup - Result from `SoakServerProcess.setup`.
 * @param password - Operator password override; local soak password when unset.
 */
export async function applyOperatorSetup(
  state: OperatorScenarioState,
  baseUrl: string,
  setup: SoakSetupResult,
  password?: string,
): Promise<void> {
  state.sessions.clear();
  for (const operator of setup.operators) {
    state.sessions.set(operator.id, await loginOperator(baseUrl, operator.name, password));
  }
  if (state.operators.length === 0) {
    const byName = new Map(setup.operators.map((operator) => [operator.name, operator]));
    for (let index = 0; index < 5; index += 1) {
      const name = `operator-${String(index + 1)}`;
      const operator = byName.get(name);
      if (operator === undefined) {
        throw new Error(`operator setup missing ${name}`);
      }
      state.operators.push({
        id: operator.id,
        name,
        role: 'approver',
        actions: [],
      });
    }
    for (let editIndex = 0; editIndex < setup.edits.length; editIndex += 1) {
      const edit = setup.edits[editIndex];
      if (edit === undefined) {
        continue;
      }
      const operator =
        state.operators[(editIndex + Math.floor(editIndex / 3)) % state.operators.length];
      if (operator === undefined) {
        throw new Error('operator setup created no operator');
      }
      const baseHour = actionBaseHour(editIndex);
      const actions: PlannedOperatorAction[] = [
        { editId: edit.id, operatorId: operator.id, kind: 'hold', atHour: baseHour },
        {
          editId: edit.id,
          operatorId: operator.id,
          kind: 'note',
          atHour: Number((baseHour + 0.12).toFixed(3)),
        },
        {
          editId: edit.id,
          operatorId: operator.id,
          kind: 'direct-change',
          atHour: Number((baseHour + 0.24).toFixed(3)),
        },
        {
          editId: edit.id,
          operatorId: operator.id,
          kind: 'approve',
          atHour: Number((baseHour + 0.36).toFixed(3)),
        },
      ];
      state.actions.push(...actions);
    }
  }
  state.projects = setup.projects;
  state.edits = setup.edits.map((edit) => ({
    id: edit.id,
    projectId: edit.projectId,
    title: edit.title,
    stagesQueued: edit.stationsQueued,
  }));
  state.drafts = setup.drafts.map((draft) => ({
    editId: draft.editId,
    station: draft.station,
    adapter: draft.adapter,
  }));
  state.stationByEditId = new Map(setup.edits.map((edit) => [edit.id, edit.stationId]));
}

/**
 * Builds an empty scenario state before the first setup call.
 *
 * @returns Empty mutable state.
 */
export function emptyOperatorScenarioState(): OperatorScenarioState {
  return {
    operators: [],
    projects: [],
    edits: [],
    drafts: [],
    sessions: new Map<string, OperatorSession>(),
    stationByEditId: new Map<string, string>(),
    actions: [],
  };
}

/**
 * Sanity-checks that an HTTP operator action returned the frozen 200
 * envelope with no findings.
 *
 * @param envelope - Parsed response envelope.
 * @param path - Route path, for error text.
 * @returns The envelope result.
 */
function requireEnvelopeResult(envelope: HttpEnvelope, path: string): Record<string, unknown> {
  if (!envelope.ok || (envelope.findings?.length ?? 0) > 0) {
    throw new Error(
      `operator request ${path} returned findings: ${JSON.stringify(envelope.findings)}`,
    );
  }
  return envelope.result ?? {};
}

/**
 * Executes one planned operator action over real HTTP during the soak,
 * awaiting a small real human-like delay first and recording the logical
 * hour and wall delay on the action.
 *
 * @param input - Child base URL, scenario state, action and current tick.
 * @returns Latency samples of every HTTP request the action sent.
 */
export async function executeOperatorAction(input: {
  baseUrl: string;
  state: OperatorScenarioState;
  action: PlannedOperatorAction;
  currentHour: number;
  latencies: number[];
}): Promise<void> {
  const { baseUrl, state, action, currentHour, latencies } = input;
  const session = state.sessions.get(action.operatorId);
  const stationId = state.stationByEditId.get(action.editId);
  if (session === undefined || stationId === undefined) {
    throw new Error(`operator action ${action.kind} has no session or station bound`);
  }
  await new Promise((resolve) => setTimeout(resolve, OPERATOR_ACTION_DELAY_MS));
  let latencyMs = 0;
  if (action.kind === 'hold') {
    const response = await postAsOperator(baseUrl, session, `/api/stations/${stationId}/hold`, {});
    requireEnvelopeResult(response.envelope, 'hold');
    latencyMs = response.latencyMs;
  } else if (action.kind === 'note') {
    const response = await postAsOperator(baseUrl, session, `/api/stations/${stationId}/notes`, {
      scope: 'range',
      startFrame: 0,
      endFrame: 30,
      topic: 'cut',
      text: 'Tighten the opening slightly.',
    });
    requireEnvelopeResult(response.envelope, 'notes');
    latencyMs = response.latencyMs;
  } else if (action.kind === 'direct-change') {
    const response = await postAsOperator(
      baseUrl,
      session,
      `/api/stations/${stationId}/direct-change`,
      { change: { kind: 'cue-toggle', cue: 'card-intro', enabled: false } },
    );
    requireEnvelopeResult(response.envelope, 'direct-change');
    latencyMs = response.latencyMs;
  } else {
    const release = await postAsOperator(
      baseUrl,
      session,
      `/api/stations/${stationId}/release`,
      {},
    );
    requireEnvelopeResult(release.envelope, 'release');
    const approve = await postAsOperator(baseUrl, session, `/api/stations/${stationId}/approve`, {
      reason: 'Looks good after the trim.',
    });
    requireEnvelopeResult(approve.envelope, 'approve');
    latencies.push(release.latencyMs);
    latencyMs = approve.latencyMs;
  }
  latencies.push(latencyMs);
  const operator = state.operators.find((candidate) => candidate.id === action.operatorId);
  if (operator !== undefined) {
    operator.actions.push({
      kind: action.kind,
      atHour: action.atHour,
      executedAtHour: currentHour,
      delayMs: OPERATOR_ACTION_DELAY_MS,
    });
  }
}

/**
 * Reads real disk free bytes through the server health route for an
 * extra during-soak API latency sample.
 *
 * @param baseUrl - Child server base URL.
 * @param session - Signed-in operator session.
 * @param latencies - Collector for measured latencies.
 */
export async function sampleHealthOverHttp(
  baseUrl: string,
  session: OperatorSession,
  latencies: number[] | null,
): Promise<void> {
  const response = await httpRequest(baseUrl, 'GET', '/api/health', { session });
  if (response.statusCode === 403 || response.statusCode >= 500) {
    throw new Error(`health request failed with ${String(response.statusCode)}`);
  }
  latencies?.push(response.latencyMs);
}

/**
 * Kept as a narrow alias for callers that imported the old drill result
 * type name; the scenario state now carries setup and execution facts.
 */
export type OperatorDrillResult = OperatorScenarioState;
