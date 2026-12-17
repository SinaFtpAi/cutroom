import { mkdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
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
 * bug and throws a typed {@link CutwrightError} instead of a result.
 */

/**
 * Resolves where the adapter reads its scenario: the explicit path, else
 * `<fixturesDir>/<scenario>.yaml`, else the committed fixtures folder
 * beside the repository root.
 *
 * @param options - Adapter options as given by the caller.
 * @returns The scenario file path to load.
 * @throws {CutwrightError} `CR-E1103` when neither source is named.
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
 * Reads the `code` property of a Node filesystem error, when present.
 *
 * @param error - Value caught from a filesystem call.
 * @returns The error code such as `ENOENT`, or undefined.
 */
function filesystemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Names one caught filesystem error in one sentence fragment.
 *
 * @param error - Value caught from a filesystem call.
 * @returns The error message, or a generic reason when there is none.
 */
function filesystemErrorReason(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown filesystem error';
}

/**
 * Preflights one change destination against the sandbox and the overlay
 * planned so far: the destination must not be an existing directory, and
 * every existing parent segment must be a directory (a missing segment
 * is creatable). A destination or parent already planned as a file also
 * blocks the change. Catching these here keeps a later apply step from
 * failing partway through after earlier files were already written.
 *
 * @param sandboxDir - Job sandbox folder.
 * @param path - Sandbox-relative change path to preflight.
 * @param planned - Overlay planned so far, in scenario order.
 * @returns A one-sentence problem naming the path, or undefined when the
 *   destination can be written.
 */
async function destinationProblem(
  sandboxDir: string,
  path: string,
  planned: ReadonlyMap<string, string | null>,
): Promise<string | undefined> {
  const segments = path.split('/');
  for (let index = 1; index < segments.length; index += 1) {
    const parentPath = segments.slice(0, index).join('/');
    const plannedParent = planned.get(parentPath);
    if (plannedParent !== undefined) {
      // A parent planned as a file can never hold this change; a parent
      // planned for deletion is removed before this change applies.
      if (plannedParent !== null) {
        return `Scenario change to '${path}' cannot apply: parent '${parentPath}' is a file, not a folder.`;
      }
      continue;
    }
    try {
      const parentStat = await stat(join(sandboxDir, ...parentPath.split('/')));
      if (!parentStat.isDirectory()) {
        return `Scenario change to '${path}' cannot apply: parent '${parentPath}' is not a directory.`;
      }
    } catch (error) {
      const code = filesystemErrorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return `Scenario change to '${path}' cannot apply: ${filesystemErrorReason(error)}.`;
      }
    }
  }
  if (planned.has(path)) {
    return undefined;
  }
  try {
    const destinationStat = await stat(join(sandboxDir, ...segments));
    if (destinationStat.isDirectory()) {
      return `Scenario change to '${path}' cannot apply: '${path}' is a directory in the sandbox.`;
    }
  } catch (error) {
    const code = filesystemErrorCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return `Scenario change to '${path}' cannot apply: ${filesystemErrorReason(error)}.`;
    }
  }
  return undefined;
}

/**
 * Plans one scenario against the sandbox without writing: every change
 * is folded into an overlay seeded from the sandbox files it touches, so
 * a later change sees earlier scripted content. The first change that
 * cannot apply (escaping path, directory destination, uncreatable
 * parent, missing file, missing find text) stops the plan and names the
 * problem; nothing reaches disk.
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
  const readCurrent = async (
    path: string,
  ): Promise<{ text: string | null } | { problem: string }> => {
    const alreadyPlanned = planned.get(path);
    if (alreadyPlanned !== undefined) {
      return { text: alreadyPlanned };
    }
    try {
      const text = await readFile(join(sandboxDir, ...path.split('/')), 'utf8');
      planned.set(path, text);
      return { text };
    } catch (error) {
      // Only a missing file is a plain absence; a directory or any other
      // read failure must not be misread as missing content to append to.
      const code = filesystemErrorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { text: null };
      }
      return {
        problem: `Scenario change to '${path}' cannot apply: ${filesystemErrorReason(error)}.`,
      };
    }
  };
  for (const change of changes) {
    const pathProblem = sandboxPathProblem(change.path);
    if (pathProblem !== undefined) {
      return { problem: `Scenario change to '${change.path}' cannot apply: ${pathProblem}.` };
    }
    const blockedProblem = await destinationProblem(sandboxDir, change.path, planned);
    if (blockedProblem !== undefined) {
      return { problem: blockedProblem };
    }
    if ('write' in change) {
      planned.set(change.path, change.write);
    } else if ('append' in change) {
      const currentRead = await readCurrent(change.path);
      if ('problem' in currentRead) {
        return { problem: currentRead.problem };
      }
      planned.set(change.path, (currentRead.text ?? '') + change.append);
    } else if ('delete' in change) {
      const currentRead = await readCurrent(change.path);
      if ('problem' in currentRead) {
        return { problem: currentRead.problem };
      }
      if (currentRead.text === null) {
        return { problem: `Scenario change cannot delete missing file '${change.path}'.` };
      }
      planned.set(change.path, null);
    } else {
      const currentRead = await readCurrent(change.path);
      if ('problem' in currentRead) {
        return { problem: currentRead.problem };
      }
      const current = currentRead.text;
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
 * Applies a planned scenario, or undoes every file it already touched
 * when a write fails partway through. Original contents are snapshotted
 * as bytes before the first write, and folders the apply created are
 * removed again on rollback, so a failed apply leaves the sandbox
 * byte-identical instead of half-written.
 *
 * @param sandboxDir - Job sandbox folder.
 * @param planned - Planned final contents per path (`null` means delete).
 * @returns A one-sentence problem naming the path that failed, or
 *   undefined when every planned change applied.
 */
async function applyPlannedChanges(
  sandboxDir: string,
  planned: ReadonlyMap<string, string | null>,
): Promise<string | undefined> {
  const originals = new Map<string, Buffer | null>();
  const createdParents: string[] = [];
  for (const path of planned.keys()) {
    const destination = join(sandboxDir, ...path.split('/'));
    try {
      originals.set(path, await readFile(destination));
    } catch (error) {
      const code = filesystemErrorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        originals.set(path, null);
      } else {
        return `Scenario change to '${path}' cannot apply: ${filesystemErrorReason(error)}.`;
      }
    }
    const segments = path.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      const parentPath = segments.slice(0, index).join('/');
      const parentAbsolute = join(sandboxDir, ...parentPath.split('/'));
      try {
        await stat(parentAbsolute);
      } catch (error) {
        const code = filesystemErrorCode(error);
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          if (!createdParents.includes(parentPath)) {
            createdParents.push(parentPath);
          }
        } else {
          return `Scenario change to '${path}' cannot apply: ${filesystemErrorReason(error)}.`;
        }
      }
    }
  }
  const appliedPaths: string[] = [];
  for (const [path, content] of planned) {
    const destination = join(sandboxDir, ...path.split('/'));
    try {
      if (content === null) {
        await rm(destination, { force: true });
      } else {
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, content, 'utf8');
      }
      appliedPaths.push(path);
    } catch (error) {
      // Restore earlier files from the byte snapshot, deepest change
      // last applied first, then drop folders this apply created.
      for (const appliedPath of [...appliedPaths].reverse()) {
        const appliedDestination = join(sandboxDir, ...appliedPath.split('/'));
        const original = originals.get(appliedPath) ?? null;
        try {
          if (original === null) {
            await rm(appliedDestination, { force: true });
          } else {
            await mkdir(dirname(appliedDestination), { recursive: true });
            await writeFile(appliedDestination, original);
          }
        } catch {
          // Rollback is best effort: the failed result below still names
          // the path that stopped the apply.
        }
      }
      for (const parentPath of [...createdParents].reverse()) {
        try {
          await rmdir(join(sandboxDir, ...parentPath.split('/')));
        } catch {
          // A folder that still holds a restored file stays in place.
        }
      }
      return `Scenario change to '${path}' cannot apply: ${filesystemErrorReason(error)}.`;
    }
  }
  return undefined;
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
      // Apply only after every change planned cleanly, and roll back if
      // an apply step still fails (atomic scenario).
      const applyProblem = await applyPlannedChanges(job.sandboxDir, plan.planned);
      if (applyProblem !== undefined) {
        return { ...baseResult, outcome: 'failed', changedFiles: [], summary: applyProblem };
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
