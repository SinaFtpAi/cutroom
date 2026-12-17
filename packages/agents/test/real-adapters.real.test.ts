import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAgyAdapter } from '../src/adapters/agy.js';
import { createClaudeAdapter } from '../src/adapters/claude.js';
import { createCodexAdapter } from '../src/adapters/codex.js';
import { createOpencodeAdapter } from '../src/adapters/opencode.js';
import type { AgentAdapter } from '../src/index.js';
import {
  captionJob,
  makeCaptionSandbox,
  NEW_CAPTION_WORDING,
  OLD_CAPTION_WORDING,
  readSandboxFile,
  removeDir,
} from './cli-test-helpers.js';

/**
 * Real adapter smoke jobs (`@real`, task P12.02): each supported CLI
 * edits one caption in a temp sandbox on the build machine. A smoke job
 * runs only when its model env var is set, for example
 * `CUTWRIGHT_REAL_OPENCODE_MODEL=opencode/<model> pnpm test:real`, so a
 * bare `@real` run stays green on machines without CLI sign-ins.
 */

/**
 * The smoke model for one adapter from its env var, when set.
 *
 * @param adapterName - Adapter whose smoke model to read.
 * @returns The model id, or undefined when the smoke job stays skipped.
 */
function smokeModel(adapterName: string): string | undefined {
  const model = process.env[`CUTWRIGHT_REAL_${adapterName.toUpperCase()}_MODEL`];
  return model !== undefined && model.trim() !== '' ? model : undefined;
}

describe('real CLI adapters (@real, P12.02)', () => {
  let sandboxDir: string;

  beforeEach(async () => {
    sandboxDir = await makeCaptionSandbox();
  });

  afterEach(async () => {
    await removeDir(sandboxDir);
  });

  /**
   * Runs one smoke job: the adapter must edit the caption in the sandbox.
   *
   * @param adapter - Real adapter under test.
   * @param model - Model id from the smoke env var.
   */
  async function smokeEdit(adapter: AgentAdapter, model: string): Promise<void> {
    const available = await adapter.available();
    expect(available.ok, available.reason ?? `${adapter.name} unavailable`).toBe(true);
    // The note names the exact replacement wording: without it the agent
    // is free to pick any better wording and the smoke could not assert.
    const job = captionJob(sandboxDir, { model, account: 'main', maxSeconds: 300 });
    job.bundle.notes = [
      {
        id: 'note-1',
        stationId: 'captions',
        authorId: 'person-1',
        scope: 'caption',
        ref: 'L01',
        text: `In edit.yaml, replace the L01 caption wording "${OLD_CAPTION_WORDING}" with "${NEW_CAPTION_WORDING}".`,
        resolvedByVersionId: null,
        createdAt: '2026-12-14T00:00:00+03:30',
      },
    ];
    const result = await adapter.run(job, new AbortController().signal);
    expect(result.outcome, result.summary).toBe('changed');
    expect(result.changedFiles).toContain('edit.yaml');
    await expect(readSandboxFile(sandboxDir, 'edit.yaml')).resolves.toContain(NEW_CAPTION_WORDING);
  }

  const opencodeModel = smokeModel('opencode');
  it.skipIf(opencodeModel === undefined)(
    'opencode edits one caption (@real)',
    async () => {
      if (opencodeModel !== undefined) {
        await smokeEdit(createOpencodeAdapter(), opencodeModel);
      }
    },
    360_000,
  );

  const codexModel = smokeModel('codex');
  it.skipIf(codexModel === undefined)(
    'codex edits one caption (@real)',
    async () => {
      if (codexModel !== undefined) {
        await smokeEdit(createCodexAdapter(), codexModel);
      }
    },
    360_000,
  );

  const claudeModel = smokeModel('claude');
  it.skipIf(claudeModel === undefined)(
    'claude edits one caption (@real)',
    async () => {
      if (claudeModel !== undefined) {
        await smokeEdit(createClaudeAdapter(), claudeModel);
      }
    },
    360_000,
  );

  const agyModel = smokeModel('agy');
  it.skipIf(agyModel === undefined)(
    'agy edits one caption (@real)',
    async () => {
      if (agyModel !== undefined) {
        await smokeEdit(createAgyAdapter(), agyModel);
      }
    },
    360_000,
  );
});
