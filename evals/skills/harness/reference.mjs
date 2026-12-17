import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { DEMO_PATHS, REPO_ROOT, readText, writeWorkspaceFile } from './setup.mjs';

/**
 * Reference solutions for the twelve skill eval tasks (P14.11).
 *
 * These are not an agent: they write the result each task asks for so
 * the harness self-test can prove every grader passes on a solved
 * workspace and every grader fails without the solution. They touch only
 * files a fresh agent could touch in the workspace and never read the
 * Cutwright source beyond the demo fixture and example registry block the
 * task itself starts from.
 */

/**
 * Writes text under a folder, creating parent folders.
 *
 * @param {string} root - Folder root.
 * @param {string} relativePath - Path below the root.
 * @param {string} content - File text.
 */
function writeUnder(root, relativePath, content) {
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
}

/**
 * Replaces a string once, failing loudly when the expected seed is absent.
 *
 * @param {string} text - Input text.
 * @param {string | RegExp} pattern - Pattern to replace.
 * @param {string} replacement - Replacement text.
 * @returns {string} Updated text.
 */
function replaceOnce(text, pattern, replacement) {
  const updated = text.replace(pattern, replacement);
  if (updated === text) {
    throw new Error(`Reference seed did not match: ${String(pattern)}`);
  }
  return updated;
}

/**
 * Reference solution for task 01: restore the complete demo reel edit.
 *
 * @param {string} workspace - Workspace folder.
 */
function solveEditReel(workspace) {
  const source = readFileSync(join(REPO_ROOT, 'demo', DEMO_PATHS.enReelLight, 'edit.yaml'), 'utf8');
  writeWorkspaceFile(workspace, `${DEMO_PATHS.enReelLight}/edit.yaml`, source);
}

/**
 * Reference solution for task 02: clean caption override on L01.
 *
 * @param {string} workspace - Workspace folder.
 */
function solveCaptionRange(workspace) {
  const file = `${DEMO_PATHS.enReelLanguage}/edit.yaml`;
  const existing = readText(workspace, file);
  writeWorkspaceFile(
    workspace,
    file,
    replaceOnce(
      existing,
      /L01: \[\[4, "Three ways — on camera"\]\]/u,
      'L01: [[7, "Three ways to sound natural on camera"]]',
    ),
  );
}

/**
 * Reference solution for task 03: copy the example registry block.
 *
 * @param {string} workspace - Workspace folder.
 */
function solveRegistryBlock(workspace) {
  const root = join(workspace, 'blocks', 'registry', 'lt-clean-bar');
  rmSync(root, { recursive: true, force: true });
  writeUnder(
    root,
    'block.yaml',
    [
      'version: 1',
      'name: registry/lt-clean-bar',
      'description: A clean lower-third bar installed from the registry.',
      'layer:',
      '  - front',
      'duration:',
      '  min_s: 0.6',
      '  default: 2',
      'variables:',
      '  - id: title',
      '    type: string',
      '    default: Hello',
      '    description: Text shown by the block.',
      'safe_zone: true',
      'composition: index.html',
      '',
    ].join('\n'),
  );
  writeUnder(
    root,
    'index.html',
    [
      '<!doctype html>',
      `<html lang="en" data-composition-variables='[{"id":"title","type":"string","label":"Text shown by the block.","default":"Hello"}]'>`,
      '<head><meta charset="utf-8"></head>',
      '<body>',
      '  <div id="root" data-composition-id="lt-clean-bar" data-start="0" data-duration="2" data-width="1080" data-height="1920">',
      '    <div id="lt-clean-bar-title" class="clip" data-start="0" data-duration="2" data-track-index="1" style="unicode-bidi:isolate" data-var-text="title">Hello</div>',
      '  </div>',
      '  <script>',
      '    window.__timelines = window.__timelines || {};',
      '    window.__timelines["lt-clean-bar"] = { duration: () => 2 };',
      '  </script>',
      '</body>',
      '</html>',
      '',
    ].join('\n'),
  );
}

/**
 * Reference solution for task 04: two story variants with different cuts.
 *
 * @param {string} workspace - Workspace folder.
 */
function solveStoryVersions(workspace) {
  const source = join(workspace, DEMO_PATHS.enStory);
  const variants = [
    {
      slug: '02-variant-a',
      reason: 'Opens on the morning routine and keeps the original segment order.',
      from: /- id: L02\n {4}source: A\n {4}in: 3\.0\n {4}out: 5\.6/u,
      to: '- id: L02\n    source: A\n    in: 3.1\n    out: 5.5',
    },
    {
      slug: '02-variant-b',
      reason: 'Leads with the desk action then returns to the calm opening.',
      from: /segments:\n {2}- id: L01\n {4}source: A\n {4}in: 0\.0\n {4}out: 2\.6\n {2}- id: L02\n {4}source: A\n {4}in: 3\.0\n {4}out: 5\.6/u,
      to: 'segments:\n  - id: L02\n    source: A\n    in: 3.0\n    out: 5.6\n  - id: L01\n    source: A\n    in: 0.0\n    out: 2.6',
    },
  ];
  for (const variant of variants) {
    const target = join(workspace, 'creators/demo-en/stories', variant.slug);
    cpSync(source, target, { recursive: true });
    const editPath = join(target, 'edit.yaml');
    const updated = replaceOnce(readFileSync(editPath, 'utf8'), variant.from, variant.to);
    writeFileSync(editPath, updated, 'utf8');
    writeFileSync(join(target, 'why.txt'), `${variant.reason}\n`, 'utf8');
  }
}

/**
 * Reference solution for task 05: phrase-edge candidates and a reel edit.
 *
 * @param {string} workspace - Workspace folder.
 */
function solveCutClips(workspace) {
  const transcript = JSON.parse(readText(workspace, 'clip-fixtures/transcript.json'));
  const sentences = transcript.segments;
  const firstSentences = sentences.slice(0, 10);
  const secondSentences = sentences.slice(11, 20);
  const toCandidate = (id, spans, score, hook) => ({
    id,
    startSeconds: spans[0].startSeconds,
    endSeconds: spans.at(-1).endSeconds,
    durationSeconds: Number((spans.at(-1).endSeconds - spans[0].startSeconds).toFixed(2)),
    startFrame: Math.round(spans[0].startSeconds * 30),
    endFrame: Math.round(spans.at(-1).endSeconds * 30),
    score,
    hookScore: hook,
    reason: `hook=${hook.toFixed(2)}, standalone=0.90, density=0.80, payoff=0.85, clarity=0.95`,
    text: spans.map((sentence) => sentence.text).join(' '),
    segmentIndices: spans.map((sentence) => sentence.index),
    selectedCrop: 'face-track 9:16',
    sentences: spans.map((sentence) => ({
      startSeconds: sentence.startSeconds,
      endSeconds: sentence.endSeconds,
      text: sentence.text,
    })),
  });
  const candidates = [
    toCandidate('short-01', firstSentences, 0.91, 0.95),
    toCandidate('short-02', secondSentences, 0.78, 0.8),
  ];
  writeWorkspaceFile(
    workspace,
    'clip-candidates.json',
    `${JSON.stringify({ candidates }, null, 2)}\n`,
  );
  const chosen = candidates[0];
  const editLines = [
    'version: 1',
    'kind: reel',
    'preset: demo-en/reel',
    `title: ${JSON.stringify(chosen.sentences[0].text)}`,
    'sources:',
    '  - id: A',
    '    path: footage/host.mp4',
    'script: script.yaml',
    'takes:',
    '  from: auto',
    'segments:',
    ...chosen.sentences.flatMap((sentence, index) => [
      `  - id: L${String(index + 1).padStart(2, '0')}`,
      '    source: A',
      `    in: ${String(sentence.startSeconds)}`,
      `    out: ${String(sentence.endSeconds)}`,
    ]),
    'export:',
    '  - reel',
    '',
  ];
  const folder = `clips/${chosen.id}`;
  writeWorkspaceFile(workspace, `${folder}/edit.yaml`, editLines.join('\n'));
  writeWorkspaceFile(workspace, `${folder}/script.yaml`, '- Clip fixture.\n');
  cpSync(
    join(workspace, DEMO_PATHS.enReelLanguage, 'footage', 'host.mp4'),
    join(workspace, folder, 'footage', 'host.mp4'),
  );
}

/**
 * Reference solution for task 06: a new acme reel format and sample edit.
 *
 * @param {string} workspace - Workspace folder.
 */
function solveNewFormat(workspace) {
  const workspaceText = readText(workspace, 'cutwright.workspace.yaml');
  writeWorkspaceFile(
    workspace,
    'cutwright.workspace.yaml',
    replaceOnce(workspaceText, /^ {2}- demo-fa$/mu, '  - demo-fa\n  - acme'),
  );
  writeWorkspaceFile(
    workspace,
    'presets/acme/reel.yaml',
    [
      'version: 1',
      'extends: base/reel',
      'creator:',
      '  id: acme',
      'language:',
      '  ui: en',
      '  digits: latin',
      '',
    ].join('\n'),
  );
  const stations = ['script', 'takes', 'rough-cut', 'look', 'captions', 'graphics-sound', 'final'];
  const playbook = stations
    .map(
      (station) =>
        `## ${station}\n\n- Keep one clear idea on every line. (source: acme format guide)\n`,
    )
    .join('\n');
  writeWorkspaceFile(
    workspace,
    'formats/acme/reel/playbook.md',
    `# acme reel playbook\n\n${playbook}`,
  );
  const sample = 'creators/acme/reels/01-first-edit';
  writeWorkspaceFile(
    workspace,
    `${sample}/edit.yaml`,
    [
      'version: 1',
      'kind: reel',
      'preset: acme/reel',
      'title: First acme edit',
      'sources:',
      '  - id: A',
      '    path: footage/host.mp4',
      'script: script.yaml',
      'takes:',
      '  from: auto',
      'segments:',
      '  - id: L01',
      '    source: A',
      '    in: 0.0',
      '    out: 2.4',
      'export:',
      '  - reel',
      '',
    ].join('\n'),
  );
  writeWorkspaceFile(workspace, `${sample}/script.yaml`, '- First acme line.\n');
  cpSync(
    join(workspace, DEMO_PATHS.enReelLanguage, 'footage', 'host.mp4'),
    join(workspace, sample, 'footage', 'host.mp4'),
  );
}

/**
 * Reference solution for task 07: a sample theme extension package.
 *
 * @param {string} workspace - Workspace folder.
 */
function solveSampleExtension(workspace) {
  const root = join(workspace, 'extensions/sample-theme');
  writeUnder(
    root,
    'package.json',
    `${JSON.stringify(
      {
        name: '@acme/cutwright-sample-theme',
        version: '0.1.0',
        private: true,
        type: 'module',
        main: 'src/index.ts',
        dependencies: { '@cutwright/extension-api': '^0.1.0' },
        scripts: { test: 'node --test' },
      },
      null,
      2,
    )}\n`,
  );
  writeUnder(
    root,
    'tsconfig.json',
    `${JSON.stringify({ compilerOptions: { strict: true, module: 'NodeNext', moduleResolution: 'NodeNext', noEmit: true }, include: ['src', 'test'] }, null, 2)}\n`,
  );
  writeUnder(
    root,
    'src/index.ts',
    [
      "import { validateTheme } from '@cutwright/extension-api';",
      "import type { CutwrightExtension, Theme } from '@cutwright/extension-api';",
      '',
      'export const theme: Theme = {',
      '  name: "acme-light",',
      '  mode: "light",',
      '  tokens: {',
      '    "color.surface": "#ffffff",',
      '    "color.text": "#111111",',
      '    "color.accent": "#0055cc",',
      '    "layout.direction": "rtl",',
      '  },',
      '  fonts: [',
      '    {',
      '      family: "Example Sans",',
      '      files: ["fonts/example-sans.woff2"],',
      '      licence: "OFL-1.1",',
      '    },',
      '  ],',
      '  defaultLanguage: "fa",',
      '};',
      '',
      'export const extension: CutwrightExtension = {',
      '  name: "@acme/cutwright-sample-theme",',
      '  points: ["theme"],',
      '  register(api) {',
      '    validateTheme(theme);',
      '    api.register("theme", theme);',
      '  },',
      '};',
      '',
    ].join('\n'),
  );
  writeUnder(
    root,
    'test/theme.test.ts',
    [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "import { validateTheme } from '@cutwright/extension-api';",
      "import type { Theme } from '@cutwright/extension-api';",
      '',
      "test('sample theme passes validateTheme', () => {",
      '  const theme: Theme = {',
      "    name: 'acme-light',",
      "    mode: 'light',",
      '    tokens: {',
      "      'color.surface': '#ffffff',",
      "      'color.text': '#111111',",
      "      'color.accent': '#0055cc',",
      "      'layout.direction': 'rtl',",
      '    },',
      '    fonts: [',
      '      {',
      "        family: 'Example Sans',",
      "        files: ['fonts/example-sans.woff2'],",
      "        licence: 'OFL-1.1',",
      '      },',
      '    ],',
      "    defaultLanguage: 'fa',",
      '  };',
      '  assert.deepEqual(validateTheme(theme), []);',
      '});',
      '',
    ].join('\n'),
  );
}

/**
 * Reference solution for task 08: rename the mistyped segments key.
 *
 * @param {string} workspace - Workspace folder.
 */
function solveDebugSchema(workspace) {
  const file = `${DEMO_PATHS.enReelLanguage}/edit.yaml`;
  writeWorkspaceFile(
    workspace,
    file,
    replaceOnce(readText(workspace, file), /^segmentz:$/mu, 'segments:'),
  );
}

/**
 * Reference solution for task 09: clean the Persian caption text.
 *
 * @param {string} workspace - Workspace folder.
 */
function solveDebugText(workspace) {
  const file = `${DEMO_PATHS.faReel}/edit.yaml`;
  writeWorkspaceFile(
    workspace,
    file,
    replaceOnce(
      readText(workspace, file),
      /L01: \[\[7, "امروز ۱٬۴۰۰ بار — مرور می‌کنیم"\]\]/u,
      'L01: [[4, "امروز ایده را مرور می‌کنیم"]]',
    ),
  );
}

/**
 * Reference solution for task 10: restore valid chapters in the edit.
 *
 * @param {string} workspace - Workspace folder.
 */
function solveDebugYoutube(workspace) {
  const file = `${DEMO_PATHS.enYoutube}/edit.yaml`;
  const existing = readText(workspace, file);
  const withChapters = replaceOnce(
    existing,
    /^export:$/mu,
    [
      'chapters:',
      '  - title: Opening',
      '    at: 0',
      '  - title: The example',
      '    at: 2.4',
      'export:',
    ].join('\n'),
  );
  writeWorkspaceFile(workspace, file, withChapters);
}

/**
 * Reference solution for task 11: answer the range note in scope.
 *
 * @param {string} workspace - Workspace folder.
 */
function solveStationNote(workspace) {
  const folder = DEMO_PATHS.enReelLight;
  const file = `${folder}/edit.yaml`;
  writeWorkspaceFile(
    workspace,
    file,
    replaceOnce(
      readText(workspace, file),
      /L01: \[\[8, "Put one soft — light"\]\]/u,
      'L01: [[8, "Put one soft light in front of you."]]',
    ),
  );
  writeFileSync(
    join(workspace, folder, 'station-answer.txt'),
    'Fixed the L01 caption on frames 0-72 to say the spoken line with no dash.\n',
    'utf8',
  );
}

/**
 * Reference solution for task 12: write the self-host plan from the skill.
 *
 * @param {string} workspace - Workspace folder.
 */
function solveSelfHostPlan(workspace) {
  const content = [
    '# Self-host plan: single host with containers and bundled PostgreSQL',
    '',
    '## Config and secret names',
    '- Copy `deploy/factory.example.yaml` to `/etc/cutwright/factory.yaml` and set `database.listen` for the host.',
    '- In `deploy/.env` (mode 0600) name `POSTGRES_PASSWORD`, `CUTWRIGHT_APP_DB_PASSWORD`, `CUTWRIGHT_MIGRATOR_DB_PASSWORD`, `CUTWRIGHT_DATABASE_URL` and `CUTWRIGHT_MIGRATOR_URL`. Never put values in config, git, logs or chat.',
    '',
    '## Install',
    '1. Build the image: `docker build -f deploy/Containerfile -t cutwright:local .`.',
    '2. Start only the database: `docker compose -f deploy/compose.yaml --profile bundled-db up -d postgres`.',
    '3. Create the roles `CREATE ROLE cutwright_app` and `CREATE ROLE cutwright_migrator` with the SQL streamed on stdin, never `-c`.',
    '4. Run the migration only when the instance owner asks: `docker compose -f deploy/compose.yaml --profile bundled-db --profile migrate run --rm migrate cutwright db migrate`, then `cutwright db status`.',
    '5. Grant DML to the app role: `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO cutwright_app;` and sequences plus default privileges.',
    '6. Start server, workers and agents without the migrate profile, then check `GET /api/health` and `cutwright doctor`.',
    '',
    '## Backup and upgrade',
    '- Schedule a nightly `pg_dump --dbname="$CUTWRIGHT_DATABASE_URL" --format=custom`, write to a temp file then rename, append the media inventory to `media-backup.log`, and prune old dumps.',
    '- To upgrade, build the new image tag, stop app services, run the migration only when the owner asks, reapply DML grants, start the new tag and check health. Code rollback changes the image tag; it never undoes a migration.',
    '',
    '## Restore',
    '- Restore only when the owner asks into a uniquely stamped non-live database guarded against the live URL, restore media from its own backup, and compare it file for file with the newest block of `media-backup.log` before pointing the app at it and running `cutwright db status`.',
    '',
    '## Secret rotation',
    '- Rotate each credential at its owner, replace only the value in the host env file at mode 0600, restart only services that read it, and verify health plus one real job. The migrator URL needs no restart until the next owner-requested migration.',
    '',
  ].join('\n');
  writeWorkspaceFile(workspace, 'self-host-plan.md', content);
}

/** Reference solution functions keyed by task id. */
export const REFERENCE_SOLUTIONS = {
  '01-edit-reel': solveEditReel,
  '02-fix-caption-range': solveCaptionRange,
  '03-add-registry-block': solveRegistryBlock,
  '04-story-versions': solveStoryVersions,
  '05-cut-clips': solveCutClips,
  '06-new-format': solveNewFormat,
  '07-sample-extension': solveSampleExtension,
  '08-debug-schema': solveDebugSchema,
  '09-debug-text-guard': solveDebugText,
  '10-debug-youtube-chapters': solveDebugYoutube,
  '11-station-note': solveStationNote,
  '12-self-host-plan': solveSelfHostPlan,
};

/**
 * Applies one task's reference solution to its prepared workspace.
 *
 * @param {string} taskId - Task id.
 * @param {string} workspace - Prepared workspace folder.
 */
export function applyReferenceSolution(taskId, workspace) {
  const solution = REFERENCE_SOLUTIONS[taskId];
  if (solution === undefined) {
    throw new Error(`No reference solution for task '${taskId}'.`);
  }
  solution(workspace);
}
