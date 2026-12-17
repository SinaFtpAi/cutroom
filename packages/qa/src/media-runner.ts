import { CutwrightError, finding } from '@cutwright/core';
import { run } from '@cutwright/media';

/**
 * Shared capped media-command runner for export QA and sound QA.
 *
 * Both QA modules invoke FFprobe and FFmpeg as separate capped programs
 * (constitution C6, C9) and wrap failures into their own `CR-E2001`
 * message prefix and hint. Keeping the process invocation, protocol
 * allowlist and failure wrapping here stops the two modules from
 * drifting apart (task P6.12 fix round, finding 4).
 */

/** Protocols FFprobe and FFmpeg may open while checking media; network stays shut. */
export const LOCAL_MEDIA_PROTOCOLS = 'file,pipe';

/** Options passed to one media command runner call. */
export interface MediaCommandOptions {
  /** Aborts the child process when fired. */
  signal?: AbortSignal;
  /** Memory cap in megabytes applied to the child. */
  memoryMb?: number;
}

/** Captured output of one media command. */
export interface MediaCommandResult {
  /** Standard output text. */
  stdout: string;
  /** Standard error text. */
  stderr: string;
}

/** Runs one complete media command and resolves with its captured output. */
export type MediaCommandRunner = (
  command: readonly string[],
  options: MediaCommandOptions,
) => Promise<MediaCommandResult>;

/** QA-specific wording and memory default for one shared runner. */
export interface MediaRunnerProfile {
  /** Prefix on every QA tool failure so nested wraps stay idempotent. */
  failurePrefix: string;
  /** Actionable hint attached to the `CR-E2001` failure. */
  failureHint: string;
  /** Default child memory cap in megabytes when the caller sets none. */
  defaultMemoryMb: number;
}

/**
 * Builds one registered `CR-E2001` tool failure with the profile's
 * prefix and hint, keeping a message that already carries its prefix
 * unchanged so nested wraps never repeat it.
 *
 * @param profile - QA wording and default cap for the caller.
 * @param message - What stopped the QA run.
 * @param data - Machine-readable detail for tooling.
 * @param cause - Underlying error, when there is one.
 * @returns The `CR-E2001` error.
 */
export function mediaToolFailure(
  profile: MediaRunnerProfile,
  message: string,
  data: Record<string, unknown> = {},
  cause?: unknown,
): CutwrightError {
  const sentence = message.endsWith('.') ? message : `${message}.`;
  const text = sentence.startsWith(profile.failurePrefix)
    ? sentence
    : `${profile.failurePrefix}${sentence}`;
  const built = finding('CR-E2001', {
    message: text,
    hint: profile.failureHint,
    data,
  });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Creates the default capped runner over `@cutwright/media`'s `run`.
 * `run` errors pass through unchanged so {@link runCheckedMediaCommand}
 * is the single wrapping point and keeps underlying finding data.
 *
 * @param profile - QA wording and default child memory cap.
 * @returns The capped command runner.
 */
export function createCappedMediaRunner(profile: MediaRunnerProfile): MediaCommandRunner {
  return async (command, options) => {
    const [executable, ...args] = command;
    if (executable === undefined) {
      throw mediaToolFailure(profile, 'the media command was empty', {
        reason: 'empty-command',
      });
    }
    const result = await run(executable, args, {
      memoryMb: options.memoryMb ?? profile.defaultMemoryMb,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return { stdout: result.stdout, stderr: result.stderrTail.join('\n') };
  };
}

/**
 * Runs one media command through the given runner and wraps every
 * failure except other Cutwright codes as one QA `CR-E2001`, keeping the
 * underlying finding data (stderr tail, argv, exit code) alongside the
 * command name.
 *
 * @param runner - Command runner to invoke.
 * @param profile - QA wording and default child memory cap.
 * @param command - Executable and arguments.
 * @param options - Signal and memory cap.
 * @returns Captured stdout and stderr text.
 */
export async function runCheckedMediaCommand(
  runner: MediaCommandRunner,
  profile: MediaRunnerProfile,
  command: readonly string[],
  options: MediaCommandOptions,
): Promise<MediaCommandResult> {
  try {
    return await runner(command, options);
  } catch (error) {
    if (error instanceof CutwrightError && error.finding.code !== 'CR-E2001') {
      throw error;
    }
    const detail =
      error instanceof CutwrightError
        ? error.finding.message
        : error instanceof Error
          ? error.message
          : String(error);
    const underlyingData = error instanceof CutwrightError ? error.finding.data : undefined;
    throw mediaToolFailure(
      profile,
      detail,
      { ...(underlyingData ?? {}), command: command[0] ?? '' },
      error,
    );
  }
}
