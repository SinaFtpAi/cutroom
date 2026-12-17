import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runCli } from '../src/index.js';

import {
  asArray,
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  removeTempDir,
  repoRoot,
  resultRecord,
  writeTextFile,
} from './support.js';

/** Temporary roots created by each test. */
const tempDirs: string[] = [];

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    removeTempDir(directory);
  }
});

/**
 * Creates a VersionService datastore path inside one scratch folder.
 *
 * @param root - Scratch folder to hold the datastore file.
 * @returns The datastore path and the CLI environment naming it.
 */
function dataFileEnv(root: string): { dataFile: string; env: Record<string, string> } {
  const dataFile = join(root, 'datastore.json');
  return { dataFile, env: { CUTWRIGHT_DATA_FILE: dataFile } };
}

/**
 * Writes a valid one-format import fixture below a root folder.
 *
 * @param root - Folder holding `formats/fixture/reel/`.
 */
function writeValidFixture(root: string): void {
  const folder = join(root, 'formats', 'fixture', 'reel');
  writeTextFile(join(folder, 'preset.yaml'), 'version: 1\ncreator:\n  id: fixture\n');
  const stations = ['script', 'takes', 'rough-cut', 'look', 'captions', 'graphics-sound', 'final'];
  const sections = stations
    .map((station) => `## ${station}\n\n- Follow the ${station} rule. (source: fixture notes)\n`)
    .join('\n');
  const rubric = stations
    .map((station) => `### ${station}\n\n- Judge the ${station} work. (source: fixture notes)\n`)
    .join('\n');
  const withRubric = `${sections}\n## rubric\n\n${rubric}`;
  writeTextFile(join(folder, 'playbook.md'), `# Fixture playbook\n\n${withRubric}`);
}

describe('cutwright import --formats (P11.14)', () => {
  it('imports the demo formats once, then reports every format unchanged', async () => {
    const root = makeTempDir('cutwright-cli-import-');
    tempDirs.push(root);
    const { env } = dataFileEnv(root);
    const demoDir = join(repoRoot, 'demo');

    const first = captureCli({ cwd: root, env });
    const firstExit = await runCli(['import', '--formats', demoDir, '--json'], first.io);
    expect(firstExit, first.stdoutText()).toBe(0);
    const firstResult = resultRecord(parseEnvelopeJson(first.stdoutText()));
    expect(firstResult.created).toBe(6);
    expect(firstResult.creators).toEqual(['demo-en', 'demo-fa']);

    const second = captureCli({ cwd: root, env });
    const secondExit = await runCli(['import', '--formats', demoDir, '--json'], second.io);
    expect(secondExit, second.stdoutText()).toBe(0);
    const secondResult = resultRecord(parseEnvelopeJson(second.stdoutText()));
    expect(secondResult.created).toBe(0);
    expect(secondResult.unchanged).toBe(6);
  });

  it('dry run prints the plan and writes nothing', async () => {
    const root = makeTempDir('cutwright-cli-import-dry-');
    tempDirs.push(root);
    writeValidFixture(root);
    const { env } = dataFileEnv(root);

    const dry = captureCli({ cwd: root, env });
    const dryExit = await runCli(['import', '--formats', root, '--dry-run', '--json'], dry.io);
    expect(dryExit, dry.stdoutText()).toBe(0);
    const dryResult = resultRecord(parseEnvelopeJson(dry.stdoutText()));
    expect(dryResult.dryRun).toBe(true);
    expect(dryResult.created).toBe(1);

    const real = captureCli({ cwd: root, env });
    const realExit = await runCli(['import', '--formats', root, '--json'], real.io);
    expect(realExit, real.stdoutText()).toBe(0);
    const realResult = resultRecord(parseEnvelopeJson(real.stdoutText()));
    expect(realResult.created).toBe(1);
  });

  it('refuses a broken playbook with a shape finding and exit code 1', async () => {
    const root = makeTempDir('cutwright-cli-import-broken-');
    tempDirs.push(root);
    const folder = join(root, 'formats', 'fixture', 'reel');
    writeTextFile(join(folder, 'preset.yaml'), 'version: 1\ncreator:\n  id: fixture\n');
    writeTextFile(
      join(folder, 'playbook.md'),
      '# Fixture\n\n## script\n\n- Only one rule. (source: notes)\n',
    );
    const { env } = dataFileEnv(root);

    const capture = captureCli({ cwd: root, env });
    const exit = await runCli(['import', '--formats', root, '--json'], capture.io);
    expect(exit).toBe(1);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    const findings = asArray(envelope.findings, 'envelope findings');
    expect(findings.some((finding) => JSON.stringify(finding).includes('CR-E9638'))).toBe(true);
  });

  it('reports a usage finding when --formats is missing', async () => {
    const root = makeTempDir('cutwright-cli-import-usage-');
    tempDirs.push(root);
    const { env } = dataFileEnv(root);

    const capture = captureCli({ cwd: root, env });
    const exit = await runCli(['import', '--json'], capture.io);
    expect(exit).toBe(2);
    const envelope = parseEnvelopeJson(capture.stdoutText());
    const findings = asArray(envelope.findings, 'envelope findings');
    expect(findings.some((finding) => JSON.stringify(finding).includes('CR-E8001'))).toBe(true);
  });
});
