import { performance } from 'node:perf_hooks';

import { CSRF_HEADER_NAME, createServerApp } from '../../packages/server/src/index.js';
import type { ServerApp } from '../../packages/server/src/index.js';
import type { ProjectPriority } from '../../packages/schema/src/index.js';

import type { SoakEditObservation, SoakOperatorAction, SoakOperatorObservation } from './types.js';

/**
 * Scripted API-client operator drill for P14.04: five operators sign in
 * through the real HTTP routes, work on three projects and twenty fixture
 * edits, and take holds, write notes, make direct changes and approve
 * with human-like delays. Every request is timed so the report carries a
 * real API p95 sample.
 */

/** Shared test-only account password; never a real credential. */
const DRILL_PASSWORD = 'soak-drill-password-only';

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

/** Starting instant for the drill's injectable clock. */
export const DRILL_START_ISO = '2026-12-17T00:00:00.000Z';

/**
 * Builds the deterministic edit id for one fixture edit.
 *
 * @param index - Zero-based edit index from 0 to 19.
 * @returns A UUID-shaped edit id.
 */
export function drillEditId(index: number): string {
  return `0193b0c4-7a2e-7c3d-8f00-${String(index + 1).padStart(12, '0')}`;
}

/** One parsed envelope response from an inject call. */
interface DrillEnvelope {
  ok: boolean;
  result?: Record<string, unknown>;
  findings?: { code: string; message: string }[];
}

/**
 * Parses an inject response body as the frozen envelope shape.
 *
 * @param body - Raw JSON text.
 * @returns The parsed envelope.
 */
function parseEnvelope(body: string): DrillEnvelope {
  return JSON.parse(body) as DrillEnvelope;
}

/**
 * Records one request latency in the drill collector.
 *
 * @param latencies - Collector array.
 * @param startedAt - `performance.now()` reading before the request.
 */
function recordLatency(latencies: number[], startedAt: number): void {
  latencies.push(performance.now() - startedAt);
}

/**
 * Signs one seeded operator in through the real login route.
 *
 * @param app - Server app carrying the account.
 * @param name - Account name.
 * @returns Session cookie and CSRF token.
 */
async function loginOperator(
  app: ServerApp,
  name: string,
): Promise<{ cookie: string; csrfToken: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { name, password: DRILL_PASSWORD },
  });
  if (response.statusCode !== 200) {
    throw new Error(`operator login failed for ${name}: ${response.body}`);
  }
  const body = parseEnvelope(response.body);
  const setCookie = response.headers['set-cookie'];
  const cookieLine = String(Array.isArray(setCookie) ? setCookie[0] : setCookie);
  const csrfToken = body.result?.csrfToken;
  if (typeof csrfToken !== 'string') {
    throw new Error(`operator login for ${name} returned no CSRF token`);
  }
  return {
    cookie: cookieLine.split(';')[0] ?? '',
    csrfToken,
  };
}

/**
 * Sends one mutating JSON request as a signed-in operator and asserts a
 * 200 envelope, recording its latency.
 *
 * @param app - Server app.
 * @param session - Operator session cookie and CSRF token.
 * @param url - Route path.
 * @param payload - JSON body.
 * @param latencies - Latency collector.
 * @returns The response envelope.
 */
async function postAsOperator(
  app: ServerApp,
  session: { cookie: string; csrfToken: string },
  url: string,
  payload: Record<string, unknown>,
  latencies: number[],
): Promise<DrillEnvelope> {
  const startedAt = performance.now();
  const response = await app.inject({
    method: 'POST',
    url,
    headers: { cookie: session.cookie, [CSRF_HEADER_NAME]: session.csrfToken },
    payload,
  });
  recordLatency(latencies, startedAt);
  if (response.statusCode !== 200) {
    throw new Error(
      `operator request ${url} failed (${String(response.statusCode)}): ${response.body}`,
    );
  }
  return parseEnvelope(response.body);
}

/**
 * Builds one minimal story spec the station line can hold, note and
 * direct-change through the real routes.
 *
 * @param title - Edit title.
 * @returns The fixture spec.
 */
function storySpec(title: string): Record<string, unknown> {
  return {
    version: 1,
    kind: 'story',
    preset: 'demo-en/story',
    title,
    sources: [{ id: 'A', path: 'footage/host.mp4' }],
    script: 'script.yaml',
    segments: [
      { id: 'L01', source: 'A', in: 0, out: 2.6 },
      { id: 'L02', source: 'A', in: 3, out: 5.6 },
    ],
    cues: [{ block: 'card-intro', at: { seconds: 0 }, layer: 'front' }],
  };
}

/** Result of the scripted operator drill. */
export interface OperatorDrillResult {
  operators: SoakOperatorObservation[];
  apiLatenciesMs: number[];
  projects: { id: string; name: string; priority: ProjectPriority; edits: number }[];
  edits: SoakEditObservation[];
}

/**
 * Runs the scripted five-operator API drill against a real in-process
 * server app: accounts, projects, twenty edits with station lines, and
 * holds, notes, direct changes and approvals through the HTTP routes.
 *
 * @param startIso - Fixed start instant for clocked records.
 * @returns Operator actions, latency samples, projects and edits.
 */
export async function runOperatorDrill(startIso: string): Promise<OperatorDrillResult> {
  const startMs = Date.parse(startIso);
  const app = createServerApp({ now: (): Date => new Date(startMs), pollIntervalMs: 0 });
  try {
    const operators: SoakOperatorObservation[] = [];
    const sessions = new Map<string, { cookie: string; csrfToken: string }>();
    for (let index = 0; index < 5; index += 1) {
      const name = `operator-${String(index + 1)}`;
      const user = await app.serverService.createUser({
        name,
        displayName: `Operator ${String(index + 1)}`,
        password: DRILL_PASSWORD,
        role: 'approver',
        isAdmin: false,
      });
      operators.push({
        id: user.id,
        name,
        role: 'approver',
        actions: [],
      });
      sessions.set(user.id, await loginOperator(app, name));
    }
    const owner = operators[0];
    if (owner === undefined) {
      throw new Error('operator drill created no accounts');
    }

    const projects: OperatorDrillResult['projects'] = [];
    const edits: SoakEditObservation[] = [];
    const apiLatenciesMs: number[] = [];
    let editIndex = 0;

    for (let projectIndex = 0; projectIndex < DRILL_PROJECT_IDS.length; projectIndex += 1) {
      const projectId = DRILL_PROJECT_IDS[projectIndex] ?? '';
      const projectName = DRILL_PROJECT_NAMES[projectIndex] ?? `Project ${String(projectIndex)}`;
      const editCount = DRILL_PROJECT_EDIT_COUNTS[projectIndex] ?? 0;
      await app.projectService.createProject({
        id: projectId,
        name: projectName,
        priority: 'normal',
        createdBy: owner.id,
      });
      for (const operator of operators.slice(1)) {
        await app.projectService.addMember(projectId, owner.id, false, operator.id, 'approver');
      }
      projects.push({ id: projectId, name: projectName, priority: 'normal', edits: editCount });

      for (let localIndex = 0; localIndex < editCount; localIndex += 1) {
        const editId = drillEditId(editIndex);
        const title = `Fixture edit ${String(editIndex + 1)}`;
        editIndex += 1;
        await app.projectService.createEdit({
          id: editId,
          projectId,
          title,
          createdBy: owner.id,
        });
        const stations = await app.stationService.createEditStations({
          editId,
          projectId,
          title,
          kind: 'story',
          spec: storySpec(title),
          authorId: owner.id,
        });
        const script = stations[0];
        if (script === undefined) {
          throw new Error(`edit ${editId} has no script station`);
        }
        await app.stationService.runManualDraft(script.id);
        const operator = operators[(edits.length + projectIndex) % operators.length];
        if (operator === undefined) {
          throw new Error('operator drill has no operator');
        }
        const session = sessions.get(operator.id);
        if (session === undefined) {
          throw new Error(`operator ${operator.id} has no session`);
        }
        // Human-like delays spread actions across the logical day; they
        // are recorded on the action, not slept through in real time.
        const baseHour = Number(
          (0.1 + ((edits.length * 0.97 + projectIndex * 0.41) % 22) * 1).toFixed(3),
        );
        const actions: SoakOperatorAction[] = [
          { kind: 'hold', atHour: baseHour },
          { kind: 'note', atHour: Number((baseHour + 0.12).toFixed(3)) },
          { kind: 'direct-change', atHour: Number((baseHour + 0.24).toFixed(3)) },
          { kind: 'approve', atHour: Number((baseHour + 0.36).toFixed(3)) },
        ];
        operator.actions.push(...actions);

        await postAsOperator(app, session, `/api/stations/${script.id}/hold`, {}, apiLatenciesMs);
        await postAsOperator(
          app,
          session,
          `/api/stations/${script.id}/notes`,
          {
            scope: 'range',
            startFrame: 0,
            endFrame: 30,
            topic: 'cut',
            text: 'Tighten the opening slightly.',
          },
          apiLatenciesMs,
        );
        await postAsOperator(
          app,
          session,
          `/api/stations/${script.id}/direct-change`,
          { change: { kind: 'cue-toggle', cue: 'card-intro', enabled: false } },
          apiLatenciesMs,
        );
        await postAsOperator(
          app,
          session,
          `/api/stations/${script.id}/release`,
          {},
          apiLatenciesMs,
        );
        await postAsOperator(
          app,
          session,
          `/api/stations/${script.id}/approve`,
          { reason: 'Looks good after the trim.' },
          apiLatenciesMs,
        );
        edits.push({
          id: editId,
          projectId,
          title,
          stagesQueued: stations.length,
        });
      }
    }

    return { operators, apiLatenciesMs, projects, edits };
  } finally {
    await app.close();
  }
}
