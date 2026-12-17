import { CutwrightError, EXTENSION_CONFIG_INVALID_CODE, finding } from '@cutwright/extension-api';
import type {
  AgentAdapter,
  AgentJob,
  AgentResult,
  CutwrightExtension,
  IssueEventInput,
} from '@cutwright/extension-api';

/**
 * Sample `agent` extension (P14.09d, fix round): a fake `AgentAdapter`
 * modelled on the built-in `fake` adapter, which replays scripted
 * edits so downstream tests stay deterministic (architecture section
 * 14). This sample replays one scripted result from its config block
 * instead of a fixture file; it never touches the job sandbox, because
 * the runner applies and checks whatever a real adapter writes there.
 * It shows the section 14 contract: availability, usage windows, and
 * a run that honours its abort signal.
 */

/**
 * The scripted result shape a host puts in the extension config as
 * `script`, mirroring one `AgentResult` minus the runner's own checks.
 */
export interface FakeAgentScript {
  /** Job outcome to replay. */
  outcome: AgentResult['outcome'];
  /** Sandbox-relative paths the fake claims to have changed. */
  changedFiles: string[];
  /** The fake's final message. */
  summary: string;
  /** Scripted input-token count, when the host wants one reported. */
  tokensIn?: number;
  /** Scripted output-token count, when the host wants one reported. */
  tokensOut?: number;
  /** Scripted `report` events, as `IssueEventInput` rows. */
  reportEvents: IssueEventInput[];
}

/**
 * Narrows one unknown config value to an {@link IssueEventInput} by
 * its two required string fields; the data the runner stores stays
 * open, exactly as the contract allows.
 *
 * @param value - The candidate report event from config.
 * @returns True when it carries string `kind` and `text` fields.
 */
function isIssueEventInput(value: unknown): value is IssueEventInput {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.kind === 'string' && typeof record.text === 'string';
}

/**
 * Parses the `script` block of the extension config, with the neutral
 * changed-edit script as the default so a bare registration still
 * answers the contract. A malformed script is a config error at load
 * time, never a silent wrong replay.
 *
 * @param config - The extension config block.
 * @returns The validated script.
 * @throws {CutwrightError} `CR-E9901` for a malformed script block.
 */
export function fakeScriptFromConfig(config: Readonly<Record<string, unknown>>): FakeAgentScript {
  const fallback: FakeAgentScript = {
    outcome: 'changed',
    changedFiles: ['edit.yaml'],
    summary: 'Fake adapter replayed its scripted edit.',
    reportEvents: [],
  };
  const raw = config.script;
  if (raw === undefined) {
    return fallback;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CutwrightError(
      finding(EXTENSION_CONFIG_INVALID_CODE, {
        message: 'The agent fake sample script must be an object.',
        hint: 'Set script: {outcome, changedFiles, summary, reportEvents} in the extension config.',
      }),
    );
  }
  const record = raw as Record<string, unknown>;
  const outcome = record.outcome;
  if (outcome !== 'changed' && outcome !== 'no-change' && outcome !== 'failed') {
    throw new CutwrightError(
      finding(EXTENSION_CONFIG_INVALID_CODE, {
        message: 'The agent fake sample script outcome must be changed, no-change or failed.',
        hint: 'Fix the script outcome in the extension config.',
      }),
    );
  }
  const changedFiles = record.changedFiles;
  if (
    !Array.isArray(changedFiles) ||
    !changedFiles.every((file): file is string => typeof file === 'string')
  ) {
    throw new CutwrightError(
      finding(EXTENSION_CONFIG_INVALID_CODE, {
        message: 'The agent fake sample script changedFiles must be a list of paths.',
        hint: 'List sandbox-relative changed paths under script.changedFiles.',
      }),
    );
  }
  const reportEvents = record.reportEvents ?? [];
  if (!Array.isArray(reportEvents) || !reportEvents.every(isIssueEventInput)) {
    throw new CutwrightError(
      finding(EXTENSION_CONFIG_INVALID_CODE, {
        message: 'The agent fake sample script reportEvents must carry kind and text.',
        hint: 'Give each report event a kind and a text under script.reportEvents.',
      }),
    );
  }
  return {
    outcome,
    changedFiles: [...changedFiles],
    summary: typeof record.summary === 'string' ? record.summary : fallback.summary,
    ...(typeof record.tokensIn === 'number' ? { tokensIn: record.tokensIn } : {}),
    ...(typeof record.tokensOut === 'number' ? { tokensOut: record.tokensOut } : {}),
    reportEvents: reportEvents.map((event) => ({ ...event })),
  };
}

/**
 * Creates the fake agent adapter replaying one script.
 *
 * @param script - The scripted result every run returns (copied per run).
 * @returns The `fake` adapter.
 */
export function createFakeAgentAdapter(script: FakeAgentScript): AgentAdapter {
  return {
    name: 'fake',
    available: () => Promise.resolve({ ok: true }),
    // The fake runs no real CLI, so no provider meters it: no windows.
    usage: () => Promise.resolve([]),
    run: (_job: AgentJob, signal: AbortSignal) => {
      if (signal.aborted) {
        return Promise.reject(
          signal.reason instanceof Error ? signal.reason : new Error('agent job aborted'),
        );
      }
      // Return a copy so a caller mutating the result cannot rewrite
      // the script the next run replays.
      return Promise.resolve({
        outcome: script.outcome,
        changedFiles: [...script.changedFiles],
        summary: script.summary,
        ...(script.tokensIn === undefined ? {} : { tokensIn: script.tokensIn }),
        ...(script.tokensOut === undefined ? {} : { tokensOut: script.tokensOut }),
        reportEvents: script.reportEvents.map((event) => ({ ...event })),
      });
    },
  };
}

/**
 * The extension module shape the loader imports.
 */
export const extension: CutwrightExtension = {
  name: '@cutwright/sample-agent-fake',
  points: ['agent'],
  register(api) {
    api.register('agent', createFakeAgentAdapter(fakeScriptFromConfig(api.context.config)));
  },
};
