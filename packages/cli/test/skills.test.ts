import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
  const root = mkdtempSync(join(tmpdir(), 'cutroom-skills-cli-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  return { root, home, project };
}

/**
 * Runs one `cutroom skills … --json` command against a scratch home.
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

describe('cutroom skills commands (P11.20)', () => {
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
      expect(skills.length).toBeGreaterThanOrEqual(23);
      const names = skills.map((item) => (item as { name: string }).name);
      expect(names).toContain('cutroom');
      expect(names).toContain('cutroom-debug');
      const cutroom = skills.find((item) => (item as { name: string }).name === 'cutroom') as
        | { versionRange?: string }
        | undefined;
      expect(cutroom?.versionRange).toBe('>=0.1.0');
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
        const skillFile = join(fixture.project, directory, 'cutroom', 'SKILL.md');
        expect(existsSync(skillFile), `${agent} installed skill`).toBe(true);
        expect(readTextFile(skillFile)).toContain('name: cutroom');
      }
      expect(existsSync(join(fixture.project, '.cursor', 'rules', 'cutroom-skills.mdc'))).toBe(
        true,
      );
      const agentsFile = join(fixture.project, 'AGENTS.md');
      expect(existsSync(agentsFile)).toBe(true);
      const firstText = readTextFile(agentsFile);
      expect(firstText).toContain('<!-- BEGIN cutroom skills -->');
      expect(firstText).toContain('<!-- END cutroom skills -->');
      expect(firstText).toContain('cutroom');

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
        const skillFile = join(fixture.home, target, 'cutroom', 'SKILL.md');
        expect(existsSync(skillFile), `${agent} user skill`).toBe(true);
        expect(readTextFile(skillFile)).toContain('name: cutroom');
      }
      expect(existsSync(join(fixture.home, '.cursor', 'rules', 'cutroom-skills.mdc'))).toBe(true);
      expect(existsSync(join(fixture.home, 'AGENTS.md'))).toBe(true);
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

  it('checks installed skill versions and warns when a range excludes the CLI version', async () => {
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

      const clean = await runSkillsJson(fixture, [
        'check',
        '--agent',
        'claude',
        '--scope',
        'user',
      ]);
      expect(clean.exitCode).toBe(0);
      expect(clean.envelope.findings).toEqual([]);
      expect(resultRecord(clean.envelope).upToDate).toBe(true);

      const skillFile = join(fixture.home, '.claude', 'skills', 'cutroom', 'SKILL.md');
      const original = readFileSync(skillFile, 'utf8');
      writeFileSync(
        skillFile,
        original.replace("cutroom-version: '>=0.1.0'", "cutroom-version: '>=9.0.0'"),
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
