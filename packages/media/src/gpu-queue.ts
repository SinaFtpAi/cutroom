import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import {
  CutroomError,
  FileLocks,
  FindingSchema,
  finding,
  parsedFindingToFinding,
} from '@cutroom/core';
import type { Finding, Locks } from '@cutroom/core';
import { z } from 'zod';

/**
 * The host GPU queue (task P8.14, features F-12/F-13): one append-only
 * JSON-lines file in the workspace (`.cutroom/gpu-queue.jsonl`) that a
 * sandboxed worker submits typed GPU jobs to and the host drains outside
 * the sandbox. A submission is accepted only when its kind is allowlisted,
 * its inputs match the kind contract, every path stays inside the
 * workspace, and its params carry no shell-shaped keys. Anything else is
 * refused with `CR-E9230` before a byte reaches the file, so a queue line
 * can never smuggle a command onto the host. Draining re-validates every
 * stored line the same way (a hand-written rogue line is reported, never
 * executed), runs each pending job strictly under the GPU lock through the
 * caller-supplied executor, and appends the result back to the same file.
 */

/** Finding code for a GPU job request that is invalid or unsafe (CR-E9230). */
export const GPU_QUEUE_INVALID_CODE = 'CR-E9230' as const;
/** Finding code for a GPU queue file that could not be read or written (CR-E9231). */
export const GPU_QUEUE_IO_CODE = 'CR-E9231' as const;
/** Finding code for a GPU job whose executor failed to run it (CR-E9232). */
export const GPU_JOB_FAILED_CODE = 'CR-E9232' as const;

/** The GPU job kinds a sandboxed worker may submit (task P8.14 allowlist). */
export const GPU_JOB_KINDS = ['matte', 'transcribe', 'depth', 'segment'] as const;

/** One allowlisted GPU job kind. */
export type GpuJobKind = (typeof GPU_JOB_KINDS)[number];

/**
 * Default memory cap in megabytes for a queued GPU job that names none.
 * 4096 matches the media package frame-memory defaults; a job may name a
 * smaller (or larger) cap at submit time and the drain forwards it to the
 * executor, which applies it to the tool process.
 */
export const DEFAULT_GPU_JOB_MEMORY_MB = 4096;

/** The one input port each allowlisted kind takes, per its tool contract. */
const REQUIRED_INPUT_BY_KIND: Record<GpuJobKind, string> = {
  matte: 'video',
  transcribe: 'audio',
  depth: 'video',
  segment: 'video',
};

/**
 * Param keys that would turn a typed job into a command on the host. The
 * queue executes only through the typed bridge operations, so any
 * shell-shaped key, at any depth, refuses the job before it is stored.
 */
const UNSAFE_PARAM_KEYS = new Set([
  'argv',
  'cmd',
  'command',
  'commands',
  'exec',
  'executable',
  'shell',
  'spawn',
]);

/** Param keys are tool option names: a letter, then letters, digits or `_`. */
const PARAM_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;
/** Job ids are short safe stems (generated uuids included). */
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Control characters can never appear in a plain workspace path. */
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001F\u007F]/;
/** Maximum nesting scanned for unsafe param keys; deeper data is refused. */
const MAX_PARAM_DEPTH = 32;

/**
 * One validated GPU job request, exactly as stored in the `submit` line of
 * the queue file. Paths are workspace-relative; the drain resolves them to
 * absolute paths only after validation.
 */
export interface GpuJobRequest {
  /** Unique job id, generated at submit time when the submitter gave none. */
  id: string;
  /** Allowlisted job kind. */
  kind: GpuJobKind;
  /** Input port name to workspace-relative file path, per the kind contract. */
  inputs: Record<string, string>;
  /** Typed tool params (never a shell command; see the unsafe-key scan). */
  params: Record<string, unknown>;
  /** Workspace-relative folder the tool writes its outputs into. */
  outputDir: string;
  /** Memory cap in megabytes applied to the tool process at drain time. */
  memoryMb: number;
  /** ISO timestamp of the submission. */
  createdAt: string;
}

/**
 * What a submitter hands to {@link submitGpuJob} before validation: the id,
 * timestamp and memory cap are optional (generated or defaulted), every
 * other field is required. The value crosses a trust boundary (a sandboxed
 * worker writes it), so it is parsed with a strict zod schema there.
 */
export interface GpuJobSubmission {
  /** Caller-chosen job id; a uuid is generated when omitted. */
  id?: string;
  /** Job kind name; must be one of {@link GPU_JOB_KINDS}. */
  kind: string;
  /** Input port name to workspace-relative file path. */
  inputs: Record<string, string>;
  /** Typed tool params. */
  params: Record<string, unknown>;
  /** Workspace-relative output folder. */
  outputDir: string;
  /** Memory cap in megabytes; {@link DEFAULT_GPU_JOB_MEMORY_MB} when omitted. */
  memoryMb?: number;
  /** ISO submission timestamp; the current time when omitted. */
  createdAt?: string;
}

/**
 * What the drain hands one executor per pending job: the validated request
 * plus its paths already resolved against the workspace, the memory cap to
 * apply, and the abort signal, so the executor never re-derives host paths
 * from untrusted relative ones.
 */
export interface GpuJobExecutionRequest {
  /** The validated stored request. */
  request: GpuJobRequest;
  /** The request kind, repeated for executor dispatch convenience. */
  kind: GpuJobKind;
  /** Input port name to absolute file path inside the workspace. */
  inputs: Record<string, string>;
  /** Typed tool params from the request. */
  params: Record<string, unknown>;
  /** Absolute output folder inside the workspace. */
  outputDir: string;
  /** Memory cap in megabytes for the tool process. */
  memoryMb: number;
  /** Aborts the wait when the user interrupts the drain. */
  signal?: AbortSignal | undefined;
}

/** What one executor reports back: success flag, outputs by name, findings. */
export interface GpuJobExecution {
  /** True when the job ran and its outputs are ready. */
  ok: boolean;
  /** Output name to file path, for every output the tool produced. */
  outputs: Record<string, string>;
  /** Every finding the run produced, errors included. */
  findings: Finding[];
}

/**
 * Runs one validated GPU job on the host. The CLI supplies the bridge-backed
 * executor; tests supply fakes. The executor is only ever called while the
 * GPU lock is held.
 */
export type GpuJobExecutor = (execution: GpuJobExecutionRequest) => Promise<GpuJobExecution>;

/** The stored outcome of one drained job, appended as a `result` line. */
export interface GpuJobResult {
  /** Id of the job this result belongs to. */
  jobId: string;
  /** `done` when the executor reported success, otherwise `failed`. */
  status: 'done' | 'failed';
  /** Output name to file path reported by the executor. */
  outputs: Record<string, string>;
  /** Every finding the run produced (the failure findings when it failed). */
  findings: Finding[];
  /** ISO timestamp of the drain that produced this result. */
  finishedAt: string;
}

/** One job in the queue: its request, its status, and its result once drained. */
export interface GpuQueueEntry {
  /** The validated request from the `submit` line. */
  request: GpuJobRequest;
  /** `pending` until a drain appends its `done` or `failed` result. */
  status: 'pending' | 'done' | 'failed';
  /** The appended result, when the entry has been drained. */
  result?: GpuJobResult;
}

/** A read of the whole queue file: every valid entry plus per-line findings. */
export interface GpuQueueSnapshot {
  /** Valid entries in submit order. */
  entries: GpuQueueEntry[];
  /** One finding per invalid line (bad JSON, unsafe job, unknown result). */
  findings: Finding[];
}

/** Options for {@link drainGpuQueue}: workspace, executor, locks and signal. */
export interface GpuDrainOptions {
  /** Workspace folder relative paths resolve against. */
  workspaceDir: string;
  /** Runs one validated job on the host while the GPU lock is held. */
  executor: GpuJobExecutor;
  /** Machine locks guarding execution; file locks by default. */
  locks?: Locks | undefined;
  /** Aborts the drain when the user interrupts it. */
  signal?: AbortSignal | undefined;
}

/** The outcome of one drain: the results appended, and every finding seen. */
export interface GpuDrainResult {
  /** One result per job executed in this drain, in submit order. */
  results: GpuJobResult[];
  /** Queue-read findings plus every executed job's findings. */
  findings: Finding[];
}

/**
 * Returns the default queue file path for one workspace:
 * `<workspaceDir>/.cutroom/gpu-queue.jsonl`, the one file sandboxed
 * submitters and the host drain share.
 *
 * @param workspaceDir - Workspace folder holding `.cutroom/`.
 * @returns The absolute queue file path.
 */
export function gpuQueuePath(workspaceDir: string): string {
  return join(resolve(workspaceDir), '.cutroom', 'gpu-queue.jsonl');
}

/** Boundary schema for one submission before semantic checks. */
const GpuJobSubmissionSchema = z.strictObject({
  id: z.string().min(1).regex(JOB_ID_PATTERN).optional(),
  kind: z.string().min(1),
  inputs: z.record(z.string().min(1), z.string().min(1)),
  params: z.record(z.string().min(1), z.unknown()),
  outputDir: z.string().min(1),
  memoryMb: z.number().int().positive().optional(),
  createdAt: z.string().min(1).optional(),
});

/** Boundary schema for one stored GPU job result. */
const GpuJobResultSchema = z.strictObject({
  jobId: z.string().min(1),
  status: z.enum(['done', 'failed']),
  outputs: z.record(z.string(), z.string()),
  findings: z.array(FindingSchema),
  finishedAt: z.string().min(1),
});

/** Boundary schema for one stored `result` queue line. */
const GpuJobResultLineSchema = z.strictObject({
  type: z.literal('result'),
  result: GpuJobResultSchema,
});

/**
 * Builds the `CR-E9230` error refusing one invalid GPU job.
 *
 * @param message - One sentence saying what is wrong with the job.
 * @param data - Machine-readable detail for the finding.
 * @returns The error to throw.
 */
function invalidJobError(message: string, data: Record<string, unknown>): CutroomError {
  return new CutroomError(finding(GPU_QUEUE_INVALID_CODE, { message, data }));
}

/**
 * Builds the `CR-E9231` error for one queue file operation failure.
 *
 * @param message - One sentence saying which operation failed.
 * @param queuePath - Queue file the operation touched.
 * @param cause - Underlying failure, kept for `--debug`.
 * @returns The error to throw.
 */
function queueIoError(message: string, queuePath: string, cause: unknown): CutroomError {
  if (cause instanceof CutroomError && cause.finding.code === GPU_QUEUE_IO_CODE) {
    return cause;
  }
  return new CutroomError(
    finding(GPU_QUEUE_IO_CODE, {
      message,
      location: { file: queuePath },
      data: { queuePath },
    }),
    { cause },
  );
}

/**
 * Reads a Node filesystem error code, when present.
 *
 * @param error - The caught error.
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
 * Names why one value is not a plain workspace-relative path, or undefined
 * when it is one. Absolute paths, parent traversal and control characters
 * would let a sandboxed job read or write outside the workspace, so the
 * queue refuses them outright instead of resolving-and-hoping.
 *
 * @param pathValue - The candidate relative path.
 * @returns A short reason, or undefined when the path is safe.
 */
function workspacePathProblem(pathValue: string): string | undefined {
  if (pathValue.trim() !== pathValue || pathValue === '') {
    return 'the path is empty or padded with spaces';
  }
  if (CONTROL_CHARACTER_PATTERN.test(pathValue)) {
    return 'the path holds control characters';
  }
  if (pathValue.startsWith('/') || pathValue.startsWith('\\') || /^[A-Za-z]:/.test(pathValue)) {
    return 'the path is absolute';
  }
  if (pathValue.split(/[/\\]/).some((segment) => segment === '..')) {
    return 'the path escapes the workspace with ..';
  }
  return undefined;
}

/**
 * Finds the first unsafe part of one params value, or undefined when the
 * value is clean typed data: a shell-shaped key at any depth, a key that is
 * not a plain tool option name, or nesting past the scan depth.
 *
 * @param value - The params value to scan.
 * @param keyPath - Dotted key path of the value, for the message.
 * @param depth - Current nesting depth.
 * @param ancestors - Objects on the current walk path, so a cycle refuses.
 * @returns A short problem description, or undefined when clean.
 */
function unsafeParamProblem(
  value: unknown,
  keyPath: string,
  depth: number,
  ancestors: Set<object>,
): string | undefined {
  if (depth > MAX_PARAM_DEPTH) {
    return `params.${keyPath} is nested too deeply`;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      return `params.${keyPath} holds a cycle`;
    }
    ancestors.add(value);
    try {
      for (const [index, item] of value.entries()) {
        const problem = unsafeParamProblem(
          item,
          `${keyPath}[${String(index)}]`,
          depth + 1,
          ancestors,
        );
        if (problem !== undefined) {
          return problem;
        }
      }
    } finally {
      ancestors.delete(value);
    }
    return undefined;
  }
  if (typeof value === 'object' && value !== null) {
    if (ancestors.has(value)) {
      return `params.${keyPath} holds a cycle`;
    }
    ancestors.add(value);
    try {
      for (const [key, entryValue] of Object.entries(value)) {
        const entryPath = keyPath === '' ? key : `${keyPath}.${key}`;
        if (!PARAM_KEY_PATTERN.test(key)) {
          return `params.${entryPath} is not a plain tool option name`;
        }
        if (UNSAFE_PARAM_KEYS.has(key.toLowerCase())) {
          return `params.${entryPath} is a shell-style key; GPU jobs take typed params, never commands`;
        }
        const problem = unsafeParamProblem(entryValue, entryPath, depth + 1, ancestors);
        if (problem !== undefined) {
          return problem;
        }
      }
    } finally {
      ancestors.delete(value);
    }
  }
  return undefined;
}

/**
 * Validates one untrusted job value (a submitter payload or a stored queue
 * line) into a {@link GpuJobRequest}, generating the id, timestamp and
 * default memory cap the submitter omitted. Every refusal is `CR-E9230`
 * with the exact problem named, and nothing is written by this function.
 *
 * @param rawJob - The untrusted job value.
 * @param queuePath - Queue file the job targets, for finding data.
 * @returns The validated request.
 * @throws {CutroomError} `CR-E9230` when the job is invalid or unsafe.
 */
function validateGpuJob(rawJob: unknown, queuePath: string): GpuJobRequest {
  const parsed = GpuJobSubmissionSchema.safeParse(rawJob);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const issuePath = firstIssue?.path.join('.') ?? 'request';
    throw invalidJobError(
      `GPU job request is invalid at ${issuePath}: ${firstIssue?.message ?? 'malformed job'}.`,
      { queuePath, reason: 'schema-invalid', path: issuePath },
    );
  }
  const submission = parsed.data;
  if (!(GPU_JOB_KINDS as readonly string[]).includes(submission.kind)) {
    throw invalidJobError(
      `GPU job kind '${submission.kind}' is not allowlisted; allowed kinds are ${GPU_JOB_KINDS.join(', ')}.`,
      { queuePath, reason: 'kind-not-allowlisted', kind: submission.kind },
    );
  }
  const kind = submission.kind as GpuJobKind;
  const requiredInput = REQUIRED_INPUT_BY_KIND[kind];
  const inputNames = Object.keys(submission.inputs);
  if (inputNames.length !== 1 || inputNames[0] !== requiredInput) {
    throw invalidJobError(
      `A ${kind} GPU job takes exactly one '${requiredInput}' input; got ${inputNames.join(', ') || 'none'}.`,
      { queuePath, reason: 'inputs-do-not-match-kind', kind, inputs: inputNames },
    );
  }
  for (const [inputName, inputPath] of Object.entries(submission.inputs)) {
    const problem = workspacePathProblem(inputPath);
    if (problem !== undefined) {
      throw invalidJobError(`GPU job input ${inputName} ('${inputPath}') is refused: ${problem}.`, {
        queuePath,
        reason: 'unsafe-input-path',
        kind,
        input: inputName,
        path: inputPath,
      });
    }
  }
  const outputProblem = workspacePathProblem(submission.outputDir);
  if (outputProblem !== undefined) {
    throw invalidJobError(
      `GPU job output folder ('${submission.outputDir}') is refused: ${outputProblem}.`,
      { queuePath, reason: 'unsafe-output-path', kind, outputDir: submission.outputDir },
    );
  }
  const paramsProblem = unsafeParamProblem(submission.params, '', 0, new Set());
  if (paramsProblem !== undefined) {
    throw invalidJobError(`GPU job params are refused: ${paramsProblem}.`, {
      queuePath,
      reason: 'unsafe-params',
      kind,
    });
  }
  if (submission.createdAt !== undefined && Number.isNaN(Date.parse(submission.createdAt))) {
    throw invalidJobError(`GPU job timestamp '${submission.createdAt}' is not a valid date-time.`, {
      queuePath,
      reason: 'invalid-created-at',
      kind,
      createdAt: submission.createdAt,
    });
  }
  return {
    id: submission.id ?? randomUUID(),
    kind,
    inputs: { ...submission.inputs },
    params: { ...submission.params },
    outputDir: submission.outputDir,
    memoryMb: submission.memoryMb ?? DEFAULT_GPU_JOB_MEMORY_MB,
    createdAt: submission.createdAt ?? new Date().toISOString(),
  };
}

/**
 * Writes every byte of one buffer to an open file handle, looping over the
 * short writes `handle.write` may make, so a queue line never lands torn.
 *
 * @param handle - The open append handle.
 * @param buffer - Bytes to write.
 */
async function writeAllToHandle(
  handle: Awaited<ReturnType<typeof open>>,
  buffer: Buffer,
): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
    if (bytesWritten === 0) {
      throw new Error('Writing to the GPU queue file made no progress.');
    }
    offset += bytesWritten;
  }
}

/**
 * Appends one JSON line to the queue file under the queue's own flock, so
 * concurrent submitters and drains never interleave a line. The lock file
 * sits beside the queue file and is never unlinked.
 *
 * @param queuePath - Queue file to append to.
 * @param line - The plain JSON value to store as one line.
 * @param signal - Aborts the lock wait when the caller is interrupted.
 * @throws {CutroomError} `CR-E9231` when the append cannot complete.
 */
async function appendQueueLine(
  queuePath: string,
  line: unknown,
  signal?: AbortSignal,
): Promise<void> {
  const resolvedQueuePath = resolve(queuePath);
  const locks = new FileLocks({ heavyLockPath: `${resolvedQueuePath}.lock` });
  let lockHandle: Awaited<ReturnType<Locks['acquireHeavy']>>;
  try {
    lockHandle = await locks.acquireHeavy(signal ?? new AbortController().signal);
  } catch (error) {
    throw queueIoError('Waiting for the GPU queue lock failed.', resolvedQueuePath, error);
  }
  try {
    await mkdir(dirname(resolvedQueuePath), { recursive: true });
    const handle = await open(resolvedQueuePath, 'a');
    try {
      await writeAllToHandle(handle, Buffer.from(`${JSON.stringify(line)}\n`, 'utf8'));
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw queueIoError(
      `Appending to the GPU queue file at ${resolvedQueuePath} failed.`,
      resolvedQueuePath,
      error,
    );
  } finally {
    await lockHandle.release().catch(() => undefined);
  }
}

/**
 * Validates one submission and appends it to the queue file as one
 * `submit` line, returning the stored request. An invalid or unsafe job
 * (`CR-E9230`) writes nothing at all: no queue file, no lock file.
 *
 * @param queuePath - Queue file to append the job to.
 * @param submission - The untrusted job from the submitter.
 * @param options - Optional abort signal for the append lock wait.
 * @returns The validated request exactly as stored.
 * @throws {CutroomError} `CR-E9230` for an invalid job, `CR-E9231` when the
 *   append fails.
 */
export async function submitGpuJob(
  queuePath: string,
  submission: unknown,
  options?: { signal?: AbortSignal | undefined },
): Promise<GpuJobRequest> {
  const validatedRequest = validateGpuJob(submission, queuePath);
  await appendQueueLine(queuePath, { type: 'submit', job: validatedRequest }, options?.signal);
  return validatedRequest;
}

/**
 * Reads the whole queue file into entries plus findings. A missing file is
 * an empty queue. Every line is re-validated: bad JSON, an unsafe stored
 * job, a duplicate job id, or a result for an unknown job becomes a
 * `CR-E9230` finding naming the line, and reading continues with the valid
 * lines, so one rogue line never blocks the honest jobs behind it.
 *
 * @param queuePath - Queue file to read.
 * @param options - Optional abort signal checked before the read.
 * @returns The valid entries in submit order, and one finding per bad line.
 * @throws {CutroomError} `CR-E9231` when the file cannot be read for a
 *   reason other than not existing.
 */
export async function readGpuQueue(
  queuePath: string,
  options?: { signal?: AbortSignal | undefined },
): Promise<GpuQueueSnapshot> {
  const resolvedQueuePath = resolve(queuePath);
  if (options?.signal?.aborted === true) {
    throw queueIoError(
      'Reading the GPU queue file was aborted before it started.',
      resolvedQueuePath,
      options.signal.reason,
    );
  }
  let fileText: string;
  try {
    fileText = await readFile(resolvedQueuePath, 'utf8');
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT') {
      return { entries: [], findings: [] };
    }
    throw queueIoError(
      `Reading the GPU queue file at ${resolvedQueuePath} failed.`,
      resolvedQueuePath,
      error,
    );
  }
  const entries: GpuQueueEntry[] = [];
  const entriesById = new Map<string, GpuQueueEntry>();
  const findings: Finding[] = [];
  const invalidLine = (lineNumber: number, message: string, reason: string): void => {
    findings.push(
      finding(GPU_QUEUE_INVALID_CODE, {
        message,
        location: { file: resolvedQueuePath, line: lineNumber },
        data: { queuePath: resolvedQueuePath, line: lineNumber, reason },
      }),
    );
  };
  const lines = fileText.split('\n');
  for (const [index, lineText] of lines.entries()) {
    const lineNumber = index + 1;
    if (lineText.trim() === '') {
      continue;
    }
    let parsedLine: unknown;
    try {
      parsedLine = JSON.parse(lineText) as unknown;
    } catch {
      invalidLine(
        lineNumber,
        `GPU queue line ${String(lineNumber)} is not valid JSON.`,
        'malformed-line',
      );
      continue;
    }
    if (typeof parsedLine !== 'object' || parsedLine === null || Array.isArray(parsedLine)) {
      invalidLine(
        lineNumber,
        `GPU queue line ${String(lineNumber)} is not a job object.`,
        'malformed-line',
      );
      continue;
    }
    const lineRecord = parsedLine as Record<string, unknown>;
    if (lineRecord.type === 'submit') {
      let request: GpuJobRequest;
      try {
        request = validateGpuJob(lineRecord.job, resolvedQueuePath);
      } catch (error) {
        if (error instanceof CutroomError) {
          findings.push(error.finding);
          continue;
        }
        throw error;
      }
      if (entriesById.has(request.id)) {
        invalidLine(
          lineNumber,
          `GPU queue line ${String(lineNumber)} resubmits job ${request.id}; the first submission stands.`,
          'duplicate-job-id',
        );
        continue;
      }
      const entry: GpuQueueEntry = { request, status: 'pending' };
      entries.push(entry);
      entriesById.set(request.id, entry);
      continue;
    }
    if (lineRecord.type === 'result') {
      const parsedResult = GpuJobResultLineSchema.safeParse(parsedLine);
      if (!parsedResult.success) {
        invalidLine(
          lineNumber,
          `GPU queue line ${String(lineNumber)} holds a malformed job result.`,
          'malformed-result',
        );
        continue;
      }
      const rawResult = parsedResult.data.result;
      const entry = entriesById.get(rawResult.jobId);
      if (entry === undefined) {
        invalidLine(
          lineNumber,
          `GPU queue line ${String(lineNumber)} reports a result for unknown job ${rawResult.jobId}.`,
          'result-for-unknown-job',
        );
        continue;
      }
      const result: GpuJobResult = {
        jobId: rawResult.jobId,
        status: rawResult.status,
        outputs: { ...rawResult.outputs },
        findings: rawResult.findings.map((rawFinding) => parsedFindingToFinding(rawFinding)),
        finishedAt: rawResult.finishedAt,
      };
      entry.status = result.status;
      entry.result = result;
      continue;
    }
    invalidLine(
      lineNumber,
      `GPU queue line ${String(lineNumber)} has an unknown type.`,
      'unknown-line-type',
    );
  }
  return { entries, findings };
}

/**
 * Builds the `CR-E9232` finding for one job whose executor threw.
 *
 * @param request - The validated job that failed to run.
 * @param cause - The thrown value, named only in the data detail.
 * @returns The finding.
 */
function jobFailedFinding(request: GpuJobRequest, cause: unknown): Finding {
  const detail = cause instanceof Error ? cause.message : 'the executor threw a non-error value';
  return finding(GPU_JOB_FAILED_CODE, {
    message: `GPU job ${request.id} (${request.kind}) failed to run.`,
    data: { jobId: request.id, kind: request.kind, reason: 'executor-threw', detail },
  });
}

/**
 * Drains every pending job in the queue, strictly in submit order. Each job
 * runs only while the GPU lock is held (acquired per job, so a long queue
 * never holds the lock between jobs), through the supplied executor, and
 * its result is appended to the queue file before the next job starts, so
 * a drained job is never executed twice. Stored lines that fail validation
 * are reported and skipped, never executed. A job whose executor reports
 * failure findings, or throws, is recorded `failed` with those findings and
 * the drain continues with the next job.
 *
 * @param queuePath - Queue file to drain.
 * @param options - Workspace, executor, locks and abort signal.
 * @returns The results appended by this drain, and every finding seen.
 * @throws {CutroomError} `CR-E9231` when a result cannot be appended;
 *   lock-acquisition failures propagate as their own finding codes.
 */
export async function drainGpuQueue(
  queuePath: string,
  options: GpuDrainOptions,
): Promise<GpuDrainResult> {
  const { signal } = options;
  const snapshot = await readGpuQueue(queuePath, signal === undefined ? {} : { signal });
  const findings: Finding[] = [...snapshot.findings];
  const results: GpuJobResult[] = [];
  const locks = options.locks ?? new FileLocks();
  const workspaceDir = resolve(options.workspaceDir);
  for (const entry of snapshot.entries) {
    if (entry.status !== 'pending') {
      continue;
    }
    if (signal?.aborted === true) {
      break;
    }
    const { request } = entry;
    let execution: GpuJobExecution;
    const gpuLock = await locks.acquireGpu(signal ?? new AbortController().signal);
    try {
      const absoluteInputs: Record<string, string> = {};
      for (const [inputName, inputPath] of Object.entries(request.inputs)) {
        absoluteInputs[inputName] = resolve(workspaceDir, inputPath);
      }
      try {
        execution = await options.executor({
          request,
          kind: request.kind,
          inputs: absoluteInputs,
          params: request.params,
          outputDir: resolve(workspaceDir, request.outputDir),
          memoryMb: request.memoryMb,
          ...(signal === undefined ? {} : { signal }),
        });
      } catch (error) {
        execution = {
          ok: false,
          outputs: {},
          findings: [
            error instanceof CutroomError ? error.finding : jobFailedFinding(request, error),
          ],
        };
      }
    } finally {
      await gpuLock.release().catch(() => undefined);
    }
    const executionFindings = execution.findings;
    const resultFindings =
      execution.ok || executionFindings.length > 0
        ? executionFindings
        : [jobFailedFinding(request, new Error('the executor reported failure without a finding'))];
    const result: GpuJobResult = {
      jobId: request.id,
      status: execution.ok ? 'done' : 'failed',
      outputs: { ...execution.outputs },
      findings: resultFindings,
      finishedAt: new Date().toISOString(),
    };
    await appendQueueLine(queuePath, { type: 'result', result }, signal);
    results.push(result);
    findings.push(...resultFindings);
  }
  return { results, findings };
}
