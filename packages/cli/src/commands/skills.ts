import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import type { CommandContext, CommandOutcome } from '../render.js';
import { usageFinding } from '../render.js';

/**
 * File-size reason (quality section 1): the three skills subcommands share
 * one pack reader, frontmatter parser, version-range check, target map and
 * filesystem writer, so splitting this file would thread the same constants
 * and paths through several modules for one small command surface.
 */

/** Agents the installer knows, in command order. */
export const SKILL_AGENTS = ['claude', 'codex', 'opencode', 'cursor', 'agy'] as const;

/** One supported agent name. */
export type SkillAgent = (typeof SKILL_AGENTS)[number];

/** Install scope: the user's home folders or the current project. */
export type SkillScope = 'user' | 'project';

/** One skill in the pack as `cutwright skills list` reports it. */
export interface SkillListEntry {
  /** Skill folder and frontmatter name. */
  name: string;
  /** Frontmatter description. */
  description: string;
  /** Cutwright version range the skill teaches. */
  versionRange: string;
}

/** One generated installation target for an agent and scope. */
export interface SkillTarget {
  /** Agent key such as `claude` or `cursor`. */
  agent: SkillAgent;
  /** Absolute folder skills are copied into. */
  skillsDir: string;
  /** Cursor rules pointer file, when this agent uses one. */
  pointerFile?: string;
  /**
   * Instruction file the agent loads at this scope, when it has one. User
   * scope uses each CLI's documented global file so the block is not written
   * to an ignored `~/AGENTS.md`; Cursor has no global file and uses its user
   * rule pointer instead.
   */
  instructionFile?: string;
}

/** Parsed arguments shared by the `skills` subcommands. */
export interface SkillCommandArgs {
  /** Agent name, `all`, or omitted for the default. */
  agent?: string;
  /** `user` or `project`. */
  scope?: string;
  /** Install the official HyperFrames skills from the pinned package. */
  withHyperframes?: boolean;
}

/** Finding code for skill file read or write failures. */
const FILE_IO_CODE = 'CR-E8004';
/** Warning code for an installed skill whose version range excludes the CLI. */
const SKILL_VERSION_WARNING_CODE = 'CR-W8401';

/**
 * Reads the flat frontmatter of one skill document. Skill frontmatter is a
 * small scalar map, so this avoids a YAML dependency in the CLI.
 *
 * @param markdown - SKILL.md text.
 * @returns Frontmatter values, or an empty map when absent.
 */
export function parseSkillFrontmatter(markdown: string): Record<string, string> {
  const lines = markdown.split(/\r?\n/u);
  if (lines[0] !== '---') {
    return {};
  }
  const closingIndex = lines.indexOf('---', 1);
  if (closingIndex === -1) {
    return {};
  }
  const data: Record<string, string> = {};
  for (const line of lines.slice(1, closingIndex)) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/u.exec(line);
    if (match === null) {
      continue;
    }
    let value = (match[2] ?? '').trim();
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1);
    }
    data[match[1] ?? ''] = value;
  }
  return data;
}

/**
 * Reads every skill in the pack from the checkout, sorted by name.
 *
 * @param context - Run context holding the checkout root.
 * @returns Skill entries.
 */
export function readPackSkills(context: CommandContext): SkillListEntry[] {
  const skillsDir = join(context.repoRoot, 'skills');
  const entries: SkillListEntry[] = [];
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const skillFile = join(skillsDir, entry.name, 'SKILL.md');
    if (!existsSync(skillFile)) {
      continue;
    }
    const frontmatter = parseSkillFrontmatter(readFileSync(skillFile, 'utf8'));
    entries.push({
      name: entry.name,
      description: frontmatter.description ?? '',
      versionRange: frontmatter['cutwright-version'] ?? frontmatter.version ?? '',
    });
  }
  return entries.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
}

/**
 * Reads the CLI version from the core package file.
 *
 * @param context - Run context holding the checkout root.
 * @returns Version text such as `0.1.0`.
 */
export function readCliVersion(context: CommandContext): string {
  const parsed = JSON.parse(
    readFileSync(join(context.repoRoot, 'packages', 'core', 'package.json'), 'utf8'),
  ) as { version?: unknown };
  return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
}

/**
 * Resolves the home folder for user-scope installs from the run environment.
 *
 * @param context - Run context with the process environment.
 * @returns Absolute home folder.
 */
function homeDirectory(context: CommandContext): string {
  return resolve(context.env.HOME ?? context.env.USERPROFILE ?? homedir());
}

/**
 * Resolves the skill folder, optional Cursor pointer and instruction file
 * path for one agent and scope.
 *
 * @param agent - Supported agent name.
 * @param scope - `user` or `project`.
 * @param context - Run context (cwd and environment).
 * @returns Absolute target paths.
 */
export function resolveSkillTarget(
  agent: SkillAgent,
  scope: SkillScope,
  context: CommandContext,
): SkillTarget {
  const root = scope === 'user' ? homeDirectory(context) : context.cwd;
  const projectAgentsFile = join(context.cwd, 'AGENTS.md');
  switch (agent) {
    case 'claude':
      return {
        agent,
        skillsDir: join(root, '.claude', 'skills'),
        instructionFile: scope === 'user' ? join(root, '.claude', 'CLAUDE.md') : projectAgentsFile,
      };
    case 'codex':
      return {
        agent,
        skillsDir: join(root, '.codex', 'skills'),
        instructionFile: scope === 'user' ? join(root, '.codex', 'AGENTS.md') : projectAgentsFile,
      };
    case 'opencode':
      return {
        agent,
        skillsDir:
          scope === 'user'
            ? join(root, '.config', 'opencode', 'skills')
            : join(root, '.opencode', 'skills'),
        instructionFile:
          scope === 'user' ? join(root, '.config', 'opencode', 'AGENTS.md') : projectAgentsFile,
      };
    case 'agy':
      return {
        agent,
        skillsDir: join(root, '.agents', 'skills'),
        instructionFile: scope === 'user' ? join(root, '.gemini', 'AGENTS.md') : projectAgentsFile,
      };
    case 'cursor':
      return {
        agent,
        skillsDir: join(root, '.cursor', 'skills'),
        pointerFile: join(root, '.cursor', 'rules', 'cutwright-skills.mdc'),
        // Cursor has no global AGENTS.md file; its user rules live under
        // ~/.cursor/rules, where pointerFile already places the pointer.
        ...(scope === 'project' ? { instructionFile: projectAgentsFile } : {}),
      };
  }
}

/**
 * Resolves the selected agents from the `--agent` flag.
 *
 * @param rawAgent - Flag value, `all`, or undefined.
 * @param command - Command name for usage findings.
 * @returns The agents, or a usage finding.
 */
function resolveAgents(
  rawAgent: string | undefined,
  command: string,
): { agents: SkillAgent[] } | { findings: Finding[] } {
  if (rawAgent === undefined || rawAgent === 'all') {
    return { agents: [...SKILL_AGENTS] };
  }
  if ((SKILL_AGENTS as readonly string[]).includes(rawAgent)) {
    return { agents: [rawAgent as SkillAgent] };
  }
  return {
    findings: [
      usageFinding(
        command,
        `Unknown agent '${rawAgent}'.`,
        `Pass --agent with one of ${SKILL_AGENTS.join(', ')} or all.`,
        { agent: rawAgent },
      ),
    ],
  };
}

/**
 * Resolves the selected scope from the `--scope` flag.
 *
 * @param rawScope - Flag value or undefined.
 * @param command - Command name for usage findings.
 * @returns The scope, or a usage finding.
 */
function resolveScope(
  rawScope: string | undefined,
  command: string,
): { scope: SkillScope } | { findings: Finding[] } {
  if (rawScope === undefined || rawScope === 'user') {
    return { scope: 'user' };
  }
  if (rawScope === 'project') {
    return { scope: 'project' };
  }
  return {
    findings: [
      usageFinding(command, `Unknown scope '${rawScope}'.`, 'Pass --scope with user or project.', {
        scope: rawScope,
      }),
    ],
  };
}

/**
 * Wraps one filesystem operation and turns failures into a registered
 * file-IO finding.
 *
 * @param action - Operation to run.
 * @param description - What failed, in plain words.
 * @returns Failure finding, or undefined on success.
 */
function fileIoFailure(action: () => void, description: string): Finding | undefined {
  try {
    action();
  } catch (error) {
    return finding(FILE_IO_CODE, {
      message: `${description}: ${error instanceof Error ? error.message : String(error)}`,
      hint: 'Check the skill folder path and its permissions, then run the command again.',
      data: { reason: 'skills-file-io' },
    });
  }
}

/**
 * Inserts or replaces the managed Cutwright block in an agent instruction file.
 *
 * @param existing - Current file text, empty when absent.
 * @param block - Full marked block text.
 * @returns Updated file text.
 */
function upsertAgentsBlock(existing: string, block: string): string {
  const begin = '<!-- BEGIN cutwright skills -->';
  const end = '<!-- END cutwright skills -->';
  const start = existing.indexOf(begin);
  const close = existing.indexOf(end, start);
  if (start !== -1 && close !== -1) {
    const before = existing.slice(0, start);
    const after = existing.slice(close + end.length);
    return `${before}${block}${after}`;
  }
  const trimmed = existing.trimEnd();
  return trimmed === '' ? `${block}\n` : `${trimmed}\n\n${block}\n`;
}

/**
 * Builds the short instruction block that points an agent at the installed
 * Cutwright skill pack.
 *
 * @returns Marked Markdown block without a trailing newline.
 */
function agentsBlock(): string {
  return [
    '<!-- BEGIN cutwright skills -->',
    '## Cutwright skills',
    '',
    'The Cutwright skill pack is installed for this agent. Start with the `cutwright` skill and use `cutwright skills list` to see every skill and its Cutwright version range.',
    '<!-- END cutwright skills -->',
  ].join('\n');
}

/**
 * Renders the Cursor rules pointer file for one target.
 *
 * @param target - Cursor target whose pointer is written.
 * @param scope - Install scope.
 * @returns Markdown rule content ending with a newline.
 */
function cursorPointer(target: SkillTarget, scope: SkillScope): string {
  const skillPath =
    scope === 'user' ? '~/.cursor/skills/cutwright/SKILL.md' : '.cursor/skills/cutwright/SKILL.md';
  return [
    '---',
    'description: Load the Cutwright skill pack when working with Cutwright',
    'globs: "**/*"',
    'alwaysApply: true',
    '---',
    '',
    '# Cutwright skills',
    '',
    `Read \`${skillPath}\` first, then follow its routing table. The full pack is in \`${target.skillsDir}\`; \`cutwright skills list\` lists every skill.`,
    '',
  ].join('\n');
}

/**
 * Copies one skill directory tree into an agent target.
 *
 * @param sourceDir - Skill directory in the checkout.
 * @param destinationRoot - Agent skills folder.
 * @param skillName - Skill folder name.
 */
function copySkillDirectory(sourceDir: string, destinationRoot: string, skillName: string): void {
  const destination = join(destinationRoot, skillName);
  rmSync(destination, { recursive: true, force: true });
  cpSync(sourceDir, destination, { recursive: true });
}

/**
 * Resolves the pinned HyperFrames skill folders and package version.
 *
 * @param context - Run context holding the checkout root.
 * @returns Source folders and version.
 */
function pinnedHyperframesSkills(context: CommandContext): {
  version: string;
  skills: { name: string; directory: string }[];
} {
  const requireFromRender = createRequire(
    join(context.repoRoot, 'packages', 'render', 'package.json'),
  );
  const packagePath = requireFromRender.resolve('hyperframes/package.json');
  const parsed = JSON.parse(readFileSync(packagePath, 'utf8')) as { version?: unknown };
  const skillsRoot = join(dirname(packagePath), 'dist', 'skills');
  const skills = readdirSync(skillsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(skillsRoot, entry.name, 'SKILL.md')))
    .map((entry) => ({ name: entry.name, directory: join(skillsRoot, entry.name) }))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return {
    version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
    skills,
  };
}

/**
 * Compares two dotted version strings numerically.
 *
 * @param left - Version such as `0.1.0`.
 * @param right - Version to compare against.
 * @returns Negative, zero or positive ordering value.
 */
function compareVersions(left: string, right: string): number {
  const leftParts = left.split('.').map((part) => Number(part));
  const rightParts = right.split('.').map((part) => Number(part));
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = leftParts[index] ?? 0;
    const rightPart = rightParts[index] ?? 0;
    if (leftPart !== rightPart) {
      return leftPart - rightPart;
    }
  }
  return 0;
}

/**
 * Tests whether one CLI version satisfies a simple semver range such as
 * `>=0.1.0`, `>=0.1.0 <1.0.0`, `^0.1.0` or `~0.1.0`.
 *
 * @param cliVersion - Running CLI version.
 * @param range - Frontmatter version range.
 * @returns True when the version is inside the range.
 */
export function versionSatisfiesRange(cliVersion: string, range: string): boolean {
  const comparators = range
    .trim()
    .split(/\s+/u)
    .filter((part) => part !== '');
  if (comparators.length === 0) {
    return false;
  }
  for (const comparator of comparators) {
    const match = /^(>=|<=|>|<|=|\^|~)?v?([0-9]+(?:\.[0-9]+)*)$/u.exec(comparator);
    if (match === null) {
      return false;
    }
    const operator = match[1] ?? '=';
    const target = match[2] ?? '0.0.0';
    const comparison = compareVersions(cliVersion, target);
    if (operator === '>=' && comparison < 0) return false;
    if (operator === '>' && comparison <= 0) return false;
    if (operator === '<=' && comparison > 0) return false;
    if (operator === '<' && comparison >= 0) return false;
    if (operator === '=' && comparison !== 0) return false;
    if (operator === '^') {
      const targetMajor = Number(target.split('.')[0] ?? 0);
      const cliMajor = Number(cliVersion.split('.')[0] ?? 0);
      if (cliMajor !== targetMajor || comparison < 0) return false;
    }
    if (operator === '~') {
      const targetParts = target.split('.');
      const cliParts = cliVersion.split('.');
      if (
        comparison < 0 ||
        (cliParts[0] ?? '0') !== (targetParts[0] ?? '0') ||
        (cliParts[1] ?? '0') !== (targetParts[1] ?? '0')
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Runs `cutwright skills list`: every skill in the shipped pack with its
 * description and Cutwright version range.
 *
 * @param context - Run context holding the checkout root.
 * @returns The list outcome.
 */
export function skillsListCommand(context: CommandContext): CommandOutcome {
  const command = 'skills list';
  const skills = readPackSkills(context);
  return {
    command,
    result: { skills, count: skills.length },
    findings: [],
    humanLines:
      skills.length === 0
        ? ['No skills found.']
        : skills.map((skill) => `${skill.name} (${skill.versionRange}): ${skill.description}`),
  };
}

/**
 * Runs `cutwright skills install`: copies the pack into every selected agent's
 * user or project skills folder, writes the managed instruction block to each
 * agent's real instruction file and optional Cursor pointer, and adds pinned
 * HyperFrames skills when asked.
 *
 * Size reason (quality section 1): this command performs one asset install
 * whose target resolution, pinned-source read, copy loop and instruction-file
 * update all report through the same finding path, so keeping them together
 * avoids threading the same cleanup and finding shapes through helpers.
 *
 * @param args - Agent, scope and `--with-hyperframes` flags.
 * @param context - Run context (cwd, home, checkout root).
 * @returns The install outcome.
 */
export function skillsInstallCommand(
  args: SkillCommandArgs,
  context: CommandContext,
): CommandOutcome {
  const command = 'skills install';
  const resolvedAgents = resolveAgents(args.agent, command);
  if ('findings' in resolvedAgents) {
    return { command, findings: resolvedAgents.findings };
  }
  const resolvedScope = resolveScope(args.scope, command);
  if ('findings' in resolvedScope) {
    return { command, findings: resolvedScope.findings };
  }
  const scope = resolvedScope.scope;
  const packSkills = readPackSkills(context);
  const sourceRoot = join(context.repoRoot, 'skills');
  const indexPath = join(sourceRoot, 'INDEX.md');
  const agentsBlockText = agentsBlock();
  let hyperframesVersion: string | undefined;
  let hyperframesSkills: { name: string; directory: string }[] = [];
  if (args.withHyperframes === true) {
    try {
      const pinned = pinnedHyperframesSkills(context);
      hyperframesVersion = pinned.version;
      hyperframesSkills = pinned.skills;
    } catch (error) {
      return {
        command,
        findings: [
          finding(FILE_IO_CODE, {
            message: `The pinned HyperFrames skills could not be read: ${error instanceof Error ? error.message : String(error)}`,
            hint: 'Run pnpm install --frozen-lockfile, then run cutwright skills install again.',
            data: { reason: 'hyperframes-skills-unreadable' },
          }),
        ],
      };
    }
  }

  const installedTargets: {
    agent: SkillAgent;
    directory: string;
    skills: string[];
    hyperframes: string[];
  }[] = [];
  const instructionFiles: string[] = [];
  for (const agent of resolvedAgents.agents) {
    const target = resolveSkillTarget(agent, scope, context);
    const failure = fileIoFailure(() => {
      mkdirSync(target.skillsDir, { recursive: true });
      for (const skill of packSkills) {
        copySkillDirectory(join(sourceRoot, skill.name), target.skillsDir, skill.name);
      }
      if (existsSync(indexPath)) {
        cpSync(indexPath, join(target.skillsDir, 'INDEX.md'));
      }
      for (const skill of hyperframesSkills) {
        copySkillDirectory(skill.directory, target.skillsDir, skill.name);
      }
      if (target.pointerFile !== undefined) {
        mkdirSync(dirname(target.pointerFile), { recursive: true });
        writeFileSync(target.pointerFile, cursorPointer(target, scope), 'utf8');
      }
    }, `Could not install skills for ${agent} in ${target.skillsDir}`);
    if (failure !== undefined) {
      return { command, findings: [failure] };
    }
    if (
      target.instructionFile !== undefined &&
      !instructionFiles.includes(target.instructionFile)
    ) {
      instructionFiles.push(target.instructionFile);
    }
    installedTargets.push({
      agent,
      directory: target.skillsDir,
      skills: packSkills.map((skill) => skill.name),
      hyperframes: hyperframesSkills.map((skill) => skill.name),
    });
  }

  for (const instructionFile of instructionFiles) {
    const instructionFailure = fileIoFailure(() => {
      const existing = existsSync(instructionFile) ? readFileSync(instructionFile, 'utf8') : '';
      mkdirSync(dirname(instructionFile), { recursive: true });
      writeFileSync(instructionFile, upsertAgentsBlock(existing, agentsBlockText), 'utf8');
    }, `Could not update ${instructionFile}`);
    if (instructionFailure !== undefined) {
      return { command, findings: [instructionFailure] };
    }
  }

  return {
    command,
    result: {
      scope,
      source: 'pinned',
      withHyperframes: args.withHyperframes === true,
      ...(hyperframesVersion === undefined ? {} : { hyperframesVersion }),
      agents: installedTargets,
      instructionFiles,
    },
    findings: [],
    humanLines: [
      `Installed ${String(packSkills.length)} Cutwright skills for ${resolvedAgents.agents.join(', ')} (${scope}).`,
      ...(hyperframesVersion === undefined
        ? []
        : [`Added pinned HyperFrames ${hyperframesVersion} skills.`]),
      ...(instructionFiles.length === 0 ? [] : [`Updated ${instructionFiles.join(', ')}.`]),
    ],
  };
}

/**
 * Runs `cutwright skills check`: compares installed skill version ranges with
 * the running CLI and warns when an installed skill excludes this version.
 *
 * Size reason (quality section 1): the per-agent scan, warning finding and
 * summary report share one version range check and one output shape.
 *
 * @param args - Agent and scope flags.
 * @param context - Run context (cwd, home, checkout root).
 * @returns The check outcome with warning findings for mismatches.
 */
export function skillsCheckCommand(
  args: SkillCommandArgs,
  context: CommandContext,
): CommandOutcome {
  const command = 'skills check';
  const resolvedAgents = resolveAgents(args.agent, command);
  if ('findings' in resolvedAgents) {
    return { command, findings: resolvedAgents.findings };
  }
  const resolvedScope = resolveScope(args.scope, command);
  if ('findings' in resolvedScope) {
    return { command, findings: resolvedScope.findings };
  }
  const cliVersion = readCliVersion(context);
  const packSkills = readPackSkills(context);
  const findings: Finding[] = [];
  const reports = [];
  for (const agent of resolvedAgents.agents) {
    const target = resolveSkillTarget(agent, resolvedScope.scope, context);
    const installedSkills = [];
    for (const packSkill of packSkills) {
      const skillFile = join(target.skillsDir, packSkill.name, 'SKILL.md');
      if (!existsSync(skillFile)) {
        continue;
      }
      let markdown = '';
      const readFailure = fileIoFailure(() => {
        markdown = readFileSync(skillFile, 'utf8');
      }, `Could not read installed skill ${skillFile}`);
      if (readFailure !== undefined) {
        return { command, findings: [...findings, readFailure] };
      }
      const frontmatter = parseSkillFrontmatter(markdown);
      const versionRange = frontmatter['cutwright-version'] ?? frontmatter.version ?? '';
      const ok = versionRange !== '' && versionSatisfiesRange(cliVersion, versionRange);
      installedSkills.push({ name: packSkill.name, versionRange, ok });
      if (!ok) {
        findings.push(
          finding(SKILL_VERSION_WARNING_CODE, {
            message: `Installed skill ${packSkill.name} for ${agent} has version range '${versionRange || 'none'}', which does not include CLI ${cliVersion}.`,
            hint: `Run cutwright skills install --agent ${agent} --scope ${resolvedScope.scope} to update the installed skills.`,
            location: { file: skillFile, keyPath: 'cutwright-version' },
            data: { agent, skill: packSkill.name, versionRange, cliVersion },
          }),
        );
      }
    }
    reports.push({
      agent,
      directory: target.skillsDir,
      installed: installedSkills.length > 0,
      skills: installedSkills,
    });
  }
  const upToDate = findings.length === 0;
  return {
    command,
    result: { cliVersion, scope: resolvedScope.scope, upToDate, agents: reports },
    findings,
    humanLines: [
      upToDate
        ? `Installed Cutwright skills match CLI ${cliVersion}.`
        : `Installed Cutwright skills differ from CLI ${cliVersion}; run cutwright skills install.`,
    ],
  };
}
