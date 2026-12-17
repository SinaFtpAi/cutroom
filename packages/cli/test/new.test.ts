import { chmodSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runCli } from '../src/index.js';
import {
  makeTempDir,
  parseEnvelopeJson,
  pathExists,
  readTextFile,
  removeTempDir,
  resultRecord,
  writeTextFile,
} from './support.js';

/**
 * The `new` command (task P3.09): scaffolds an edit folder whose
 * `edit.yaml` passes `lint`, creating the creator preset from the
 * template when the workspace does not have one yet.
 */

/** Scratch workspace folder for one test. */
let workspaceDir = '';

beforeEach(() => {
  workspaceDir = makeTempDir('cutwright-new-');
  writeTextFile(
    join(workspaceDir, 'cutwright.workspace.yaml'),
    [
      'version: 1',
      'name: new-fixture',
      'creators:',
      '  - demo',
      'paths:',
      '  presets: presets',
      '  blocks: blocks',
      '',
    ].join('\n'),
  );
});

afterEach(() => {
  chmodSync(workspaceDir, 0o700);
  removeTempDir(workspaceDir);
});

/**
 * Runs the CLI in the scratch workspace and parses the envelope.
 *
 * @param args - Arguments after `cutwright`.
 * @returns The exit code and parsed envelope.
 */
async function runNew(args: readonly string[]): Promise<{ exitCode: number; stdout: string }> {
  let stdout = '';
  const exitCode = await runCli(args, {
    writeOut: (text: string): void => {
      stdout += text;
    },
    writeErr: (): void => undefined,
    cwd: workspaceDir,
    env: {},
    isTTY: false,
  });
  return { exitCode, stdout };
}

describe('cutwright new (P3.09)', () => {
  it('creates a story edit that passes lint, with its creator preset', async () => {
    const { exitCode, stdout } = await runNew(['new', '--json', 'story', 'demo', 'first-story']);
    expect(exitCode).toBe(0);
    const result = resultRecord(parseEnvelopeJson(stdout));
    expect(result.preset).toBe('demo/story');
    expect(result.presetCreated).toBe(true);
    const editDir = join(workspaceDir, 'creators/demo/stories/first-story');
    expect(result.editDir).toBe(editDir);
    expect(readTextFile(join(editDir, 'edit.yaml'))).toContain("preset: 'demo/story'");
    expect(readTextFile(join(editDir, 'edit.yaml'))).toContain("kind: 'story'");
    expect(readTextFile(join(editDir, 'script.yaml'))).toContain('-');
    expect(pathExists(join(editDir, 'footage'))).toBe(true);
    expect(pathExists(join(editDir, 'renders'))).toBe(true);
    expect(readTextFile(join(workspaceDir, 'presets/demo/story.yaml'))).toContain(
      'extends: base/story',
    );

    const lint = await runNew(['lint', '--json', editDir]);
    expect(lint.exitCode).toBe(0);
  });

  it('creates a reel edit reusing an existing creator preset', async () => {
    writeTextFile(
      join(workspaceDir, 'presets/demo/reel.yaml'),
      ['version: 1', 'extends: base/reel', 'creator:', '  id: demo', ''].join('\n'),
    );
    const { exitCode, stdout } = await runNew(['new', '--json', 'reel', 'demo', 'my-reel']);
    expect(exitCode).toBe(0);
    const result = resultRecord(parseEnvelopeJson(stdout));
    expect(result.presetCreated).toBe(false);
    expect(result.editDir).toBe(join(workspaceDir, 'creators/demo/reels/my-reel'));
    expect(readTextFile(join(workspaceDir, 'presets/demo/reel.yaml'))).toContain(
      'extends: base/reel',
    );
  });

  it('refuses to overwrite an existing edit folder', async () => {
    const first = await runNew(['new', '--json', 'story', 'demo', 'first-story']);
    expect(first.exitCode).toBe(0);
    const second = await runNew(['new', '--json', 'story', 'demo', 'first-story']);
    expect(second.exitCode).toBe(1);
    expect(parseEnvelopeJson(second.stdout).findings[0]?.code).toBe('CR-E8003');
  });

  it('refuses an unknown kind with a usage exit', async () => {
    const { exitCode, stdout } = await runNew(['new', '--json', 'movie', 'demo', 'x']);
    expect(exitCode).toBe(2);
    expect(parseEnvelopeJson(stdout).findings[0]?.code).toBe('CR-E8001');
  });

  it('refuses a creator that is not a short id', async () => {
    const { exitCode, stdout } = await runNew(['new', '--json', 'story', 'Demo!', 'ok-slug']);
    expect(exitCode).toBe(2);
    expect(parseEnvelopeJson(stdout).findings[0]?.code).toBe('CR-E8001');
  });

  it('suggests the nearest workspace creator for an unknown creator', async () => {
    const { exitCode, stdout } = await runNew(['new', '--json', 'story', 'demmo', 'ok-slug']);
    expect(exitCode).toBe(1);
    const finding = parseEnvelopeJson(stdout).findings[0];
    expect(finding?.code).toBe('CR-E1104');
    expect(finding?.message).toContain('demmo');
    expect(finding?.hint).toContain("Did you mean 'demo'?");
    expect(finding?.location?.file).toContain('cutwright.workspace.yaml');
    expect(finding?.location?.keyPath).toBe('creators');
  });

  it('allows a valid creator when the workspace declares no creators yet', async () => {
    writeTextFile(
      join(workspaceDir, 'cutwright.workspace.yaml'),
      [
        'version: 1',
        'name: new-fixture',
        'creators: []',
        'paths:',
        '  presets: presets',
        '  blocks: blocks',
        '',
      ].join('\n'),
    );
    const { exitCode, stdout } = await runNew(['new', '--json', 'story', 'fresh', 'first-story']);
    expect(exitCode).toBe(0);
    const result = resultRecord(parseEnvelopeJson(stdout));
    expect(result.creator).toBe('fresh');
    expect(readTextFile(join(workspaceDir, 'presets/fresh/story.yaml'))).toContain('creator:');
  });

  it('refuses to run outside a workspace', async () => {
    const emptyDir = makeTempDir('cutwright-new-empty-');
    try {
      let stdout = '';
      const exitCode = await runCli(['new', '--json', 'story', 'demo', 'orphan'], {
        writeOut: (text: string): void => {
          stdout += text;
        },
        writeErr: (): void => undefined,
        cwd: emptyDir,
        env: {},
        isTTY: false,
      });
      expect(exitCode).toBe(1);
      expect(parseEnvelopeJson(stdout).findings[0]?.code).toBe('CR-E8002');
    } finally {
      removeTempDir(emptyDir);
    }
  });

  it('refuses a slug that is not a folder-safe name', async () => {
    const { exitCode, stdout } = await runNew(['new', '--json', 'story', 'demo', '../escape']);
    expect(exitCode).toBe(2);
    expect(parseEnvelopeJson(stdout).findings[0]?.code).toBe('CR-E8001');
    expect(pathExists(join(workspaceDir, 'escape'))).toBe(false);
  });

  it('leaves no edit folder behind on a write failure, so a retry succeeds', async () => {
    // Fix round, finding 11: the scaffold builds in a temp sibling
    // and renames atomically; a read-only workspace must fail with
    // CR-E8004 and no half-created edit folder for the retry to trip
    // over (CR-E8003).
    const editDir = join(workspaceDir, 'creators/demo/stories/retry-story');
    chmodSync(workspaceDir, 0o500);
    const failed = await runNew(['new', '--json', 'story', 'demo', 'retry-story']);
    expect(failed.exitCode).toBe(1);
    expect(parseEnvelopeJson(failed.stdout).findings[0]?.code).toBe('CR-E8004');
    expect(pathExists(editDir)).toBe(false);

    chmodSync(workspaceDir, 0o700);
    const retried = await runNew(['new', '--json', 'story', 'demo', 'retry-story']);
    expect(retried.exitCode).toBe(0);
    expect(pathExists(join(editDir, 'edit.yaml'))).toBe(true);
  });
});
