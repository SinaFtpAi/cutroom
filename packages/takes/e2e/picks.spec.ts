import { execFileSync, spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

/**
 * End-to-end picks gate test (task P4.02, the Done-when): the real
 * `cutwright picks --open` binary starts the managed server, the
 * browser picks two takes and saves, and `cutwright picks --read`
 * then validates the saved choices against takes.yaml. The proxy is
 * a tiny generated clip (testsrc plus a sine tone), so clip
 * rendering runs the real ffmpeg path. The server child is stopped
 * by its exact pid from the state file.
 */

/** Path of the committed cutwright binary, two levels up from this spec. */
const BIN_PATH = join(fileURLToPath(new URL('.', import.meta.url)), '../../cli/bin/cutwright');

/**
 * Allocates a currently-free loopback port for the fixture server, so
 * the spec never depends on one hard-coded port being free.
 *
 * @returns A free port number.
 */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolvePromise) => {
    probe.listen(0, '127.0.0.1', resolvePromise);
  });
  const address = probe.address();
  if (address === null || typeof address === 'string') {
    throw new Error('could not allocate a free port');
  }
  const port = address.port;
  await new Promise<void>((resolvePromise) => {
    probe.close(() => {
      resolvePromise();
    });
  });
  return port;
}

/** The takes document of the fixture reel (port filled in by beforeAll). */
const TAKES_YAML_TEMPLATE = [
  'title: Picks e2e reel',
  'key: picks-e2e-reel',
  'port: __PICKS_PORT__',
  'source: footage/TEST.MOV',
  'proxy: tmp/take-choice/proxy.mp4',
  'transcript: transcripts/TEST.json',
  'handles: 0.4',
  'region_pad: 2',
  'intro: Pick one take per line.',
  'questions:',
  '  - id: layout',
  '    text: Which layout for the graphics?',
  '    options:',
  '      - {id: split, label: "Graphic on top, face below", pick: true}',
  '      - {id: full, label: "Full frame"}',
  'lines:',
  '  - id: 1',
  '    script: "First fixture line"',
  '    takes:',
  '      - {start: 1, end: 2.5}',
  '      - {start: 3, end: 4.5, pick: true, note: "suggested"}',
  '  - id: 2',
  '    script: "Second fixture line"',
  '    takes:',
  '      - {start: 5, end: 6.5, pick: true}',
  '      - {start: 7, end: 8.5}',
  '',
].join('\n');

/** Fixture reel root, server pid and URL, filled by `beforeAll`. */
let reelDir = '';
let serverPid = 0;
let serverUrl = '';

/**
 * Runs one command and resolves with its exit code and output.
 *
 * @param program - Program to run.
 * @param args - Arguments.
 * @param cwd - Working directory.
 * @returns Exit code, stdout and stderr.
 */
function runProgram(
  program: string,
  args: string[],
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(program, args, { cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', rejectPromise);
    child.on('close', (code: number | null) => {
      resolvePromise({ exitCode: code ?? -1, stdout, stderr });
    });
  });
}

/**
 * Polls a condition until it holds or the deadline passes.
 *
 * @param check - True once ready.
 * @param description - What is being waited for.
 */
async function waitFor(check: () => boolean, description: string): Promise<void> {
  const deadlineMs = Date.now() + 30_000;
  while (Date.now() < deadlineMs) {
    if (check()) {
      return;
    }
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, 100);
    });
  }
  throw new Error(`timed out waiting for ${description}`);
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  reelDir = mkdtempSync(join(tmpdir(), 'cutwright-picks-e2e-'));
  const editDir = join(reelDir, 'edit');
  mkdirSync(editDir, { recursive: true });
  mkdirSync(join(reelDir, 'transcripts'), { recursive: true });
  const proxyDir = join(reelDir, 'tmp', 'take-choice');
  mkdirSync(proxyDir, { recursive: true });
  const takesYaml = TAKES_YAML_TEMPLATE.replace('__PICKS_PORT__', String(await freePort()));
  writeFileSync(join(editDir, 'takes.yaml'), takesYaml);
  writeFileSync(
    join(reelDir, 'transcripts', 'TEST.json'),
    JSON.stringify({
      words: [
        { text: 'First', start: 1.1, end: 1.4 },
        { text: 'fixture', start: 1.5, end: 1.9 },
        { text: 'line', start: 2.0, end: 2.4 },
        { text: 'Second', start: 5.1, end: 5.5 },
      ],
    }),
  );
  execFileSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=320x568:rate=10:duration=12',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=12',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      join(proxyDir, 'proxy.mp4'),
    ],
    { stdio: 'pipe' },
  );

  const opened = await runProgram(BIN_PATH, ['picks', reelDir, '--open'], reelDir);
  expect(opened.exitCode, opened.stderr).toBe(0);

  // Record the pid before asserting on output, so afterAll can always
  // stop the managed server even when an assertion below fails.
  const statePath = join(reelDir, '.cutwright', 'picks-server.json');
  await waitFor(() => existsSync(statePath), 'the managed server state file');
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as { pid: number; url: string };
  serverPid = state.pid;
  serverUrl = state.url;
  expect(opened.stdout).toContain(serverUrl);
});

test.afterAll(async () => {
  if (serverPid > 0) {
    process.kill(serverPid, 'SIGTERM');
    await waitFor(
      () => !existsSync(join(reelDir, '.cutwright', 'picks-server.json')),
      'the managed server to stop and remove its state',
    ).catch(() => undefined);
  }
  rmSync(reelDir, { recursive: true, force: true });
});

test('picks two takes on the page and saves the choices', async ({ page }) => {
  await page.goto(serverUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Choose the takes' })).toBeVisible();
  await expect(page.locator('#line-1')).toBeVisible();

  // The agent's suggested picks are badged and pre-selected, and the
  // transcript excerpt of take 1 is on the page.
  await expect(page.getByText("Agent's pick").first()).toBeVisible();
  await expect(page.locator('#line-1 .transcript').first()).toContainText('First fixture');
  await expect(page.locator('input[name="1"][value="take-2"]')).toBeChecked();
  await expect(page.locator('input[name="2"][value="take-1"]')).toBeChecked();
  await expect(page.locator('input[name="question-layout"][value="split"]')).toBeChecked();

  // Pick the non-suggested take on both lines, so the save below
  // fails if clicking another take does not take effect.
  await page.locator('input[name="1"][value="take-1"]').check();
  await page.locator('input[name="2"][value="take-2"]').check();
  await page.locator('#note-1').fill('first take reads cleaner');
  await page.getByRole('button', { name: 'Save choices' }).click();
  await expect(page.locator('#status')).toHaveText('All 2 lines saved');

  const saved = JSON.parse(readFileSync(join(reelDir, 'edit', 'choices.json'), 'utf8')) as {
    lines: Record<string, { choice: string; take?: number; note: string }>;
  };
  expect(saved.lines['1']).toMatchObject({
    choice: 'take',
    take: 1,
    note: 'first take reads cleaner',
  });
  expect(saved.lines['2']).toMatchObject({ choice: 'take', take: 2 });
});

test('other range, skip and a changed question save and validate', async ({ page }) => {
  await page.goto(serverUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#line-1')).toBeVisible();

  await page.locator('input[name="1"][value="other"]').check();
  await page.locator('#other-1').fill('1.20 - 2.10');
  await page.locator('input[name="2"][value="skip"]').check();
  await page.locator('input[name="question-layout"][value="full"]').check();
  await page.locator('#question-note-layout').fill('full frame this time');
  await page.getByRole('button', { name: 'Save choices' }).click();
  await expect(page.locator('#status')).toHaveText('All 2 lines saved');

  const saved = JSON.parse(readFileSync(join(reelDir, 'edit', 'choices.json'), 'utf8')) as {
    lines: Record<string, { choice: string; start?: number; end?: number }>;
    answers: Record<string, { options: string[]; note: string }>;
  };
  expect(saved.lines['1']).toMatchObject({ choice: 'other', start: 1.2, end: 2.1 });
  expect(saved.lines['2']).toMatchObject({ choice: 'skip' });
  expect(saved.answers.layout).toEqual({ options: ['full'], note: 'full frame this time' });

  const read = await runProgram(BIN_PATH, ['picks', reelDir, '--read'], reelDir);
  expect(read.exitCode, read.stderr).toBe(0);
  expect(read.stdout).toContain('other');
  expect(read.stdout).toContain('full');
});

test('a refused save shows the server reason with a single period', async ({ page }) => {
  await page.goto(serverUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#line-1')).toBeVisible();
  // The server refuses the save with a reason that already ends in a
  // period; the page must not add a second one after it.
  await page.route('**/choices', async (route) => {
    await route.fulfill({
      status: 500,
      contentType: 'text/plain',
      body: 'The choices file could not be saved.',
    });
  });
  await page.getByRole('button', { name: 'Save choices' }).click();
  await expect(page.locator('#status')).toHaveText(
    'Save failed (500): The choices file could not be saved. Your choices are still on this page. Try again.',
  );
});

test('cutwright picks --read validates the saved choices past the gate', async () => {
  const read = await runProgram(BIN_PATH, ['picks', reelDir, '--read'], reelDir);
  expect(read.exitCode, read.stderr).toBe(0);
  // Line 1 is now the typed other range 1.20 to 2.10: length 0.90.
  expect(read.stdout).toContain('0.90');
  expect(read.stdout).toContain('full frame this time');
});

test('a saved custom range restores with its exact values', async ({ page }) => {
  await page.goto(serverUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#line-1')).toBeVisible();
  await page.locator('input[name="1"][value="other"]').check();
  await page.locator('#other-1').fill('1.234 - 2.345');
  await page.getByRole('button', { name: 'Save choices' }).click();
  await expect(page.locator('#status')).toHaveText('All 2 lines saved');

  const saved = JSON.parse(readFileSync(join(reelDir, 'edit', 'choices.json'), 'utf8')) as {
    lines: Record<string, { start?: number; end?: number }>;
  };
  expect(saved.lines['1']).toMatchObject({ start: 1.234, end: 2.345 });

  // Reload: the restore must show 1.234 exactly, never the
  // two-decimal rounding the clock format would produce (1.23).
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('#other-1')).toHaveValue('1.234 - 2.345');
});

test('a saved take whose range no longer matches is flagged stale', async ({ page }) => {
  // Simulate a rematch: take 1 now covers different footage than the
  // saved choice recorded, so restoring by number alone would
  // silently point the choice at the wrong range.
  writeFileSync(
    join(reelDir, 'edit', 'choices.json'),
    JSON.stringify({
      lines: {
        '1': { choice: 'take', take: 1, start: 0.5, end: 0.9, note: 'saved before rematch' },
        '2': { choice: 'skip', note: '' },
      },
      answers: { layout: { options: ['split'], note: '' } },
    }),
  );
  await page.goto(serverUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#line-1')).toBeVisible();
  await expect(page.locator('#status')).toContainText('no longer match');
  await expect(page.locator('#line-1.stale-choice')).toBeVisible();
  // The stale choice is left for reselection: the current default
  // (take 2, the agent pick) stays selected, take 1 is not applied.
  await expect(page.locator('input[name="1"][value="take-1"]')).not.toBeChecked();
  await expect(page.locator('input[name="1"][value="take-2"]')).toBeChecked();
});

test('executePlan graph waits at picks, the browser saves, then the same run resumes', async ({
  page,
}) => {
  // The full gate journey (finding 11): a real executePlan graph
  // match-takes -> picks -> downstream stops waiting-human, the
  // browser picks and saves through the real --open server, --read
  // validates, and resuming the SAME run id finishes downstream.
  const core = await import('../../core/src/index.js');
  const nodes = await import('../../nodes/src/index.js');
  const graphReel = mkdtempSync(join(tmpdir(), 'cutwright-picks-graph-e2e-'));
  let graphPid = 0;
  try {
    const graphEditDir = join(graphReel, 'edit');
    mkdirSync(graphEditDir, { recursive: true });
    mkdirSync(join(graphReel, 'transcripts'), { recursive: true });
    mkdirSync(join(graphReel, 'tmp', 'take-choice'), { recursive: true });
    copyFileSync(
      join(reelDir, 'tmp', 'take-choice', 'proxy.mp4'),
      join(graphReel, 'tmp', 'take-choice', 'proxy.mp4'),
    );
    const scriptPath = join(graphEditDir, 'script.yaml');
    writeFileSync(
      scriptPath,
      '- id: "1"\n  text: "First fixture line"\n- id: "2"\n  text: "Second fixture line"\n',
    );
    const wordsPath = join(graphReel, 'transcripts', 'TEST.json');
    writeFileSync(
      wordsPath,
      JSON.stringify({
        words: [
          { text: 'First', start: 1.0, end: 1.3 },
          { text: 'fixture', start: 1.4, end: 1.7 },
          { text: 'line', start: 1.8, end: 2.1 },
          { text: 'First', start: 3.0, end: 3.3 },
          { text: 'fixture', start: 3.4, end: 3.7 },
          { text: 'line', start: 3.8, end: 4.1 },
          { text: 'Second', start: 5.0, end: 5.3 },
          { text: 'fixture', start: 5.4, end: 5.7 },
          { text: 'line', start: 5.8, end: 6.1 },
        ],
      }),
    );
    const wordsAsset = {
      key: 'graph-words',
      type: 'words' as const,
      path: wordsPath,
      sha256: 'd'.repeat(64),
      bytes: 10,
      producedBy: { node: 'align', kind: 'align', kindVersion: '1', inputs: [] },
    };
    const audioAsset = {
      key: 'graph-audio',
      type: 'audio' as const,
      path: join(graphReel, 'tmp', 'take-choice', 'proxy.mp4'),
      sha256: 'e'.repeat(64),
      bytes: 10,
      producedBy: { node: 'ingest', kind: 'ingest', kindVersion: '1', inputs: [] },
    };
    const matchNode = nodes.createMatchTakesNode({
      bridgeRunner: (options: { outDir: string; params: Record<string, unknown> }) => {
        mkdirSync(options.outDir, { recursive: true });
        const params = options.params as {
          lines: { id: string; takes: { start: number; end: number }[] }[];
        };
        const rows: unknown[] = [];
        for (const line of params.lines) {
          line.takes.forEach((take, index) => {
            rows.push({
              lineId: line.id,
              takeNumber: index + 1,
              start: take.start,
              end: take.end,
              score: 0.9,
              coverage: 1,
              silenceScore: 1,
              repeatedPrefixWords: 0,
              reasons: [],
            });
          });
        }
        const scoresPath = join(options.outDir, 'scores.json');
        writeFileSync(scoresPath, JSON.stringify({ scores: rows }));
        return Promise.resolve({
          protocol: 1,
          ok: true,
          outputs: { scores: scoresPath },
          findings: [],
          tool_version: 'test',
        });
      },
      measureSpeechBursts: () => Promise.resolve([]),
    });
    const executions = { count: 0 };
    const afterKind = {
      kind: 'after-picks-graph',
      version: '1',
      params: matchNode.params,
      inputs: { choices: 'json' as const },
      outputs: { summary: 'json' as const },
      resources: { memoryMb: 64 },
      deterministic: true,
      execute(ctx: {
        tmpDir: string;
        inputs: Record<string, { path: string }>;
      }): Promise<Record<'summary', never>> {
        executions.count += 1;
        const choicesAsset = ctx.inputs.choices;
        if (choicesAsset === undefined) {
          return Promise.reject(new Error('after-picks needs its choices input'));
        }
        const summaryPath = join(ctx.tmpDir, 'summary.json');
        writeFileSync(summaryPath, readFileSync(choicesAsset.path, 'utf8'));
        return Promise.resolve({
          summary: {
            key: core.outputAssetKey('after-node', 'summary'),
            type: 'json',
            path: summaryPath,
            sha256: '0'.repeat(64),
            bytes: 0,
            producedBy: {
              node: 'after-node',
              kind: 'after-picks-graph',
              kindVersion: '1',
              inputs: [],
            },
          },
        } as Record<'summary', never>);
      },
    };
    const registry = new core.NodeKindRegistry([matchNode, nodes.createPicksNode(), afterKind]);
    const choicesPath = join(graphEditDir, 'choices.json');
    const graphPort = await freePort();
    const plan = core.buildPlan(
      [
        {
          id: 'match-node',
          kind: 'match-takes',
          params: {
            scriptPath,
            title: 'Graph e2e reel',
            key: 'graph-e2e-reel',
            port: graphPort,
            source: 'footage/TEST.MOV',
            proxy: 'tmp/take-choice/proxy.mp4',
            transcript: 'transcripts/TEST.json',
          },
          inputs: { words: 'graph-words', audio: 'graph-audio' },
        },
        {
          id: 'picks-node',
          kind: 'picks',
          params: { choicesPath, reelRoot: graphReel },
          inputs: { takes: core.outputAssetKey('match-node', 'takes') },
        },
        {
          id: 'after-node',
          kind: 'after-picks-graph',
          params: {},
          inputs: { choices: core.outputAssetKey('picks-node', 'choices') },
        },
      ],
      registry,
      {
        externalAssets: [
          { key: 'graph-words', type: 'words', sha256: wordsAsset.sha256 },
          { key: 'graph-audio', type: 'audio', sha256: audioAsset.sha256 },
        ],
      },
    );
    const workDir = join(graphReel, 'work');
    const silentLogger = {
      debug: (): void => undefined,
      info: (): void => undefined,
      warn: (): void => undefined,
      error: (): void => undefined,
    };
    const runPlan = () =>
      core.executePlan(plan, {
        registry,
        editDir: graphEditDir,
        workDir,
        runId: 'graph-resume-run',
        cacheRootDir: join(graphReel, 'cache'),
        jobs: 1,
        memoryBudgetMb: 2048,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        inputAssets: { 'graph-words': wordsAsset, 'graph-audio': audioAsset },
      });

    // Until choices exist the executor stops at the gate and
    // nothing downstream runs.
    const stopped = await runPlan();
    expect(stopped.exitCode).toBe(3);
    expect(stopped.waitingNodeId).toBe('picks-node');
    expect(stopped.state.nodes['picks-node']?.status).toBe('waiting-human');
    expect(executions.count).toBe(0);

    // Serve the generated takes through the real picks server.
    copyFileSync(join(workDir, 'match-node-takes.yaml'), join(graphEditDir, 'takes.yaml'));
    const opened = await runProgram(BIN_PATH, ['picks', graphReel, '--open'], graphReel);
    expect(opened.exitCode, opened.stderr).toBe(0);
    const graphStatePath = join(graphReel, '.cutwright', 'picks-server.json');
    await waitFor(() => existsSync(graphStatePath), 'the graph picks server state');
    const graphState = JSON.parse(readFileSync(graphStatePath, 'utf8')) as {
      pid: number;
      url: string;
    };
    graphPid = graphState.pid;

    await page.goto(graphState.url, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#line-1')).toBeVisible();
    await page.locator('input[name="1"][value="take-2"]').check();
    await page.locator('input[name="2"][value="take-1"]').check();
    await page.getByRole('button', { name: 'Save choices' }).click();
    await expect(page.locator('#status')).toHaveText('All 2 lines saved');

    const read = await runProgram(BIN_PATH, ['picks', graphReel, '--read'], graphReel);
    expect(read.exitCode, read.stderr).toBe(0);

    // Resume the SAME run id: the gate revalidates the browser-saved
    // choices and the downstream node finally runs.
    const resumed = await runPlan();
    expect(resumed.exitCode).toBe(0);
    expect(executions.count).toBe(1);
    const summary = resumed.assets[core.outputAssetKey('after-node', 'summary')];
    expect(summary).toBeDefined();
    if (summary !== undefined) {
      expect(readFileSync(summary.path, 'utf8')).toMatch(/"take":\s*2/);
    }
  } finally {
    if (graphPid > 0) {
      process.kill(graphPid, 'SIGTERM');
    }
    rmSync(graphReel, { recursive: true, force: true });
  }
});
