import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';

import { CUTWRIGHT_BIN } from './setup.mjs';

/**
 * Fresh-agent CLI adapters for the Cutwright skill evals (P14.11).
 *
 * Each adapter installs the Cutwright skill pack into the task workspace at
 * project scope with `cutwright skills install`, then invokes a headless
 * agent CLI in that workspace with only the task prompt. The agent sees
 * the installed skills, the workspace and the CLI on PATH; it never sees
 * the eval harness or the task grader.
 */

/** Supported fresh-agent CLIs and their `cutwright skills install --agent` names. */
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
 * Read-only shell rules for the Claude eval sandbox, copied from
 * `packages/agents/src/adapters/claude.ts`. Bare `Bash` would let a fresh
 * agent write anywhere on the host; file changes stay scoped to the
 * workspace through the `Edit` and `Write` rules.
 */
const READ_ONLY_BASH_RULES = [
  'Bash(ls:*)',
  'Bash(cat:*)',
  'Bash(head:*)',
  'Bash(tail:*)',
  'Bash(wc:*)',
  'Bash(grep:*)',
  'Bash(pwd)',
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
];

/**
 * Command prefixes denied to sandbox agents, copied from the Cutwright
 * Claude and agy adapters (`KIT_DENIED_COMMANDS`): history-rewriting and
 * publishing git verbs plus privilege and remote tools.
 */
const DENIED_COMMAND_PREFIXES = [
  'git commit',
  'git push',
  'git reset',
  'git checkout',
  'git switch',
  'git stash',
  'git clean',
  'git rebase',
  'git merge',
  'git branch -D',
  'git worktree',
  'git tag',
  'sudo',
  'su',
  'ssh',
  'scp',
  'rsync',
  'docker',
  'kubectl',
  'gh',
  'glab',
];

/** Git verbs denied in `git -C <workspace> <verb>` form. */
const DENIED_GIT_VERBS = [
  'commit',
  'push',
  'reset',
  'checkout',
  'switch',
  'stash',
  'clean',
  'rebase',
  'merge',
  'branch -D',
  'worktree',
  'tag',
];

/**
 * Builds the full deny list for one workspace: kit command prefixes plus
 * each denied git verb addressed at the workspace with `git -C`.
 *
 * @param {string} workspace - Workspace folder.
 * @returns {string[]} Denied command prefixes.
 */
function deniedCommandPrefixes(workspace) {
  return [
    ...DENIED_COMMAND_PREFIXES,
    ...DENIED_GIT_VERBS.map((verb) => `git -C ${workspace} ${verb}`),
  ];
}

/**
 * Builds the Claude `--allowedTools` and `--disallowedTools` values:
 * file tools scoped to the workspace, read-only Bash commands only, and
 * the command deny list as a second fence.
 *
 * @param {string} workspace - Workspace folder.
 * @returns {{allowedTools: string, disallowedTools: string}} Tool rules.
 */
function claudeSandboxTools(workspace) {
  // `//` anchors the pattern at the filesystem root, matching the
  // Cutwright Claude adapter; workspace is absolute here, so the template
  // deliberately produces `/<workspace>/**` like that adapter.
  const sandboxPattern = `/${workspace}/**`;
  return {
    allowedTools: [
      'Read',
      'Grep',
      'Glob',
      `Edit(${sandboxPattern})`,
      `Write(${sandboxPattern})`,
      ...READ_ONLY_BASH_RULES,
    ].join(','),
    disallowedTools: deniedCommandPrefixes(workspace)
      .map((command) => `Bash(${command}:*)`)
      .join(','),
  };
}

/**
 * Builds the agy inline `--settings` JSON that limits file reads and
 * writes to the workspace, allows only bounded read-only shell commands,
 * denies the kit command prefixes and trusts only the workspace.
 *
 * @param {string} workspace - Workspace folder.
 * @returns {string} Serialized settings JSON.
 */
function agySandboxSettings(workspace) {
  return JSON.stringify({
    permissions: {
      allow: [
        `read_file(${workspace})`,
        `write_file(${workspace})`,
        'command(ls *)',
        'command(cat *)',
        'command(head *)',
        'command(tail *)',
        'command(wc *)',
        'command(grep *)',
        'command(pwd)',
        'command(git status*)',
        'command(git diff*)',
        'command(git log*)',
      ],
      deny: deniedCommandPrefixes(workspace).map((command) => `command(${command})`),
    },
    trustedWorkspaces: [workspace],
  });
}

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
          'cutwright-skill-eval',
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
    case 'claude': {
      const tools = claudeSandboxTools(options.workspace);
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
          tools.allowedTools,
          '--disallowedTools',
          tools.disallowedTools,
          '--no-session-persistence',
          '--add-dir',
          options.workspace,
        ],
        input: prompt,
      };
    }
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
          '--settings',
          agySandboxSettings(options.workspace),
        ],
      };
    default:
      throw new Error(`Unsupported eval CLI '${cli}'. Use opencode, codex, claude or agy.`);
  }
}

/**
 * Installs the Cutwright pack into one workspace at project scope.
 *
 * @param {string} cutwrightBin - Cutwright CLI binary path.
 * @param {string} workspace - Workspace folder.
 * @param {string} cli - Fresh agent CLI key.
 * @param {string} timeoutMs - Command timeout.
 * @returns {{ok: boolean, detail: string}} Install outcome.
 */
export function installSkillsForAgent(cutwrightBin, workspace, cli, timeoutMs) {
  const agent = CLI_SKILL_AGENT[cli];
  if (agent === undefined) {
    return { ok: false, detail: `No skills installer agent mapping for '${cli}'.` };
  }
  const result = spawnSync(
    cutwrightBin,
    ['--json', 'skills', 'install', '--agent', agent, '--scope', 'project'],
    { cwd: workspace, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
  );
  const ok = result.status === 0;
  return {
    ok,
    detail: ok
      ? `Installed the Cutwright pack for ${agent} at project scope.`
      : `${result.stdout ?? ''}${result.stderr ?? ''}`.slice(0, 500),
  };
}

/**
 * Writes a minimal `opencode.json` permission block in the workspace so
 * OpenCode's build agent can edit and run commands only inside it, the
 * same restriction the Cutwright adapter uses.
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
  // Fresh agents expect `cutwright` on PATH, but the checkout binary is not
  // installed globally; prepend its folder so every skill command resolves.
  const inheritedPath = process.env.PATH ?? '';
  const childPath = `${dirname(CUTWRIGHT_BIN)}${delimiter}${inheritedPath}`;
  const result = spawnSync(command.command, command.args, {
    cwd: options.workspace,
    encoding: 'utf8',
    input: command.input,
    timeout: options.timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, PATH: childPath },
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
