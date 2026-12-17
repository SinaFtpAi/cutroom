/**
 * One command execution request handed to a {@link CliRunner}.
 */
export interface CliRunRequest {
  /** Executable name or path to spawn. */
  binary: string;
  /** Arguments in spawn order. */
  args: string[];
  /** Working directory; adapters run inside the job sandbox. */
  cwd: string;
  /**
   * Explicit environment entries on top of the safe process-env subset
   * ({@link isSafeInheritedEnvName}); `undefined` unsets a name. Only
   * these and the safe subset reach the child.
   */
  env: Record<string, string | undefined>;
  /** Text written to stdin before it closes, when the CLI reads a prompt there. */
  input?: string;
  /** Abort signal from the job runner; aborting kills the process. */
  signal: AbortSignal;
  /** Hard kill limit in milliseconds, enforced by the default runner. */
  timeoutMs: number;
}

/**
 * One captured command outcome. `spawnError` names why no exit code
 * exists (`ENOENT`, `aborted`, `timeout`), never raw CLI output.
 */
export interface CliRunOutcome {
  /** Process exit code, or `null` when killed or never started. */
  exitCode: number | null;
  /** Captured stdout (tail-capped by the default runner). */
  stdout: string;
  /** Captured stderr (tail-capped by the default runner). */
  stderr: string;
  /** Spawn failure kind such as `ENOENT`, `aborted` or `timeout`. */
  spawnError?: string;
}

/**
 * Runs one command. The default runner spawns a real process; tests
 * inject a recording fake that plays back recorded CLI output.
 */
export type CliRunner = (request: CliRunRequest) => Promise<CliRunOutcome>;

/**
 * What an adapter parser read from one CLI run: the final message and
 * the token counts when the CLI reports them. A `failure` instead names
 * why no final message could be read, in one credential-free sentence.
 */
export type CliOutputParse =
  { summary: string; tokensIn?: number; tokensOut?: number } | { failure: string };

/**
 * One file an adapter stages into the sandbox before the run (an MCP
 * config the CLI reads from its working directory) and removes again
 * after it. Staged files never count as agent changes.
 */
export interface SandboxFile {
  /** Sandbox-relative path, validated like a changed file path. */
  path: string;
  /** Full file content to write before the run. */
  content: string;
}

/**
 * Everything one adapter needs to run a job through {@link executeCliJob}.
 */
export interface CliJobSpec {
  /** Executable to spawn. */
  binary: string;
  /** Arguments in spawn order. */
  args: string[];
  /**
   * Explicit environment entries for the run (account profile
   * selection); the child sees only these plus the safe process-env
   * subset.
   */
  env: Record<string, string | undefined>;
  /** Prompt on stdin, when the CLI reads it there instead of argv. */
  input?: string;
  /** MCP config files staged into the sandbox for this run only. */
  sandboxFiles?: readonly SandboxFile[];
  /** Parses the captured output into a final message or a failure. */
  parse: (outcome: CliRunOutcome) => CliOutputParse;
}
