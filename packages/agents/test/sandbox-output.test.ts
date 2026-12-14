import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildAgentJob, createFakeAdapter } from '../src/index.js';
import type { AgentResult, IssueEventInput } from '../src/index.js';
import type { AgentSandbox, EditVersionRecord } from '../src/sandbox/index.js';
import {
  AGENT_STATION_ALLOWED_FILES,
  checkAgentOutput,
  createSandbox,
  isStationAllowedFile,
  listSandboxChangedFiles,
} from '../src/sandbox/index.js';

/** The wrong caption wording the `fix-caption` scenario repairs. */
const OLD_CAPTION_WORDING = 'نسخه‌ی قدیمی';

/**
 * Builds one agent result object for the output check.
 *
 * @param overrides - Result field overrides for the case under test.
 * @returns A valid `changed` result naming `edit.yaml`.
 */
function changedResult(overrides: Partial<AgentResult> = {}): AgentResult {
  return {
    outcome: 'changed',
    changedFiles: ['edit.yaml'],
    summary: 'Changed the caption.',
    reportEvents: [],
    ...overrides,
  };
}

describe('agent sandbox output check (P12.03)', () => {
  let sourceDir: string;
  let sandbox: AgentSandbox;
  let storedVersions: EditVersionRecord[];
  let issueEvents: IssueEventInput[];
  let lintFindings: Finding[];
  let lintCalls: string[];

  beforeEach(async () => {
    storedVersions = [];
    issueEvents = [];
    lintFindings = [];
    lintCalls = [];
    sourceDir = await mkdtemp(join(tmpdir(), 'cutroom-output-source-'));
    await writeFile(
      join(sourceDir, 'edit.yaml'),
      `version: 1\ntitle: Demo\ncaptions:\n  overrides:\n    L01: ${OLD_CAPTION_WORDING}\n`,
      'utf8',
    );
    await writeFile(join(sourceDir, 'script.yaml'), 'lines:\n  - L01\n', 'utf8');
    sandbox = await createSandbox({
      sourceEditDir: sourceDir,
      contents: {
        skillText: '# Captions skill\n',
        playbookText: '# Playbook: captions\n',
        presetText: 'format: reel\n',
        examples: [],
        stills: [],
        notes: [],
        findings: [],
      },
    });
  });

  afterEach(async () => {
    await rm(sandbox.dir, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
  });

  /**
   * Runs the output check with recording lint, store and issue ports.
   *
   * @param result - Agent result to check.
   * @returns The check verdict.
   */
  async function runCheck(result: AgentResult) {
    return checkAgentOutput({
      sandbox,
      result,
      station: 'captions',
      runId: 'run-1',
      editId: 'edit-1',
      lintSandbox: (sandboxDir: string) => {
        lintCalls.push(sandboxDir);
        return Promise.resolve(lintFindings);
      },
      storeEditVersion: (record: EditVersionRecord) => {
        storedVersions.push(record);
        return Promise.resolve('version-1');
      },
      recordIssueEvent: (event: IssueEventInput) => {
        issueEvents.push(event);
        return Promise.resolve();
      },
    });
  }

  it('pins the station allowed file list from architecture section 14', () => {
    expect(AGENT_STATION_ALLOWED_FILES).toEqual([
      'edit.yaml',
      'script.yaml',
      'edit/choices.json',
      'edit/segments.yaml',
    ]);
    expect(isStationAllowedFile('edit.yaml')).toBe(true);
    expect(isStationAllowedFile('edit/choices.json')).toBe(true);
    expect(isStationAllowedFile('refs/guide.md')).toBe(false);
    expect(isStationAllowedFile('../edit.yaml')).toBe(false);
  });

  it('accepts a scripted allowed change, lints it and stores it as an agent version', async () => {
    const job = buildAgentJob({
      id: 'job-1',
      role: 'station',
      station: 'captions',
      sandboxDir: sandbox.dir,
      bundle: sandbox.bundle,
      model: 'fake-model',
      account: 'fake',
      maxSeconds: 60,
    });
    const adapter = createFakeAdapter({ scenario: 'fix-caption' });
    const result = await adapter.run(job, new AbortController().signal);
    const verdict = await runCheck(result);
    expect(verdict).toEqual({
      status: 'accepted',
      changedFiles: ['edit.yaml'],
      versionId: 'version-1',
      lintFindings: [],
    });
    expect(lintCalls).toEqual([sandbox.dir]);
    expect(storedVersions).toHaveLength(1);
    const stored = storedVersions[0];
    expect(stored?.editId).toBe('edit-1');
    expect(stored?.parentVersionId).toBeNull();
    expect(stored?.author).toBe('agent:run-1');
    expect(stored?.reason).toBe('Fixed the caption wording for segment L01.');
    expect(stored?.spec).toMatchObject({ title: 'Demo' });
    expect(stored?.script).toEqual({ lines: ['L01'] });
    // No choices or segments file exists in this source edit, so the
    // record carries null for both rather than dropping the fields.
    expect(stored?.choices).toBeNull();
    expect(stored?.segments).toBeNull();
    const editBytes = await readFile(join(sandbox.dir, 'edit.yaml'));
    expect(stored?.specSha256).toBe(createHash('sha256').update(editBytes).digest('hex'));
    expect(issueEvents).toEqual([]);
  });

  it('stores a choices-only change with the new choices contents', async () => {
    await mkdir(join(sandbox.dir, 'edit'), { recursive: true });
    await writeFile(join(sandbox.dir, 'edit', 'choices.json'), '{"L01":"take-2"}\n', 'utf8');
    const verdict = await runCheck(changedResult({ changedFiles: ['edit/choices.json'] }));
    expect(verdict).toMatchObject({
      status: 'accepted',
      changedFiles: ['edit/choices.json'],
      versionId: 'version-1',
    });
    expect(storedVersions).toHaveLength(1);
    expect(storedVersions[0]?.choices).toEqual({ L01: 'take-2' });
    expect(storedVersions[0]?.segments).toBeNull();
    expect(storedVersions[0]?.spec).toMatchObject({ title: 'Demo' });
  });

  it('stores a segments-only change with the new segments contents', async () => {
    await mkdir(join(sandbox.dir, 'edit'), { recursive: true });
    await writeFile(
      join(sandbox.dir, 'edit', 'segments.yaml'),
      '- id: L01\n  source: A\n  in: 0\n  out: 1.5\n',
      'utf8',
    );
    const verdict = await runCheck(changedResult({ changedFiles: ['edit/segments.yaml'] }));
    expect(verdict).toMatchObject({
      status: 'accepted',
      changedFiles: ['edit/segments.yaml'],
      versionId: 'version-1',
    });
    expect(storedVersions).toHaveLength(1);
    expect(storedVersions[0]?.segments).toEqual([{ id: 'L01', source: 'A', in: 0, out: 1.5 }]);
    expect(storedVersions[0]?.choices).toBeNull();
    expect(storedVersions[0]?.spec).toMatchObject({ title: 'Demo' });
  });

  it('reports invalid choices JSON as a lint failure instead of storing it', async () => {
    await mkdir(join(sandbox.dir, 'edit'), { recursive: true });
    await writeFile(join(sandbox.dir, 'edit', 'choices.json'), 'not json\n', 'utf8');
    const verdict = await runCheck(changedResult({ changedFiles: ['edit/choices.json'] }));
    expect(verdict.status).toBe('lint-failed');
    if (verdict.status !== 'lint-failed') {
      throw new Error('expected a lint-failed verdict');
    }
    expect(verdict.findings.map((item) => item.code)).toContain('CR-E1105');
    expect(storedVersions).toEqual([]);
  });

  it('rejects a scripted agent writing outside its station files', async () => {
    const job = buildAgentJob({
      id: 'job-1',
      role: 'station',
      station: 'captions',
      sandboxDir: sandbox.dir,
      bundle: sandbox.bundle,
      model: 'fake-model',
      account: 'fake',
      maxSeconds: 60,
    });
    const adapter = createFakeAdapter({ scenario: 'write-outside-station' });
    const result = await adapter.run(job, new AbortController().signal);
    expect(result.outcome).toBe('changed');
    const verdict = await runCheck(result);
    expect(verdict.status).toBe('rejected');
    if (verdict.status !== 'rejected') {
      throw new Error('expected a rejection verdict');
    }
    expect(verdict.finding.code).toBe('CR-E9301');
    expect(verdict.offendingFiles).toEqual(['refs/evil.yaml']);
    expect(verdict.issueEvent).toMatchObject({
      kind: 'wrong',
      code: 'CR-E9301',
      data: { station: 'captions', runId: 'run-1', files: ['refs/evil.yaml'] },
    });
    expect(issueEvents).toEqual([verdict.issueEvent]);
    expect(lintCalls).toEqual([]);
    expect(storedVersions).toEqual([]);
  });

  it('rejects an unreported write outside the allowed files', async () => {
    await mkdir(join(sandbox.dir, 'refs'), { recursive: true });
    await writeFile(join(sandbox.dir, 'refs', 'evil.yaml'), 'evil: true\n', 'utf8');
    await writeFile(join(sandbox.dir, 'edit.yaml'), 'version: 1\ntitle: Demo\n', 'utf8');
    const verdict = await runCheck(changedResult());
    expect(verdict.status).toBe('rejected');
    if (verdict.status !== 'rejected') {
      throw new Error('expected a rejection verdict');
    }
    expect(verdict.offendingFiles).toEqual(['refs/evil.yaml']);
    expect(storedVersions).toEqual([]);
  });

  it('rejects a symlink in the sandbox even at an allowed path', async () => {
    const outsideFile = join(sourceDir, 'outside.yaml');
    await writeFile(outsideFile, 'title: Outside\n', 'utf8');
    await symlink(outsideFile, join(sandbox.dir, 'link.yaml'));
    const verdict = await runCheck(changedResult({ changedFiles: ['link.yaml'] }));
    expect(verdict.status).toBe('rejected');
    if (verdict.status !== 'rejected') {
      throw new Error('expected a rejection verdict');
    }
    expect(verdict.offendingFiles).toContain('link.yaml');
  });

  it('accepts an unreported allowed change and stores the sandbox truth', async () => {
    await writeFile(join(sandbox.dir, 'edit.yaml'), 'version: 1\ntitle: Demo\n', 'utf8');
    await writeFile(join(sandbox.dir, 'script.yaml'), 'lines:\n  - L02\n', 'utf8');
    const verdict = await runCheck(changedResult());
    expect(verdict).toMatchObject({
      status: 'accepted',
      changedFiles: ['edit.yaml', 'script.yaml'],
      versionId: 'version-1',
    });
    expect(storedVersions[0]?.script).toEqual({ lines: ['L02'] });
  });

  it('counts a deleted allowed file as a change and stores a null script', async () => {
    await writeFile(join(sandbox.dir, 'edit.yaml'), 'version: 1\ntitle: Demo\n', 'utf8');
    await rm(join(sandbox.dir, 'script.yaml'));
    const verdict = await runCheck(changedResult());
    expect(verdict).toMatchObject({
      status: 'accepted',
      changedFiles: ['edit.yaml', 'script.yaml'],
    });
    expect(storedVersions[0]?.script).toBeNull();
  });

  it('fails the lint step on error findings and stores nothing', async () => {
    lintFindings = [finding('CR-E1101', { message: 'Unknown key.', hint: 'Remove it.' })];
    await writeFile(join(sandbox.dir, 'edit.yaml'), 'version: 1\ntitle: Demo\n', 'utf8');
    const verdict = await runCheck(changedResult());
    expect(verdict.status).toBe('lint-failed');
    if (verdict.status !== 'lint-failed') {
      throw new Error('expected a lint-failed verdict');
    }
    expect(verdict.findings.map((item) => item.code)).toEqual(['CR-E1101']);
    expect(storedVersions).toEqual([]);
  });

  it('accepts warning lint findings and still stores the version', async () => {
    lintFindings = [finding('CR-W2103', { message: 'A caption is long.', hint: 'Split it.' })];
    await writeFile(join(sandbox.dir, 'edit.yaml'), 'version: 1\ntitle: Demo\n', 'utf8');
    const verdict = await runCheck(changedResult());
    expect(verdict.status).toBe('accepted');
    if (verdict.status !== 'accepted') {
      throw new Error('expected an accepted verdict');
    }
    expect(verdict.lintFindings.map((item) => item.code)).toEqual(['CR-W2103']);
    expect(storedVersions).toHaveLength(1);
  });

  it('reports invalid edit YAML as a lint failure instead of storing it', async () => {
    await writeFile(join(sandbox.dir, 'edit.yaml'), 'version: [1,\n', 'utf8');
    const verdict = await runCheck(changedResult());
    expect(verdict.status).toBe('lint-failed');
    if (verdict.status !== 'lint-failed') {
      throw new Error('expected a lint-failed verdict');
    }
    expect(verdict.findings.map((item) => item.code)).toContain('CR-E1105');
    expect(storedVersions).toEqual([]);
  });

  it('reports a non-object edit spec as a lint failure', async () => {
    await writeFile(join(sandbox.dir, 'edit.yaml'), '- one\n- two\n', 'utf8');
    const verdict = await runCheck(changedResult());
    expect(verdict.status).toBe('lint-failed');
    if (verdict.status !== 'lint-failed') {
      throw new Error('expected a lint-failed verdict');
    }
    expect(verdict.findings.map((item) => item.code)).toContain('CR-E1102');
    expect(storedVersions).toEqual([]);
  });

  it('accepts a no-change result without linting or storing', async () => {
    const verdict = await runCheck(
      changedResult({ outcome: 'no-change', changedFiles: [], summary: 'Nothing to do.' }),
    );
    expect(verdict).toEqual({ status: 'accepted', changedFiles: [], lintFindings: [] });
    expect(lintCalls).toEqual([]);
    expect(storedVersions).toEqual([]);
  });

  it('lists modified, new and deleted files against the snapshot, ignoring the bundle folder and symlinks', async () => {
    await writeFile(join(sandbox.dir, 'edit.yaml'), 'version: 1\ntitle: Demo\n', 'utf8');
    await mkdir(join(sandbox.dir, 'refs'), { recursive: true });
    await writeFile(join(sandbox.dir, 'refs', 'new.yaml'), 'new: true\n', 'utf8');
    await rm(join(sandbox.dir, 'script.yaml'));
    // Bundle edits are the agent's reads, not edit changes, and a
    // symlink is reported by the output check, never listed here.
    await writeFile(join(sandbox.dir, '.bundle', 'skill.md'), 'tampered\n', 'utf8');
    await symlink(join(sourceDir, 'edit.yaml'), join(sandbox.dir, 'link.yaml'));
    await expect(listSandboxChangedFiles(sandbox)).resolves.toEqual([
      'edit.yaml',
      'refs/new.yaml',
      'script.yaml',
    ]);
  });

  it('reports a deleted edit spec as a lint failure instead of storing it', async () => {
    await rm(join(sandbox.dir, 'edit.yaml'));
    const verdict = await runCheck(changedResult());
    expect(verdict.status).toBe('lint-failed');
    if (verdict.status !== 'lint-failed') {
      throw new Error('expected a lint-failed verdict');
    }
    expect(verdict.findings.map((item) => item.code)).toContain('CR-E1103');
    expect(storedVersions).toEqual([]);
  });

  it('refuses an output check with no run id or edit id', async () => {
    await expect(
      checkAgentOutput({
        sandbox,
        result: changedResult(),
        station: 'captions',
        runId: '',
        editId: 'edit-1',
        lintSandbox: () => Promise.resolve([]),
        storeEditVersion: () => Promise.resolve('version-1'),
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1104' } });
    await expect(
      checkAgentOutput({
        sandbox,
        result: changedResult(),
        station: 'captions',
        runId: 'run-1',
        editId: '  ',
        lintSandbox: () => Promise.resolve([]),
        storeEditVersion: () => Promise.resolve('version-1'),
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1104' } });
  });

  it('rejects a removed sandbox folder with CR-E1104 instead of a raw filesystem error', async () => {
    await rm(sandbox.dir, { recursive: true, force: true });
    await expect(runCheck(changedResult())).rejects.toMatchObject({
      finding: { code: 'CR-E1104' },
    });
    expect(storedVersions).toEqual([]);
  });

  it('passes a failed agent result through without linting or storing', async () => {
    const verdict = await runCheck(
      changedResult({ outcome: 'failed', changedFiles: [], summary: 'The agent failed.' }),
    );
    expect(verdict).toEqual({ status: 'agent-failed', summary: 'The agent failed.' });
    expect(lintCalls).toEqual([]);
    expect(storedVersions).toEqual([]);
  });
});
