import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { runCli } from '../src/index.js';

import {
  captureCli,
  parseEnvelopeJson,
  readTextFile,
  removeTempDir,
  resultRecord,
} from './support.js';

/** Scratch root for one test: a fake home and project folder. */
interface SkillInstallFixture {
  root: string;
  home: string;
  project: string;
}

/**
 * Creates a scratch temp home and project folder for skill install tests.
 *
 * @returns The fixture paths.
 */
function createInstallFixture(): SkillInstallFixture {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-skills-cli-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  return { root, home, project };
}

/**
 * Runs one `cutwright skills … --json` command against a scratch home.
 *
 * @param fixture - Scratch fixture.
 * @param args - Arguments after `skills`.
 * @param cwd - Working folder (project folder by default).
 * @returns The exit code and parsed envelope.
 */
async function runSkillsJson(
  fixture: SkillInstallFixture,
  args: readonly string[],
  cwd = fixture.project,
): Promise<{ exitCode: number; envelope: ReturnType<typeof parseEnvelopeJson> }> {
  const captured = captureCli({
    cwd,
    env: { HOME: fixture.home, USERPROFILE: fixture.home },
  });
  const exitCode = await runCli(['skills', ...args, '--json'], captured.io);
  return { exitCode, envelope: parseEnvelopeJson(captured.stdoutText()) };
}

/** User-scope skill directory per agent under a scratch home. */
const USER_TARGETS: Readonly<Record<string, string>> = {
  claude: '.claude/skills',
  codex: '.codex/skills',
  opencode: '.config/opencode/skills',
  cursor: '.cursor/skills',
  agy: '.agents/skills',
};

/** Project-scope skill directory per agent under a scratch project. */
const PROJECT_TARGETS: Readonly<Record<string, string>> = {
  claude: '.claude/skills',
  codex: '.codex/skills',
  opencode: '.opencode/skills',
  cursor: '.cursor/skills',
  agy: '.agents/skills',
};

/**
 * Documented user-scope global instruction file per agent. Cursor has no
 * global AGENTS.md file and reads its user rule pointer instead.
 */
const USER_INSTRUCTION_FILES: Readonly<Record<string, string>> = {
  claude: '.claude/CLAUDE.md',
  codex: '.codex/AGENTS.md',
  opencode: '.config/opencode/AGENTS.md',
  agy: '.gemini/AGENTS.md',
};

/** Whether the Codex CLI is installed for its headless skill listing check. */
const codexAvailable =
  spawnSync('codex', ['--version'], { encoding: 'utf8', timeout: 10_000 }).status === 0;

/**
 * Asks the Codex CLI to list the skills it sees from a scratch home. This is
 * the CLI's own discovery path rather than the installer's path map.
 *
 * @param fixture - Scratch fixture with a temp home and project.
 * @returns Raw prompt-input JSON containing the model-visible skill list.
 */
function listCodexSkills(fixture: SkillInstallFixture): string {
  // Codex requires its isolated home folder to exist before the probe runs.
  mkdirSync(join(fixture.home, '.codex'), { recursive: true });
  const result = spawnSync('codex', ['debug', 'prompt-input', 'list skills'], {
    cwd: fixture.project,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: fixture.home,
      USERPROFILE: fixture.home,
      CODEX_HOME: join(fixture.home, '.codex'),
    },
    timeout: 30_000,
  });
  if (result.status !== 0) {
    const detail =
      result.error?.message ?? (result.stderr === '' ? 'unknown error' : result.stderr);
    throw new Error(`codex skill listing failed: ${detail}`);
  }
  return result.stdout;
}

describe('cutwright skills commands (P11.20)', () => {
  it('lists every skill in the pack with its version range', async () => {
    const fixture = createInstallFixture();
    try {
      const { exitCode, envelope } = await runSkillsJson(fixture, ['list']);
      expect(exitCode).toBe(0);
      expect(envelope.ok).toBe(true);
      const result = resultRecord(envelope);
      const skills = result.skills;
      if (!Array.isArray(skills)) {
        throw new Error('skills list result must carry skills');
      }
      expect(skills.length).toBeGreaterThanOrEqual(22);
      const names = skills.map((item) => (item as { name: string }).name);
      expect(names).toContain('cutwright');
      expect(names).toContain('cutwright-debug');
      const cutwright = skills.find((item) => (item as { name: string }).name === 'cutwright') as
        { versionRange?: string } | undefined;
      expect(cutwright?.versionRange).toBe('>=0.1.0');
    } finally {
      removeTempDir(fixture.root);
    }
  });

  it('installs the pack for every agent at project scope and writes one AGENTS.md block', async () => {
    const fixture = createInstallFixture();
    try {
      const first = await runSkillsJson(fixture, [
        'install',
        '--agent',
        'all',
        '--scope',
        'project',
      ]);
      expect(first.exitCode).toBe(0);
      expect(first.envelope.findings).toEqual([]);
      for (const [agent, directory] of Object.entries(PROJECT_TARGETS)) {
        const skillFile = join(fixture.project, directory, 'cutwright', 'SKILL.md');
        expect(existsSync(skillFile), `${agent} installed skill`).toBe(true);
        expect(readTextFile(skillFile)).toContain('name: cutwright');
      }
      expect(existsSync(join(fixture.project, '.cursor', 'rules', 'cutwright-skills.mdc'))).toBe(
        true,
      );
      const agentsFile = join(fixture.project, 'AGENTS.md');
      expect(existsSync(agentsFile)).toBe(true);
      const firstText = readTextFile(agentsFile);
      expect(firstText).toContain('<!-- BEGIN cutwright skills -->');
      expect(firstText).toContain('<!-- END cutwright skills -->');
      expect(firstText).toContain('cutwright');

      const second = await runSkillsJson(fixture, [
        'install',
        '--agent',
        'all',
        '--scope',
        'project',
      ]);
      expect(second.exitCode).toBe(0);
      const secondText = readTextFile(agentsFile);
      expect(secondText).toBe(firstText);
    } finally {
      removeTempDir(fixture.root);
    }
  });

  it('installs the pack for every agent at user scope under a temp home', async () => {
    const fixture = createInstallFixture();
    try {
      for (const agent of Object.keys(USER_TARGETS)) {
        const result = await runSkillsJson(fixture, [
          'install',
          '--agent',
          agent,
          '--scope',
          'user',
        ]);
        expect(result.exitCode, agent).toBe(0);
        const target = USER_TARGETS[agent];
        if (target === undefined) {
          throw new Error(`missing expected target for ${agent}`);
        }
        const skillFile = join(fixture.home, target, 'cutwright', 'SKILL.md');
        expect(existsSync(skillFile), `${agent} user skill`).toBe(true);
        expect(readTextFile(skillFile)).toContain('name: cutwright');
      }
      expect(existsSync(join(fixture.home, '.cursor', 'rules', 'cutwright-skills.mdc'))).toBe(true);
      for (const [agent, instructionFile] of Object.entries(USER_INSTRUCTION_FILES)) {
        const instructionPath = join(fixture.home, instructionFile);
        expect(existsSync(instructionPath), `${agent} global instruction file`).toBe(true);
        expect(readTextFile(instructionPath), `${agent} instruction block`).toContain(
          '<!-- BEGIN cutwright skills -->',
        );
      }
      expect(existsSync(join(fixture.home, 'AGENTS.md'))).toBe(false);
    } finally {
      removeTempDir(fixture.root);
    }
  });

  it('adds the official HyperFrames skills from the pinned package with --with-hyperframes', async () => {
    const fixture = createInstallFixture();
    try {
      const result = await runSkillsJson(fixture, [
        'install',
        '--agent',
        'claude',
        '--scope',
        'project',
        '--with-hyperframes',
      ]);
      expect(result.exitCode).toBe(0);
      expect(result.envelope.findings).toEqual([]);
      const installed = join(fixture.project, '.claude', 'skills', 'hyperframes', 'SKILL.md');
      expect(existsSync(installed)).toBe(true);
      const resultValue = resultRecord(result.envelope);
      expect(resultValue.hyperframesVersion).toBe('0.10.42');
      expect(resultValue.source).toBe('pinned');
    } finally {
      removeTempDir(fixture.root);
    }
  });

  it('checks installed versions, warns on mismatches and reports unreadable skills as CR-E8004', async () => {
    const fixture = createInstallFixture();
    try {
      const install = await runSkillsJson(fixture, [
        'install',
        '--agent',
        'claude',
        '--scope',
        'user',
      ]);
      expect(install.exitCode).toBe(0);

      const clean = await runSkillsJson(fixture, ['check', '--agent', 'claude', '--scope', 'user']);
      expect(clean.exitCode).toBe(0);
      expect(clean.envelope.findings).toEqual([]);
      expect(resultRecord(clean.envelope).upToDate).toBe(true);

      const skillFile = join(fixture.home, '.claude', 'skills', 'cutwright', 'SKILL.md');
      const original = readFileSync(skillFile, 'utf8');
      writeFileSync(
        skillFile,
        original.replace("cutwright-version: '>=0.1.0'", "cutwright-version: '>=9.0.0'"),
        'utf8',
      );
      const mismatch = await runSkillsJson(fixture, [
        'check',
        '--agent',
        'claude',
        '--scope',
        'user',
      ]);
      expect(mismatch.exitCode).toBe(0);
      const codes = mismatch.envelope.findings.map((item) => item.code);
      expect(codes).toContain('CR-W8401');
      expect(resultRecord(mismatch.envelope).upToDate).toBe(false);

      // Replace the installed skill path with a directory so readFileSync
      // fails with EISDIR for any user, including root in containers.
      rmSync(skillFile);
      mkdirSync(skillFile);
      const unreadable = await runSkillsJson(fixture, [
        'check',
        '--agent',
        'claude',
        '--scope',
        'user',
      ]);
      expect(unreadable.exitCode).toBe(1);
      expect(unreadable.envelope.findings.map((item) => item.code)).toContain('CR-E8004');
      expect(unreadable.envelope.findings[0]?.hint).toContain('permissions');
    } finally {
      removeTempDir(fixture.root);
    }
  });

  it('refuses an unknown agent or scope with a usage finding', async () => {
    const fixture = createInstallFixture();
    try {
      const badAgent = await runSkillsJson(fixture, ['install', '--agent', 'nope']);
      expect(badAgent.exitCode).toBe(2);
      expect(badAgent.envelope.findings.map((item) => item.code)).toEqual(['CR-E8001']);

      const badScope = await runSkillsJson(fixture, ['install', '--scope', 'global']);
      expect(badScope.exitCode).toBe(2);
      expect(badScope.envelope.findings.map((item) => item.code)).toEqual(['CR-E8001']);
    } finally {
      removeTempDir(fixture.root);
    }
  });
});

// Codex is the only installed CLI with a headless skill listing command;
// Claude Code, OpenCode, Cursor and Antigravity list skills only in their
// interactive surfaces, so the path assertions above cover their targets.
describe.skipIf(!codexAvailable)('cutwright skills CLI discovery (P11.20)', () => {
  it('lists the installed pack through the Codex skill listing under a temp home', async () => {
    const fixture = createInstallFixture();
    try {
      const before = listCodexSkills(fixture);
      expect(before).not.toMatch(/- cutwright: \(file: /u);

      const install = await runSkillsJson(fixture, [
        'install',
        '--agent',
        'codex',
        '--scope',
        'user',
      ]);
      expect(install.exitCode).toBe(0);
      expect(install.envelope.findings).toEqual([]);

      const after = listCodexSkills(fixture);
      expect(after).toMatch(/- cutwright: \(file: r\d+\/cutwright\/SKILL\.md\)/u);
    } finally {
      removeTempDir(fixture.root);
    }
  });
});
