import { createHash } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { ContentStore } from '@cutwright/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runCli } from '../src/index.js';

import {
  asArray,
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  removeTempDir,
  resultRecord,
  writeWorkspaceFixture,
} from './support.js';

/**
 * Tests for `cutwright cache stats|prune|verify` (task P7.08, feature
 * F-04): the commands expose the workspace content-addressed cache,
 * refuse a destructive prune without `--yes`, parse the size limit,
 * and report corrupt or missing entries as `CR-E4502` findings.
 */

/** Scratch workspace folder for one test. */
let workspaceDir = '';

beforeEach(() => {
  workspaceDir = makeTempDir('cutwright-cache-cli-');
  writeWorkspaceFixture(workspaceDir);
});

afterEach(() => {
  removeTempDir(workspaceDir);
});

/**
 * Builds one valid lowercase hex cache key for a test action entry.
 *
 * @param label - Distinct label hashed into the key.
 * @returns A 64 character lowercase hex key.
 */
function fixtureCacheKey(label: string): string {
  return createHash('sha256').update(label).digest('hex');
}

/**
 * Tests whether one action index file names any of `hashes` in its
 * outputs. Unreadable entries count as false because the reported
 * corrupt action list already covers them.
 *
 * @param actionPath - Absolute path of one index file.
 * @param hashes - Blob hashes that make the action removable.
 * @returns True when the action refers to a hash in the set.
 */
function actionRefersToHash(actionPath: string, hashes: ReadonlySet<string>): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(actionPath, 'utf8'));
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return false;
  }
  const outputs = (parsed as { outputs?: unknown }).outputs;
  if (typeof outputs !== 'object' || outputs === null) {
    return false;
  }
  return Object.values(outputs).some((value) => typeof value === 'string' && hashes.has(value));
}

/**
 * Performs the manual repair promised by the `cache verify` hint:
 * deletes every corrupt blob file under its shard folder and every
 * action index file that is corrupt or refers to a corrupt or missing
 * blob.
 *
 * @param cacheDir - The cache folder from the verify report.
 * @param damage - The three damage lists from the verify result.
 */
function applyVerifyRepairHint(
  cacheDir: string,
  damage: {
    corruptBlobs: readonly string[];
    corruptActions: readonly string[];
    missingBlobs: readonly string[];
  },
): void {
  for (const sha256 of damage.corruptBlobs) {
    rmSync(join(cacheDir, sha256.slice(0, 2), sha256), { force: true });
  }
  const damagedHashes = new Set([...damage.corruptBlobs, ...damage.missingBlobs]);
  const actionPaths = new Set(
    damage.corruptActions.map((key) => join(cacheDir, 'index', `${key}.json`)),
  );
  for (const fileName of readdirSync(join(cacheDir, 'index'))) {
    const actionPath = join(cacheDir, 'index', fileName);
    if (fileName.endsWith('.json') && actionRefersToHash(actionPath, damagedHashes)) {
      actionPaths.add(actionPath);
    }
  }
  for (const actionPath of actionPaths) {
    rmSync(actionPath, { force: true });
  }
}

/**
 * Runs one `cache` subcommand in `--json` mode and returns its exit
 * code, validated envelope and result record.
 *
 * @param args - Arguments after `cache`, without `--json`.
 * @param cwd - Working directory for the command.
 * @returns The exit code, envelope and result record ({} when absent).
 */
async function runCacheJson(
  args: readonly string[],
  cwd: string = workspaceDir,
): Promise<{
  exitCode: number;
  envelope: ReturnType<typeof parseEnvelopeJson>;
  result: Record<string, unknown>;
}> {
  const captured = captureCli({ cwd });
  const exitCode = await runCli(['cache', ...args, '--json'], captured.io);
  const envelope = parseEnvelopeJson(captured.stdoutText());
  const result = envelope.result === undefined ? {} : resultRecord(envelope);
  return { exitCode, envelope, result };
}

describe('cutwright cache (P7.08)', () => {
  it('reports zero counts for a fresh workspace cache and names its folder', async () => {
    const { exitCode, envelope, result } = await runCacheJson(['stats']);
    expect(exitCode).toBe(0);
    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe('cache stats');
    expect(result).toEqual({
      cacheDir: join(workspaceDir, '.cutwright', 'cache'),
      blobs: 0,
      blobBytes: 0,
      actions: 0,
      indexBytes: 0,
      totalBytes: 0,
    });
  });

  it('counts unique blobs, action entries and their bytes, ignoring foreign files', async () => {
    const store = new ContentStore(workspaceDir);
    const firstBlob = await store.putBlob('alpha payload');
    const secondBlob = await store.putBlob('beta payload');
    // Storing existing content twice must not inflate the blob count.
    await store.putBlob('alpha payload');
    const firstKey = fixtureCacheKey('action-one');
    const secondKey = fixtureCacheKey('action-two');
    await store.putAction(firstKey, { out: firstBlob.sha256 });
    await store.putAction(secondKey, { out: secondBlob.sha256 });
    // Foreign files inside the cache folders are not store entries.
    writeFileSync(join(store.cacheDirectory, 'index', 'not-a-key.json'), 'foreign');
    writeFileSync(join(store.cacheDirectory, 'index', '.tmp-foreign'), 'foreign');
    writeFileSync(join(store.cacheDirectory, 'tmp', 'unrelated'), 'foreign');
    const indexBytes =
      statSync(store.actionPath(firstKey)).size + statSync(store.actionPath(secondKey)).size;

    const { exitCode, result } = await runCacheJson(['stats']);
    expect(exitCode).toBe(0);
    expect(result).toEqual({
      cacheDir: store.cacheDirectory,
      blobs: 2,
      blobBytes: firstBlob.bytes + secondBlob.bytes,
      actions: 2,
      indexBytes,
      totalBytes: firstBlob.bytes + secondBlob.bytes + indexBytes,
    });
  });

  it('requires a workspace and accepts an explicit --workspace folder', async () => {
    const outsideDir = makeTempDir('cutwright-cache-outside-');
    try {
      const missing = await runCacheJson(['stats'], outsideDir);
      expect(missing.exitCode).toBe(1);
      expect(missing.envelope.command).toBe('cache stats');
      expect(missing.envelope.findings.map((item) => item.code)).toContain('CR-E8002');

      const captured = captureCli({ cwd: outsideDir });
      const exitCode = await runCli(
        ['cache', 'stats', '--workspace', workspaceDir, '--json'],
        captured.io,
      );
      expect(exitCode).toBe(0);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(resultRecord(envelope).cacheDir).toBe(join(workspaceDir, '.cutwright', 'cache'));
    } finally {
      removeTempDir(outsideDir);
    }
  });

  it('refuses prune without --yes and leaves the cache untouched', async () => {
    const store = new ContentStore(workspaceDir);
    const blob = await store.putBlob('keep me');
    const key = fixtureCacheKey('keep-action');
    await store.putAction(key, { out: blob.sha256 });

    const { exitCode, envelope, result } = await runCacheJson(['prune']);
    expect(exitCode).toBe(2);
    expect(envelope.ok).toBe(false);
    expect(envelope.command).toBe('cache prune');
    expect(envelope.findings[0]?.code).toBe('CR-E8001');
    expect(envelope.findings[0]?.message).toContain('--yes');
    expect(result).toEqual({});
    expect(existsSync(store.actionPath(key))).toBe(true);
    expect(existsSync(store.blobPath(blob.sha256))).toBe(true);
  });

  it('prunes the least recently used action and its unreferenced blob down to the limit', async () => {
    const store = new ContentStore(workspaceDir);
    const olderBlob = await store.putBlob('older-payload');
    const newerBlob = await store.putBlob('newer-payload');
    const olderKey = fixtureCacheKey('older-action');
    const newerKey = fixtureCacheKey('newer-action');
    await store.putAction(olderKey, { out: olderBlob.sha256 });
    await store.putAction(newerKey, { out: newerBlob.sha256 });
    const olderTime = new Date('2020-01-01T00:00:00.000Z');
    const newerTime = new Date('2021-01-01T00:00:00.000Z');
    utimesSync(store.actionPath(olderKey), olderTime, olderTime);
    utimesSync(store.actionPath(newerKey), newerTime, newerTime);

    const { exitCode, envelope, result } = await runCacheJson([
      'prune',
      '--max-size',
      `${String(newerBlob.bytes)}B`,
      '--yes',
    ]);
    expect(exitCode).toBe(0);
    expect(envelope.command).toBe('cache prune');
    expect(result).toEqual({
      cacheDir: store.cacheDirectory,
      maxBytes: newerBlob.bytes,
      removedActions: [olderKey],
      removedBlobs: [olderBlob.sha256],
      bytesFreed: olderBlob.bytes,
      remainingBytes: newerBlob.bytes,
    });
    expect(existsSync(store.actionPath(olderKey))).toBe(false);
    expect(existsSync(store.blobPath(olderBlob.sha256))).toBe(false);
    expect(existsSync(store.actionPath(newerKey))).toBe(true);
    expect(existsSync(store.blobPath(newerBlob.sha256))).toBe(true);
  });

  it('parses size units, accepts zero, and rejects malformed --max-size values', async () => {
    const store = new ContentStore(workspaceDir);
    const blob = await store.putBlob('unit payload');
    const key = fixtureCacheKey('unit-action');
    await store.putAction(key, { out: blob.sha256 });

    const malformed = await runCacheJson(['prune', '--max-size', '20X', '--yes']);
    expect(malformed.exitCode).toBe(2);
    expect(malformed.envelope.command).toBe('cache prune');
    expect(malformed.envelope.findings[0]?.code).toBe('CR-E8001');
    expect(existsSync(store.actionPath(key))).toBe(true);

    const loose = await runCacheJson(['prune', '--max-size', '1K', '--yes']);
    expect(loose.exitCode).toBe(0);
    expect(loose.result.maxBytes).toBe(1024);
    expect(loose.result.removedActions).toEqual([]);
    expect(existsSync(store.actionPath(key))).toBe(true);

    const empty = await runCacheJson(['prune', '--max-size', '0', '--yes']);
    expect(empty.exitCode).toBe(0);
    expect(empty.result.removedActions).toEqual([key]);
    expect(empty.result.removedBlobs).toEqual([blob.sha256]);
    expect(empty.result.remainingBytes).toBe(0);
    expect(existsSync(store.actionPath(key))).toBe(false);
    expect(existsSync(store.blobPath(blob.sha256))).toBe(false);
  });

  it('verifies a clean cache and reports counts without findings', async () => {
    const store = new ContentStore(workspaceDir);
    const blob = await store.putBlob('clean payload');
    const key = fixtureCacheKey('clean-action');
    await store.putAction(key, { out: blob.sha256 });

    const { exitCode, envelope, result } = await runCacheJson(['verify']);
    expect(exitCode).toBe(0);
    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe('cache verify');
    expect(envelope.findings).toEqual([]);
    expect(result).toEqual({
      cacheDir: store.cacheDirectory,
      blobsChecked: 1,
      actionsChecked: 1,
      corruptBlobs: [],
      corruptActions: [],
      missingBlobs: [],
    });
  });

  it('reports corrupt blobs, corrupt actions and missing blobs as CR-E4502', async () => {
    const store = new ContentStore(workspaceDir);
    const corruptBlob = await store.putBlob('corrupt me');
    const corruptKey = fixtureCacheKey('corrupt-blob-action');
    await store.putAction(corruptKey, { out: corruptBlob.sha256 });
    const missingBlob = await store.putBlob('missing me');
    const missingKey = fixtureCacheKey('missing-blob-action');
    await store.putAction(missingKey, { out: missingBlob.sha256 });
    const badIndexKey = fixtureCacheKey('bad-index-action');
    writeFileSync(join(store.cacheDirectory, 'index', `${badIndexKey}.json`), '{not json');

    // Corrupt the blob content and remove the referenced missing blob.
    writeFileSync(store.blobPath(corruptBlob.sha256), 'tampered content');
    rmSync(store.blobPath(missingBlob.sha256));

    const { exitCode, envelope, result } = await runCacheJson(['verify']);
    expect(exitCode).toBe(1);
    expect(envelope.ok).toBe(false);
    expect(envelope.command).toBe('cache verify');
    expect(envelope.findings.map((item) => item.code)).toContain('CR-E4502');
    expect(result).toEqual({
      cacheDir: store.cacheDirectory,
      blobsChecked: 1,
      actionsChecked: 3,
      corruptBlobs: [corruptBlob.sha256],
      corruptActions: [badIndexKey],
      missingBlobs: [missingBlob.sha256],
    });
  });

  it('names the files to delete for verify damage and the hinted repair makes the next verify clean', async () => {
    const store = new ContentStore(workspaceDir);
    const healthyBlob = await store.putBlob('healthy payload');
    const healthyKey = fixtureCacheKey('healthy-action');
    await store.putAction(healthyKey, { out: healthyBlob.sha256 });
    const corruptBlob = await store.putBlob('corrupt payload');
    const corruptKey = fixtureCacheKey('corrupt-blob-action');
    await store.putAction(corruptKey, { out: corruptBlob.sha256 });
    const missingBlob = await store.putBlob('missing payload');
    const missingKey = fixtureCacheKey('missing-blob-action');
    await store.putAction(missingKey, { out: missingBlob.sha256 });
    const badIndexKey = fixtureCacheKey('bad-index-action');
    writeFileSync(join(store.cacheDirectory, 'index', `${badIndexKey}.json`), '{not json');

    writeFileSync(store.blobPath(corruptBlob.sha256), 'tampered content');
    rmSync(store.blobPath(missingBlob.sha256));

    const first = await runCacheJson(['verify']);
    expect(first.exitCode).toBe(1);
    const damageFinding = first.envelope.findings.find((item) => item.code === 'CR-E4502');
    expect(damageFinding?.hint).toContain(store.cacheDirectory);
    expect(damageFinding?.hint).toContain('index');
    // The hint names the exact files to delete, not just their folders.
    expect(damageFinding?.hint).toContain(
      join(store.cacheDirectory, corruptBlob.sha256.slice(0, 2), corruptBlob.sha256),
    );
    expect(damageFinding?.hint).toContain(
      join(store.cacheDirectory, 'index', `${badIndexKey}.json`),
    );
    // Actions referring to damaged blobs are found by searching the
    // index folder for the damaged hashes, including the missing one.
    expect(damageFinding?.hint).toContain(corruptBlob.sha256);
    expect(damageFinding?.hint).toContain(missingBlob.sha256);
    expect(damageFinding?.hint).not.toContain('prune');

    const asStrings = (value: unknown, label: string): string[] =>
      asArray(value, label).filter((item): item is string => typeof item === 'string');
    applyVerifyRepairHint(store.cacheDirectory, {
      corruptBlobs: asStrings(first.result.corruptBlobs, 'corruptBlobs'),
      corruptActions: asStrings(first.result.corruptActions, 'corruptActions'),
      missingBlobs: asStrings(first.result.missingBlobs, 'missingBlobs'),
    });

    const second = await runCacheJson(['verify']);
    expect(second.exitCode).toBe(0);
    expect(second.envelope.ok).toBe(true);
    expect(second.envelope.findings).toEqual([]);
    expect(existsSync(store.actionPath(healthyKey))).toBe(true);
    expect(existsSync(store.blobPath(healthyBlob.sha256))).toBe(true);
  });

  it('prints human stats and prune summaries without JSON', async () => {
    const statsCapture = captureCli({ cwd: workspaceDir });
    expect(await runCli(['cache', 'stats'], statsCapture.io)).toBe(0);
    expect(statsCapture.stdoutText()).toContain(join(workspaceDir, '.cutwright', 'cache'));
    expect(statsCapture.stdoutText()).toContain('Blobs: 0');
    expect(statsCapture.stdoutText()).toContain('cache stats: ok');

    const pruneCapture = captureCli({ cwd: workspaceDir });
    expect(await runCli(['cache', 'prune', '--max-size', '1M', '--yes'], pruneCapture.io)).toBe(0);
    expect(pruneCapture.stdoutText()).toContain('Pruned');
    expect(pruneCapture.stdoutText()).toContain('cache prune: ok');
  });

  it('reports an unreadable cache folder for all three subcommands', async () => {
    // A regular file where the `.cutwright` folder belongs makes cache
    // access fail with a non-ENOENT filesystem error: stats reports
    // CR-E4503, while prune and verify take the cache lock first and
    // report the lock IO code CR-E4303.
    writeFileSync(join(workspaceDir, '.cutwright'), 'not a folder');

    const cachePath = join(workspaceDir, '.cutwright', 'cache');
    const stats = await runCacheJson(['stats']);
    expect(stats.exitCode).toBe(1);
    const statsFinding = stats.envelope.findings.find((item) => item.code === 'CR-E4503');
    expect(statsFinding).toBeDefined();
    expect(statsFinding?.location?.file).toBe(cachePath);
    expect(statsFinding?.message).toContain(cachePath);

    // Human rendering drops finding data and the error cause, so the
    // path and cause must already be in the rendered finding.
    const humanCapture = captureCli({ cwd: workspaceDir });
    expect(await runCli(['cache', 'stats'], humanCapture.io)).toBe(1);
    expect(humanCapture.stdoutText()).toContain(cachePath);

    for (const args of [['prune', '--yes'], ['verify']]) {
      const { exitCode, envelope } = await runCacheJson(args);
      expect(exitCode, JSON.stringify(args)).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E4303');
    }
  });

  it('names two-word cache commands in usage-error envelopes', async () => {
    const captured = captureCli({ cwd: workspaceDir });
    const exitCode = await runCli(['cache', 'prune', '--unknown-flag', '--json'], captured.io);
    expect(exitCode).toBe(2);
    const envelope = parseEnvelopeJson(captured.stdoutText());
    expect(envelope.command).toBe('cache prune');
    expect(envelope.findings[0]?.code).toBe('CR-E8001');
  });
});
