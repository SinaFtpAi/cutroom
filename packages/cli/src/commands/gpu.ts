import { mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { CutroomError } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { drainGpuQueue, gpuQueuePath, readGpuQueue, submitGpuJob } from '@cutroom/media';
import type { GpuJobExecution, GpuJobExecutionRequest, GpuJobKind } from '@cutroom/media';
import { runToolBridge } from '@cutroom/nodes';

import type {
  CommandContext,
  CommandOutcome,
  ToolBridgeOptions,
  ToolBridgeRunner,
} from '../render.js';
import { parseNumberFlag, resolveWorkspaceDir, usageFinding } from '../render.js';

/**
 * `cutroom gpu submit|status|drain` (task P8.14, features F-12/F-13): the
 * host side of the workspace GPU queue. A sandboxed worker runs `submit`
 * with a typed, allowlisted job kind and named inputs; the request lands
 * in the one workspace queue file after validation in `@cutroom/media`.
 * The host runs `drain`, which executes each pending job under the GPU
 * lock through the bridge tool the kind names, and records the result
 * back in the same file `status` reads. No path here accepts a shell
 * command: kinds, tools, operations and params are fixed tables and the
 * queue validation refuses anything shell-shaped before it is stored.
 */

/** Bridge tool and operation each allowlisted GPU kind runs on the host. */
const GPU_TOOL_BY_KIND: Record<GpuJobKind, { tool: string; operation: string }> = {
  matte: { tool: 'mattehq', operation: 'matte' },
  transcribe: { tool: 'transcribe', operation: 'transcribe' },
  depth: { tool: 'depth', operation: 'depth' },
  segment: { tool: 'segment', operation: 'track' },
};

/** Folder under the workspace `.cutroom/` holding per-job bridge scratch. */
const GPU_WORK_RELATIVE_DIR = join('.cutroom', 'gpu-work');

/**
 * The real bridge runner, seen through the CLI's minimal bridge shape: the
 * nodes package owns the bridge dependency (the `reference` precedent).
 */
const defaultToolRunner: ToolBridgeRunner = (options) => runToolBridge(options);

/**
 * Arguments for `cutroom gpu submit <kind>`: the kind name as given (the
 * queue validation, not this parser, refuses a non-allowlisted kind with
 * `CR-E9230`), repeatable `--input name=path` and `--param name=value`
 * tokens, the output folder, an optional queue file override, and the
 * optional memory cap token.
 */
export interface GpuSubmitArgs {
  /** Job kind name, such as `matte`. */
  kind: string;
  /** Repeatable `--input name=path` tokens. */
  inputs?: readonly string[] | undefined;
  /** Repeatable `--param name=value` tokens; values parse as JSON scalars or JSON text when they read as such. */
  params?: readonly string[] | undefined;
  /** Output folder inside the workspace; `gpu-out/<kind>` by default. */
  outputDir?: string | undefined;
  /** Queue file override (`--queue`); the workspace default when unset. */
  queue?: string | undefined;
  /** Memory cap token (`--memory-mb`); the queue default when unset. */
  memoryMb?: string | number | undefined;
}

/** Arguments for `cutroom gpu status`: an optional queue file override. */
export interface GpuStatusArgs {
  /** Queue file override (`--queue`); the workspace default when unset. */
  queue?: string | undefined;
}

/** Arguments for `cutroom gpu drain`: an optional queue file override. */
export interface GpuDrainArgs {
  /** Queue file override (`--queue`); the workspace default when unset. */
  queue?: string | undefined;
}

/**
 * Resolves the queue file a gpu command works on: the `--queue` value
 * resolved against the workspace when given, else the workspace default
 * `.cutroom/gpu-queue.jsonl` from `@cutroom/media`.
 *
 * @param workspaceDir - Workspace folder the command resolved.
 * @param queueArg - The `--queue` value, when given.
 * @returns The absolute queue file path.
 */
function queuePathFor(workspaceDir: string, queueArg: string | undefined): string {
  return queueArg === undefined ? gpuQueuePath(workspaceDir) : resolve(workspaceDir, queueArg);
}

/**
 * Parses one `--param` value as typed data: `true`/`false`/`null`, numbers,
 * and JSON arrays or objects become those values (so `--param maxFrames=120`
 * and `--param cueRanges=[{...}]` reach the tool typed), anything else stays
 * the given string. A value that only looks like JSON keeps its string form
 * and lets the tool's own model refuse it.
 *
 * @param raw - The value text after `name=`.
 * @returns The typed param value.
 */
function parseParamValue(raw: string): unknown {
  if (raw === 'true') {
    return true;
  }
  if (raw === 'false') {
    return false;
  }
  if (raw === 'null') {
    return null;
  }
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) {
    return Number(raw);
  }
  if (raw.startsWith('[') || raw.startsWith('{')) {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
}

/**
 * Parses repeatable `name=value` flag tokens (`--input`, `--param`) into a
 * record. A token without an empty-name `=` split is a usage error; the
 * values themselves are validated by the queue (paths, unsafe keys) or the
 * tool (its own param model), not here.
 *
 * @param tokens - The flag tokens as given.
 * @param flagName - Flag spelling for messages, such as `--input`.
 * @param command - Command name for the envelope.
 * @param valueHint - Example token shown in the hint, such as `video=footage/reel.mp4`.
 * @param parseValue - Turns the text after `=` into the stored value.
 * @returns The named values, or the usage findings that refuse the tokens.
 */
function parseNamedTokens(
  tokens: readonly string[] | undefined,
  flagName: string,
  command: string,
  valueHint: string,
  parseValue: (raw: string) => unknown,
): { values: Record<string, unknown> } | { findings: Finding[] } {
  const values: Record<string, unknown> = {};
  for (const token of tokens ?? []) {
    const separatorIndex = token.indexOf('=');
    const name = separatorIndex < 0 ? '' : token.slice(0, separatorIndex).trim();
    if (separatorIndex < 0 || name === '') {
      return {
        findings: [
          usageFinding(
            command,
            `Flag ${flagName} needs a name=value token; got '${token}'.`,
            `Pass ${flagName} as name=value, such as ${flagName} ${valueHint}.`,
            { flag: flagName, value: token },
          ),
        ],
      };
    }
    values[name] = parseValue(token.slice(separatorIndex + 1));
  }
  return { values };
}

/**
 * Runs `cutroom gpu submit <kind> [--input name=path ...] [--param
 * name=value ...] [--output-dir <dir>] [--queue <file>] [--memory-mb <n>]`: validates the typed
 * job through the media queue and appends it, so a valid job is readable
 * by `cutroom gpu status` and a refused job (non-allowlisted kind, unsafe
 * params, escaping path) leaves no queue file behind.
 *
 * @param args - Kind, named tokens, output folder, queue and memory cap.
 * @param context - Run context (cwd, workspace, environment).
 * @returns The outcome: the stored job, or the refusal findings.
 */
export async function gpuSubmitCommand(
  args: GpuSubmitArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'gpu submit';
  const workspaceLoad = resolveWorkspaceDir(context);
  if ('findings' in workspaceLoad) {
    return { command, findings: workspaceLoad.findings };
  }
  const { workspaceDir } = workspaceLoad;
  const parsedInputs = parseNamedTokens(
    args.inputs,
    '--input',
    command,
    'video=footage/reel.mp4',
    (raw) => raw,
  );
  if ('findings' in parsedInputs) {
    return { command, findings: parsedInputs.findings };
  }
  const parsedParams = parseNamedTokens(
    args.params,
    '--param',
    command,
    'device=auto',
    parseParamValue,
  );
  if ('findings' in parsedParams) {
    return { command, findings: parsedParams.findings };
  }
  let memoryMb: number | undefined;
  if (args.memoryMb !== undefined) {
    const memoryToken = typeof args.memoryMb === 'number' ? String(args.memoryMb) : args.memoryMb;
    const parsedMemory = parseNumberFlag(memoryToken, '--memory-mb', command, '4096');
    if ('findings' in parsedMemory) {
      return { command, findings: parsedMemory.findings };
    }
    if (!Number.isInteger(parsedMemory.value) || parsedMemory.value < 1) {
      return {
        command,
        findings: [
          usageFinding(
            command,
            `Flag --memory-mb needs a positive whole number; got '${memoryToken}'.`,
            'Pass --memory-mb with a whole number such as 4096.',
            { memoryMb: memoryToken },
          ),
        ],
      };
    }
    memoryMb = parsedMemory.value;
  }
  const inputs: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsedInputs.values)) {
    inputs[name] = value as string;
  }
  const queuePath = queuePathFor(workspaceDir, args.queue);
  try {
    const request = await submitGpuJob(queuePath, {
      kind: args.kind,
      inputs,
      params: parsedParams.values,
      outputDir: args.outputDir ?? `gpu-out/${args.kind}`,
      ...(memoryMb === undefined ? {} : { memoryMb }),
    });
    return {
      command,
      result: { job: request, queuePath },
      findings: [],
      humanLines: [`Queued ${request.kind} job ${request.id}`],
    };
  } catch (error) {
    if (error instanceof CutroomError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }
}

/**
 * Runs `cutroom gpu status [--queue <file>]`: reads the queue file and
 * reports every job with its status (pending, done or failed) and, once
 * drained, its stored result.
 *
 * @param args - Optional queue file override.
 * @param context - Run context (cwd, workspace, environment).
 * @returns The outcome: the job list, or the findings that stopped the read.
 */
export async function gpuStatusCommand(
  args: GpuStatusArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'gpu status';
  const workspaceLoad = resolveWorkspaceDir(context);
  if ('findings' in workspaceLoad) {
    return { command, findings: workspaceLoad.findings };
  }
  const queuePath = queuePathFor(workspaceLoad.workspaceDir, args.queue);
  try {
    const snapshot = await readGpuQueue(queuePath);
    const jobs = snapshot.entries.map((entry) => ({
      ...entry.request,
      status: entry.status,
      ...(entry.result === undefined ? {} : { result: entry.result }),
    }));
    return {
      command,
      result: { jobs, queuePath },
      findings: snapshot.findings,
      humanLines: jobs.map((job) => `${job.id} ${job.kind} ${job.status}`),
    };
  } catch (error) {
    if (error instanceof CutroomError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }
}

/**
 * Builds the host executor one drained job runs through: the bridge tool
 * the kind names, with the job's validated inputs, typed params, memory
 * cap and workspace output folder. The scratch folder lives under
 * `.cutroom/gpu-work/<jobId>/` and is removed after the call; outputs stay
 * in the job's output folder.
 *
 * @param workspaceDir - Workspace folder the job paths resolved against.
 * @param runner - Bridge runner to call (the real one by default).
 * @returns The queue executor.
 */
function createBridgeExecutor(
  workspaceDir: string,
  runner: ToolBridgeRunner,
): (execution: GpuJobExecutionRequest) => Promise<GpuJobExecution> {
  return async (execution) => {
    const mapping = GPU_TOOL_BY_KIND[execution.kind];
    const tmpDir = join(workspaceDir, GPU_WORK_RELATIVE_DIR, execution.request.id, 'tmp');
    await mkdir(execution.outputDir, { recursive: true });
    await mkdir(tmpDir, { recursive: true });
    try {
      // The bridge runner accepts a memory cap its spawn helper enforces;
      // the CLI bridge shape omits it, so the option rides a subtype.
      const bridgeOptions: ToolBridgeOptions & { memoryMb: number } = {
        tool: mapping.tool,
        operation: mapping.operation,
        params: execution.params,
        inputs: execution.inputs,
        outDir: execution.outputDir,
        tmpDir,
        memoryMb: execution.memoryMb,
        ...(execution.signal === undefined ? {} : { signal: execution.signal }),
      };
      const bridgeResult = await runner(bridgeOptions);
      return {
        ok: bridgeResult.ok,
        outputs: bridgeResult.outputs,
        findings: bridgeResult.findings,
      };
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}

/**
 * Runs `cutroom gpu drain [--queue <file>]`: executes every pending job in
 * the queue under the GPU lock through the bridge tool its kind names, and
 * writes each result back to the queue file. Invalid stored lines are
 * reported, never executed; a failed job is recorded with the tool's
 * findings and the drain continues.
 *
 * @param args - Optional queue file override.
 * @param context - Run context (cwd, workspace, runner and locks seams).
 * @returns The outcome: the drained results, and every finding seen.
 */
export async function gpuDrainCommand(
  args: GpuDrainArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'gpu drain';
  const workspaceLoad = resolveWorkspaceDir(context);
  if ('findings' in workspaceLoad) {
    return { command, findings: workspaceLoad.findings };
  }
  const { workspaceDir } = workspaceLoad;
  const queuePath = queuePathFor(workspaceDir, args.queue);
  const runner = context.toolRunner ?? defaultToolRunner;
  try {
    const drained = await drainGpuQueue(queuePath, {
      workspaceDir,
      executor: createBridgeExecutor(workspaceDir, runner),
      ...(context.locks === undefined ? {} : { locks: context.locks }),
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    });
    return {
      command,
      result: { drained: drained.results, queuePath },
      findings: drained.findings,
      humanLines: drained.results.map((result) => `${result.jobId} ${result.status}`),
    };
  } catch (error) {
    if (error instanceof CutroomError) {
      return { command, findings: [error.finding] };
    }
    throw error;
  }
}
