import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Fresh-agent CLI adapters for the Cutroom skill evals (P14.11).
 *
 * Each adapter installs the Cutroom skill pack into the task workspace at
 * project scope with `cutroom skills install`, then invokes a headless
 * agent CLI in that workspace with only the task prompt. The agent sees
 * the installed skills, the workspace and the CLI on PATH; it never sees
 * the eval harness or the task grader.
 */

/** Supported fresh-agent CLIs and their `cutroom skills install --agent` names. */
const CLI_SKILL_AGENT = {
  opencode: 'opencode',
  codex: 'codex',
  claude: 'claude',
  agy: 'agy',
};

/** Default executable name for each CLI adapter. */
const DEFAULT_BINARY = {
  opencode: 'opencode',
  codex: 'codex',
  claude: 'claude',
  agy: 'agy',
};

/**
 * Builds the headless command line for one fresh agent CLI.
 *
 * @param {string} cli - CLI key.
 * @param {string} prompt - Task prompt text.
 * @param {{binary: string, model?: string, workspace: string}} options - Paths and model.
 * @returns {{command: string, args: string[], input?: string}} Spawn command.
 */
export function buildAgentCommand(cli, prompt, options) {
  switch (cli) {
    case 'opencode':
      return {
        command: options.binary,
        args: [
          'run',
          '--standalone',
          '--format',
          'json',
          '--agent',
          'build',
          '--title',
          'cutroom-skill-eval',
          ...(options.model === undefined ? [] : ['-m', options.model]),
          prompt,
        ],
      };
    case 'codex':
      return {
        command: options.binary,
        args: [
          'exec',
          '--cd',
          options.workspace,
          '--skip-git-repo-check',
          '--sandbox',
          'workspace-write',
          '-c',
          'approval_policy="never"',
          ...(options.model === undefined ? [] : ['-m', options.model]),
          '--json',
          '-',
        ],
        input: prompt,
      };
    case 'claude':
      return {
        command: options.binary,
        args: [
          '-p',
          '--output-format',
          'stream-json',
          '--verbose',
          ...(options.model === undefined ? [] : ['--model', options.model]),
          '--permission-mode',
          'dontAsk',
          '--allowedTools',
          'Read,Write,Edit,Glob,Grep,Bash',
          '--no-session-persistence',
          '--add-dir',
          options.workspace,
        ],
        input: prompt,
      };
    case 'agy':
      return {
        command: options.binary,
        args: [
          '-p',
          prompt,
          '--output-format',
          'json',
          '--mode',
          'accept-edits',
          ...(options.model === undefined ? [] : ['--model', options.model]),
        ],
      };
    default:
      throw new Error(`Unsupported eval CLI '${cli}'. Use opencode, codex, claude or agy.`);
  }
}

/**
 * Installs the Cutroom pack into one workspace at project scope.
 *
 * @param {string} cutroomBin - Cutroom CLI binary path.
 * @param {string} workspace - Workspace folder.
 * @param {string} cli - Fresh agent CLI key.
 * @param {string} timeoutMs - Command timeout.
 * @returns {{ok: boolean, detail: string}} Install outcome.
 */
export function installSkillsForAgent(cutroomBin, workspace, cli, timeoutMs) {
  const agent = CLI_SKILL_AGENT[cli];
  if (agent === undefined) {
    return { ok: false, detail: `No skills installer agent mapping for '${cli}'.` };
  }
  const result = spawnSync(
    cutroomBin,
    ['--json', 'skills', 'install', '--agent', agent, '--scope', 'project'],
    { cwd: workspace, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
  );
  const ok = result.status === 0;
  return {
    ok,
    detail: ok
      ? `Installed the Cutroom pack for ${agent} at project scope.`
      : `${result.stdout ?? ''}${result.stderr ?? ''}`.slice(0, 500),
  };
}

/**
 * Writes a minimal `opencode.json` permission block in the workspace so
 * OpenCode's build agent can edit and run commands only inside it, the
 * same restriction the Cutroom adapter uses.
 *
 * @param {string} workspace - Workspace folder.
 */
function configureOpencodeSandbox(workspace) {
  const config = {
    permission: {
      edit: { '*': 'deny', [workspace]: 'allow', [`${workspace}/*`]: 'allow' },
      bash: { '*': 'deny', [`${workspace}/*`]: 'allow' },
      external_directory: { '*': 'deny', [workspace]: 'allow', [`${workspace}/*`]: 'allow' },
    },
  };
  writeFileSync(join(workspace, 'opencode.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

/**
 * Runs one fresh agent CLI in a prepared workspace.
 *
 * @param {object} options - Run options.
 * @param {string} options.cli - CLI key.
 * @param {string} options.prompt - Task prompt.
 * @param {string} options.workspace - Workspace folder.
 * @param {string} [options.binary] - CLI executable override.
 * @param {string} [options.model] - Model override passed to the CLI.
 * @param {number} options.timeoutMs - Wall timeout.
 * @param {string} [options.transcriptPath] - Optional file to keep raw output.
 * @returns {{exitCode: number|null, timedOut: boolean, stdout: string, stderr: string, error: string}} Run outcome.
 */
export function runFreshAgent(options) {
  const binary = options.binary ?? DEFAULT_BINARY[options.cli];
  if (options.cli === 'opencode') {
    configureOpencodeSandbox(options.workspace);
  }
  const command = buildAgentCommand(options.cli, options.prompt, {
    binary,
    workspace: options.workspace,
    ...(options.model === undefined ? {} : { model: options.model }),
  });
  const startedAt = Date.now();
  const result = spawnSync(command.command, command.args, {
    cwd: options.workspace,
    encoding: 'utf8',
    input: command.input,
    timeout: options.timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env },
  });
  const timedOut = result.error?.code === 'ETIMEDOUT';
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  if (options.transcriptPath !== undefined) {
    mkdirSync(join(options.transcriptPath, '..'), { recursive: true });
    writeFileSync(
      options.transcriptPath,
      `${stdout}${stderr === '' ? '' : `\n--- stderr ---\n${stderr}`}`,
      'utf8',
    );
  }
  return {
    exitCode: result.status,
    timedOut,
    stdout,
    stderr,
    error: result.error === undefined ? '' : result.error.message,
    elapsedMs: Date.now() - startedAt,
  };
}
