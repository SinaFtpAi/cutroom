import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { AgentAdapter, AgentJob, AgentResult } from '../adapter.js';
import { sandboxPathProblem } from '../result.js';
import { loadFakeScenario, scenarioError } from './fake-scenario.js';
import type { FakeAdapterOptions, FakeScenarioChange } from './fake-scenario.js';

export { loadFakeScenario, parseFakeScenario } from './fake-scenario.js';
export type { FakeAdapterOptions, FakeScenario, FakeScenarioChange } from './fake-scenario.js';

/**
 * The deterministic fake adapter (P12.01): it replays a scripted scenario
 * from `tests/fixtures/agents/<scenario>.yaml` into the job's sandbox, so
 * every downstream agent test (P12.03 sandbox, P12.05 station loop) runs
 * the same edits on every machine. A scenario names the files to change
 * and how:
 *
 * ```yaml
 * scenario: fix-caption
 * summary: "Fixed the caption wording for segment L01."
 * tokensIn: 120
 * tokensOut: 40
 * changes:
 *   - path: edit.yaml
 *     replace: {find: "old wording", with: "new wording"}
 * ```
 *
 * One operation per change: `write` (full new content), `replace` (first
 * occurrence of `find` becomes `with`), `append` (text added at the end,
 * creating the file when missing), or `delete: true`. Changes apply in
 * order through an in-memory overlay and reach the sandbox only when
 * every change validates, so a scenario that cannot apply leaves the
 * sandbox byte-identical and reports `failed`. A malformed fixture (bad
 * YAML, unknown key, two operations on one change) is a fixture-author
 * bug and throws a typed {@link CutroomError} instead of a result.
 */

/**
 * Resolves where the adapter reads its scenario: the explicit path, else
 * `<fixturesDir>/<scenario>.yaml`, else the committed fixtures folder
 * beside the repository root.
 *
 * @param options - Adapter options as given by the caller.
 * @returns The scenario file path to load.
 * @throws {CutroomError} `CR-E1103` when neither source is named.
 */
function resolveScenarioPath(options: FakeAdapterOptions): string {
  if (options.scenarioPath !== undefined) {
    return options.scenarioPath;
  }
  if (options.scenario === undefined) {
    throw scenarioError(
      'CR-E1103',
      'The fake adapter has no scenario to replay.',
      'Pass a scenario name or a scenarioPath when creating the fake adapter.',
      'fake adapter',
    );
  }
  const fixturesDir =
    options.fixturesDir ??
    join(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      '..',
      '..',
      'tests',
      'fixtures',
      'agents',
    );
  return join(fixturesDir, `${options.scenario}.yaml`);
}

/**
 * Plans one scenario against the sandbox without writing: every change
 * is folded into an overlay seeded from the sandbox files it touches, so
 * a later change sees earlier scripted content. The first change that
 * cannot apply (escaping path, missing file, missing find text) stops
 * the plan and names the problem; nothing reaches disk.
 *
 * @param sandboxDir - Job sandbox folder.
 * @param changes - Scripted changes in scenario order.
 * @returns Either the planned final contents per path (`null` means
 *   delete) or the one-sentence problem that stopped the plan.
 */
async function planScenarioChanges(
  sandboxDir: string,
  changes: readonly FakeScenarioChange[],
): Promise<{ planned: Map<string, string | null> } | { problem: string }> {
  const planned = new Map<string, string | null>();
  const readCurrent = async (path: string): Promise<string | null> => {
    const alreadyPlanned = planned.get(path);
    if (alreadyPlanned !== undefined) {
      return alreadyPlanned;
    }
    try {
      const text = await readFile(join(sandboxDir, ...path.split('/')), 'utf8');
      planned.set(path, text);
      return text;
    } catch {
      return null;
    }
  };
  for (const change of changes) {
    const pathProblem = sandboxPathProblem(change.path);
    if (pathProblem !== undefined) {
      return { problem: `Scenario change to '${change.path}' cannot apply: ${pathProblem}.` };
    }
    if ('write' in change) {
      planned.set(change.path, change.write);
    } else if ('append' in change) {
      const current = (await readCurrent(change.path)) ?? '';
      planned.set(change.path, current + change.append);
    } else if ('delete' in change) {
      if ((await readCurrent(change.path)) === null) {
        return { problem: `Scenario change cannot delete missing file '${change.path}'.` };
      }
      planned.set(change.path, null);
    } else {
      const current = await readCurrent(change.path);
      if (current === null) {
        return { problem: `Scenario change cannot replace in missing file '${change.path}'.` };
      }
      const findIndex = current.indexOf(change.replace.find);
      if (findIndex < 0) {
        return {
          problem: `Scenario change cannot find '${change.replace.find}' in '${change.path}'.`,
        };
      }
      planned.set(
        change.path,
        current.slice(0, findIndex) +
          change.replace.with +
          current.slice(findIndex + change.replace.find.length),
      );
    }
  }
  return { planned };
}

/**
 * Whether a signal has aborted by now. Read through a helper because a
 * run reads the signal, awaits file work, then reads it again: the
 * second read must see a late abort, which a direct property read
 * narrowed by the first read cannot express for the type checker.
 *
 * @param signal - Signal to read.
 * @returns Whether the signal has aborted.
 */
function signalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/**
 * Creates the fake adapter replaying one scripted scenario (see the
 * module comment for the fixture format). Each `run` reloads the
 * fixture, so a test may rewrite its scenario file between jobs.
 *
 * @param options - Scenario source; see {@link FakeAdapterOptions}.
 * @returns The fake adapter, ready for the agent runner.
 */
export function createFakeAdapter(options: FakeAdapterOptions): AgentAdapter {
  const scenarioPath = resolveScenarioPath(options);
  const scenarioLabel = basename(scenarioPath, '.yaml');
  return {
    name: 'fake',
    available: () => Promise.resolve({ ok: true }),
    usage: () => Promise.resolve([]),
    run: async (job: AgentJob, signal: AbortSignal): Promise<AgentResult> => {
      if (signalAborted(signal)) {
        return {
          outcome: 'failed',
          changedFiles: [],
          summary: 'Aborted before the scripted scenario ran.',
          reportEvents: [],
        };
      }
      const scenario = await loadFakeScenario(scenarioPath);
      const baseResult = {
        summary: scenario.summary ?? '',
        reportEvents: scenario.reportEvents ?? [],
        ...(scenario.tokensIn === undefined ? {} : { tokensIn: scenario.tokensIn }),
        ...(scenario.tokensOut === undefined ? {} : { tokensOut: scenario.tokensOut }),
      };
      if (scenario.outcome === 'failed') {
        return {
          ...baseResult,
          outcome: 'failed',
          changedFiles: [],
          summary: scenario.summary ?? `Scripted scenario '${scenarioLabel}' reported failure.`,
        };
      }
      const plan = await planScenarioChanges(job.sandboxDir, scenario.changes);
      if ('problem' in plan) {
        return { ...baseResult, outcome: 'failed', changedFiles: [], summary: plan.problem };
      }
      if (signalAborted(signal)) {
        return {
          ...baseResult,
          outcome: 'failed',
          changedFiles: [],
          summary: 'Aborted before the scripted scenario was applied.',
        };
      }
      // Apply only after every change planned cleanly (atomic scenario).
      for (const [path, content] of plan.planned) {
        const destination = join(job.sandboxDir, ...path.split('/'));
        if (content === null) {
          await rm(destination, { force: true });
        } else {
          await mkdir(dirname(destination), { recursive: true });
          await writeFile(destination, content, 'utf8');
        }
      }
      const changedFiles = [...new Set(scenario.changes.map((change) => change.path))];
      const outcome: AgentResult['outcome'] =
        scenario.outcome ?? (changedFiles.length > 0 ? 'changed' : 'no-change');
      return {
        ...baseResult,
        outcome,
        changedFiles,
        summary:
          scenario.summary ??
          (outcome === 'changed'
            ? `Applied scripted scenario '${scenarioLabel}'.`
            : `Scripted scenario '${scenarioLabel}' changed nothing.`),
      };
    },
  };
}
