import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Regression tests for task P11.21 skill documentation: the blocks,
 * reference and factory skills must state the real command, code and
 * schema behaviour their readers act on, so a worker following them
 * does not call the wrong command or expect the wrong finding code.
 */

/** Repository root, derived from this test file location (`scripts/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * Reads one repository file as UTF-8 text.
 *
 * @param relativePath - Path under the repository root.
 * @returns The file text.
 */
function readRepoFile(relativePath: string): string {
  return readFileSync(join(repoRoot, relativePath), 'utf8');
}

describe('P11.21 skill documentation regressions', () => {
  it('attributes CR-E7006 and CR-E7007 to the credits node, not cutwright qa', () => {
    const referenceSkill = readRepoFile('skills/cutwright-reference/SKILL.md');
    const brollRights = readRepoFile('skills/cutwright-reference/references/broll-rights.md');

    expect(referenceSkill).toContain("The `credits` node's asset-source check");
    expect(referenceSkill).toContain('`cutwright qa` runs export QA only');
    expect(referenceSkill).not.toContain('Export QA fails a missing source record');
    expect(referenceSkill).not.toContain('report no source or licence errors');

    expect(brollRights).toContain("The `credits` node's asset-source check");
    expect(brollRights).toContain('the `credits` node check reports no `CR-E7006` or `CR-E7007`');
    expect(brollRights).not.toContain('Export QA checks every non-footage asset');
    expect(brollRights).not.toContain('QA reports no `CR-E7006`');
  });

  it('separates the missing labels path code from the measure failure code', () => {
    const pacingStudy = readRepoFile('skills/cutwright-reference/references/pacing-study.md');
    const referenceSkill = readRepoFile('skills/cutwright-reference/SKILL.md');

    expect(pacingStudy).toContain('A missing video or labels path is `CR-E8002`');
    expect(pacingStudy).toContain(
      'A bad or unreadable video, malformed labels or failed ffmpeg run is `CR-E2141`',
    );
    expect(pacingStudy).not.toContain('missing labels file, malformed labels');

    expect(referenceSkill).toContain(
      '`CR-E2141` measure failed (bad or unreadable video, malformed labels or ffmpeg)',
    );
    expect(referenceSkill).toContain('`CR-E8002` missing path (video or labels file');
    expect(referenceSkill).not.toContain('`CR-E2141` measure failed (video, labels or ffmpeg)');
  });

  it('keeps HDR out of the parity suite guarantee', () => {
    const contract = readRepoFile('skills/cutwright-blocks/references/hyperframes-contract.md');
    const parityLedger = readRepoFile('plan/parity.md');

    expect(contract).not.toContain('motion blur, HDR, MP4/MOV/WebM/PNG');
    expect(contract).toContain('HDR passthrough follows the export preset');
    expect(contract).toContain('is not a suite row');

    const hdrRow = parityLedger.split('\n').find((line) => line.startsWith('| HDR ('));
    expect(hdrRow).toBeDefined();
    expect(hdrRow).not.toContain('| suite |');
  });

  it('describes station note fields and station reopen instead of status names', () => {
    const workflow = readRepoFile('skills/cutwright-factory/references/operator-workflow.md');

    expect(workflow).not.toContain('Note statuses are `open`, `resolved` and `reopened`');
    expect(workflow).toContain('A station note has no status field');
    expect(workflow).toContain('`resolvedByVersionId` is null while the note is open');
    expect(workflow).toContain('Adding a note to an approved station reopens that station');
    expect(workflow).toContain('The `open`, `resolved` and `reopened` statuses belong to QA');
  });

  it('gives the exact pinned HyperFrames invocation for unwrapped block commands', () => {
    const blocksSkill = readRepoFile('skills/cutwright-blocks/SKILL.md');
    const capabilities = readRepoFile('skills/cutwright-blocks/references/capabilities.md');
    const pinnedForm = '`pnpm --filter @cutwright/render exec hyperframes <command> ...`';

    expect(blocksSkill).toContain(pinnedForm);
    expect(blocksSkill).not.toContain('Run HyperFrames only through Cutwright commands, never');
    expect(capabilities).toContain(pinnedForm);
    for (const command of ['measure', 'diff', 'compare', 'audio']) {
      expect(capabilities).toContain(`pnpm --filter @cutwright/render exec hyperframes ${command}`);
    }
  });
});
