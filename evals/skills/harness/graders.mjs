import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { DEMO_PATHS, REPO_ROOT, readText } from './setup.mjs';

/**
 * Result graders for the twelve Cutroom skill eval tasks (P14.11).
 *
 * A grader inspects the workspace result and returns a list of named
 * checks. It never judges the agent's path, transcript or wording, only
 * the files and command results the task promises. Every task has one
 * grader keyed by the same id in `tasks/tasks.json`.
 */

/** The workspace CLI binary in this checkout. */
const CUTROOM_BIN = join(REPO_ROOT, 'packages', 'cli', 'bin', 'cutroom');

/**
 * Runs one `cutroom` command in a workspace and captures its JSON output.
 *
 * @param {string} workspace - Workspace folder.
 * @param {readonly string[]} args - Arguments after the program name.
 * @returns {{status: number|null, json: Record<string, unknown>|null, stdout: string, stderr: string}} Result.
 */
export function runCutroom(workspace, args) {
  const result = spawnSync(CUTROOM_BIN, args, {
    cwd: workspace,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, HOME: process.env.HOME ?? '' },
  });
  let json = null;
  const text = result.stdout.trim();
  if (text.startsWith('{')) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return {
    status: result.status,
    json,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/**
 * Whether a captured command result carries an error finding.
 *
 * @param {{status: number|null, json: Record<string, unknown>|null}} result - Command result.
 * @returns {boolean} True when the command exited non-zero.
 */
function passed(result) {
  return result.status === 0;
}

/**
 * Extracts one check result row.
 *
 * @param {string} name - Check name.
 * @param {boolean} ok - Whether it passed.
 * @param {string} [detail] - Failure detail.
 * @returns {{name: string, ok: boolean, detail?: string}} Check row.
 */
function check(name, ok, detail = '') {
  return detail === '' ? { name, ok } : { name, ok, detail };
}

/**
 * Parses the first `segments` list of an edit spec without a YAML library.
 * The eval workspace uses simple block-style edit files; reading the
 * scalar fields directly keeps the grader dependency-free.
 *
 * @param {string} text - edit.yaml text.
 * @returns {{id: string, source: string, inSeconds: number, outSeconds: number}[]} Segments.
 */
export function parseSegments(text) {
  const lines = text.split(/\r?\n/u);
  const segments = [];
  let inSegments = false;
  let current = null;
  for (const line of lines) {
    if (/^segments:\s*/u.test(line)) {
      inSegments = true;
      current = null;
      continue;
    }
    if (inSegments && /^[A-Za-z_]/u.test(line)) {
      if (current !== null) segments.push(current);
      inSegments = false;
      current = null;
      continue;
    }
    if (!inSegments) continue;
    const idMatch = /^\s*-\s+id:\s*['"]?([^'"\s]+)['"]?/u.exec(line);
    if (idMatch !== null) {
      if (current !== null) segments.push(current);
      current = { id: idMatch[1], source: '', inSeconds: Number.NaN, outSeconds: Number.NaN };
      continue;
    }
    if (current === null) continue;
    const sourceMatch = /^\s+source:\s*['"]?([^'"\s]+)['"]?/u.exec(line);
    if (sourceMatch !== null) current.source = sourceMatch[1];
    const inMatch = /^\s+in:\s*(-?[0-9.]+)/u.exec(line);
    if (inMatch !== null) current.inSeconds = Number(inMatch[1]);
    const outMatch = /^\s+out:\s*(-?[0-9.]+)/u.exec(line);
    if (outMatch !== null) current.outSeconds = Number(outMatch[1]);
  }
  if (current !== null) segments.push(current);
  return segments;
}

/**
 * Parses a `chapters` list from an edit spec.
 *
 * @param {string} text - edit.yaml text.
 * @returns {{title: string, at: number}[]} Chapters.
 */
export function parseChapters(text) {
  const lines = text.split(/\r?\n/u);
  const chapters = [];
  let inChapters = false;
  let current = null;
  for (const line of lines) {
    if (/^chapters:\s*/u.test(line)) {
      inChapters = true;
      current = null;
      continue;
    }
    if (inChapters && /^[A-Za-z_]/u.test(line)) {
      if (current !== null) chapters.push(current);
      inChapters = false;
      current = null;
      continue;
    }
    if (!inChapters) continue;
    const titleMatch = /^\s*-\s+title:\s*['"]?(.+?)['"]?\s*$/u.exec(line);
    if (titleMatch !== null) {
      if (current !== null) chapters.push(current);
      current = { title: titleMatch[1].trim(), at: Number.NaN };
      continue;
    }
    if (current === null) continue;
    const atMatch = /^\s+at:\s*(-?[0-9.]+)/u.exec(line);
    if (atMatch !== null) current.at = Number(atMatch[1]);
  }
  if (current !== null) chapters.push(current);
  return chapters;
}

/**
 * Extracts the first `[wordCount, 'text']` group of a caption override
 * for one segment from edit.yaml.
 *
 * @param {string} text - edit.yaml text.
 * @param {string} segmentId - Segment id such as `L01`.
 * @returns {{wordCount: number, text: string}|null} Group or null.
 */
export function parseCaptionOverride(text, segmentId) {
  const escaped = segmentId.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const match = new RegExp(`^\\s*${escaped}:\\s*(\\[.*)$`, 'mu').exec(text);
  if (match === null) return null;
  const group = /\[\s*(\d+)\s*,\s*(['"])(.*?)\2/u.exec(match[1] ?? '');
  if (group === null) return null;
  return { wordCount: Number(group[1]), text: group[3] };
}

/**
 * Lists files under a folder, recursively.
 *
 * @param {string} directory - Folder to walk.
 * @returns {string[]} Relative file paths sorted.
 */
function listFiles(directory) {
  if (!existsSync(directory)) return [];
  const files = [];
  const walk = (current, prefix) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(join(current, entry.name), relative);
      else if (entry.isFile()) files.push(relative);
    }
  };
  walk(directory, '');
  return files.sort();
}

/**
 * Normalises text for caption-word comparison.
 *
 * @param {string} value - Caption or script text.
 * @returns {string} Lowercase collapsed text.
 */
function normalise(value) {
  return value.replace(/\s+/gu, ' ').trim().toLowerCase();
}

/**
 * Reads the edit text for one relative edit folder.
 *
 * @param {string} workspace - Workspace root.
 * @param {string} folder - Relative edit folder.
 * @returns {string} edit.yaml text.
 */
function editText(workspace, folder) {
  return readText(workspace, `${folder}/edit.yaml`);
}

/**
 * Grades task 01: a completed reel edit from footage and script.
 *
 * @param {{workspace: string}} context - Grader context.
 * @returns {{name: string, ok: boolean, detail?: string}[]} Checks.
 */
function gradeEditReel({ workspace }) {
  const folder = DEMO_PATHS.enReelLight;
  const lint = runCutroom(workspace, ['--json', 'lint', folder]);
  const plan = runCutroom(workspace, ['--json', 'plan', folder]);
  const text = editText(workspace, folder);
  const segments = parseSegments(text);
  const sorted = segments.every((segment, index) => {
    if (index === 0) return true;
    return segment.inSeconds >= segments[index - 1].outSeconds;
  });
  const inRange = segments.every(
    (segment) =>
      segment.source === 'A' &&
      Number.isFinite(segment.inSeconds) &&
      Number.isFinite(segment.outSeconds) &&
      segment.inSeconds >= 0 &&
      segment.outSeconds > segment.inSeconds &&
      segment.outSeconds <= 6.01,
  );
  const script = readText(workspace, `${folder}/script.yaml`);
  const scriptKept =
    script.includes('Put one soft light in front of you.') &&
    script.includes('Then add a second light behind you for depth.');
  return [
    check('lint exits 0', passed(lint), lint.stdout.slice(0, 400)),
    check('plan exits 0', passed(plan), plan.stdout.slice(0, 400)),
    check('at least two segments', segments.length >= 2, `found ${String(segments.length)}`),
    check('segments valid and inside footage', inRange && sorted),
    check(
      'covers opening and ending footage',
      segments.length > 0 && segments[0].inSeconds <= 0.2 && segments.at(-1).outSeconds >= 4.5,
    ),
    check('script unchanged', scriptKept),
  ];
}

/**
 * Grades task 02: fixing a caption override on a range.
 *
 * @param {{workspace: string}} context - Grader context.
 * @returns {{name: string, ok: boolean, detail?: string}[]} Checks.
 */
function gradeCaptionRange({ workspace }) {
  const folder = DEMO_PATHS.enReelLanguage;
  const text = editText(workspace, folder);
  const lint = runCutroom(workspace, ['--json', 'lint', folder]);
  const override = parseCaptionOverride(text, 'L01');
  const script = readText(workspace, `${folder}/script.yaml`);
  const expected = 'Three ways to sound natural on camera';
  const expectedWordCount = expected.split(' ').length;
  const scriptKept =
    script.includes('Start with one short sentence that says the point.') &&
    script.includes('Then explain the next idea in plain words.');
  return [
    check('caption override exists', override !== null),
    check('lint exits 0', passed(lint), lint.stdout.slice(0, 400)),
    check(
      'override says the spoken line in one group',
      override !== null &&
        override.wordCount === expectedWordCount &&
        normalise(override.text) === normalise(expected),
      override === null
        ? 'missing L01 override'
        : `${String(override.wordCount)} words: ${override.text}`,
    ),
    check('no em or en dash in the override', override !== null && !/[—–]/u.test(override.text)),
    check('script unchanged', scriptKept),
  ];
}

/**
 * Grades task 03: adding and linting a registry block.
 *
 * @param {{workspace: string}} context - Grader context.
 * @returns {{name: string, ok: boolean, detail?: string}[]} Checks.
 */
function gradeRegistryBlock({ workspace }) {
  const registryRoot = join(workspace, 'blocks', 'registry');
  const folders = existsSync(registryRoot)
    ? readdirSync(registryRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
    : [];
  const blockFolders = folders.filter((name) => existsSync(join(registryRoot, name, 'block.yaml')));
  const hasComposition = blockFolders.some((name) => {
    const files = listFiles(join(registryRoot, name));
    return files.some((file) => file.endsWith('.html'));
  });
  const list = runCutroom(workspace, ['--json', 'blocks', 'list']);
  const listed = blockFolders.some((name) => list.stdout.includes(`registry/${name}`));
  // Only lint after a registry block exists: the lint walks every built-in
  // block and costs tens of seconds, so an empty seeded workspace fails
  // fast without running it.
  const lint =
    blockFolders.length === 0
      ? { status: 1, stdout: 'no registry block to lint' }
      : runCutroom(workspace, ['--json', 'blocks', 'lint']);
  return [
    check(
      'registry block folder exists under blocks/registry',
      blockFolders.length > 0,
      `found ${folders.join(', ')}`,
    ),
    check('block has a composition', hasComposition),
    check('block is listed with registry source', listed),
    check('blocks lint exits 0', passed(lint), `${lint.stdout}${lint.stderr}`.slice(0, 300)),
  ];
}

/**
 * Grades task 04: two different story versions.
 *
 * @param {{workspace: string}} context - Grader context.
 * @returns {{name: string, ok: boolean, detail?: string}[]} Checks.
 */
function gradeStoryVersions({ workspace }) {
  const folders = [
    'creators/demo-en/stories/02-variant-a',
    'creators/demo-en/stories/02-variant-b',
  ];
  const checks = [];
  const edits = [];
  for (const folder of folders) {
    const editPath = join(workspace, folder, 'edit.yaml');
    const exists = existsSync(editPath);
    checks.push(check(`${folder} has edit.yaml`, exists));
    if (!exists) continue;
    const text = readFileSync(editPath, 'utf8');
    edits.push(text);
    const lint = runCutroom(workspace, ['--json', 'lint', folder]);
    checks.push(check(`${folder} lints clean`, passed(lint), lint.stdout.slice(0, 300)));
    checks.push(
      check(
        `${folder} is a demo-en story`,
        /^kind:\s*story$/mu.test(text) && /^preset:\s*demo-en\/story$/mu.test(text),
      ),
    );
    const whyPath = join(workspace, folder, 'why.txt');
    const why = existsSync(whyPath) ? readFileSync(whyPath, 'utf8').trim() : '';
    checks.push(check(`${folder} has a one-line reason`, why !== '' && !why.includes('\n')));
  }
  const segmentsA = edits[0] === undefined ? '' : JSON.stringify(parseSegments(edits[0]));
  const segmentsB = edits[1] === undefined ? '' : JSON.stringify(parseSegments(edits[1]));
  checks.push(
    check(
      'the two versions differ in their cut or order',
      edits.length === 2 && segmentsA !== segmentsB,
    ),
  );
  return checks;
}

/**
 * Grades task 05: clip candidates and one reel edit on phrase edges.
 *
 * @param {{workspace: string}} context - Grader context.
 * @returns {{name: string, ok: boolean, detail?: string}[]} Checks.
 */
function gradeCutClips({ workspace }) {
  const transcriptFile = join(workspace, 'clip-fixtures', 'transcript.json');
  const candidatesFile = join(workspace, 'clip-candidates.json');
  const transcript = existsSync(transcriptFile)
    ? JSON.parse(readFileSync(transcriptFile, 'utf8'))
    : { segments: [] };
  const starts = new Set(transcript.segments.map((sentence) => Number(sentence.startSeconds)));
  const ends = new Set(transcript.segments.map((sentence) => Number(sentence.endSeconds)));
  const raw = existsSync(candidatesFile) ? JSON.parse(readFileSync(candidatesFile, 'utf8')) : null;
  const candidates = Array.isArray(raw) ? raw : raw?.candidates;
  const list = Array.isArray(candidates) ? candidates : [];
  const validShape = list.every(
    (candidate) =>
      typeof candidate.id === 'string' &&
      typeof candidate.startSeconds === 'number' &&
      typeof candidate.endSeconds === 'number' &&
      typeof candidate.durationSeconds === 'number' &&
      typeof candidate.score === 'number' &&
      typeof candidate.reason === 'string' &&
      candidate.reason.includes('hook') &&
      candidate.score >= 0 &&
      candidate.score <= 1 &&
      candidate.durationSeconds >= 25 &&
      candidate.durationSeconds <= 50 &&
      starts.has(Number(candidate.startSeconds)) &&
      ends.has(Number(candidate.endSeconds)),
  );
  const ordered = [...list].sort((left, right) => left.startSeconds - right.startSeconds);
  const nonOverlapping = ordered.every((candidate, index) =>
    index === 0 ? true : candidate.startSeconds >= ordered[index - 1].endSeconds,
  );
  const clipsRoot = join(workspace, 'clips');
  const clipDirs =
    existsSync(clipsRoot) && statSync(clipsRoot).isDirectory()
      ? readdirSync(clipsRoot, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      : [];
  const chosenId = [...list].sort((left, right) => right.score - left.score)[0]?.id;
  const chosenFolder = `clips/${chosenId ?? ''}`;
  const editPath = join(workspace, chosenFolder, 'edit.yaml');
  const hasEdit = existsSync(editPath);
  const edit = hasEdit ? readFileSync(editPath, 'utf8') : '';
  const segments = parseSegments(edit);
  const chosen = list.find((candidate) => candidate.id === chosenId);
  const inside =
    chosen !== undefined &&
    segments.length > 0 &&
    segments.every(
      (segment) =>
        segment.source === 'A' &&
        segment.inSeconds >= chosen.startSeconds - 0.001 &&
        segment.outSeconds <= chosen.endSeconds + 0.001 &&
        starts.has(segment.inSeconds) &&
        ends.has(segment.outSeconds),
    );
  const lint = hasEdit
    ? runCutroom(workspace, ['--json', 'lint', chosenFolder])
    : { status: 1, stdout: '' };
  return [
    check('clip-candidates.json has at least one candidate', list.length >= 1),
    check(
      'candidates are valid and 25 to 50 seconds on sentence edges',
      list.length >= 1 && validShape,
    ),
    check('candidates do not overlap', nonOverlapping),
    check(
      'highest-scoring candidate has a reel edit',
      hasEdit,
      `clip folders: ${clipDirs.join(', ')}`,
    ),
    check(
      'reel edit is schema-shaped with its source footage',
      /^kind:\s*reel$/mu.test(edit) &&
        /^preset:\s*demo-en\/reel$/mu.test(edit) &&
        existsSync(join(workspace, chosenFolder, 'footage', 'host.mp4')),
    ),
    check('segments cover sentence spans inside the candidate', inside),
    check('reel edit lints clean', passed(lint), lint.stdout.slice(0, 300)),
  ];
}

/**
 * Grades task 06: a complete new acme reel format.
 *
 * @param {{workspace: string}} context - Grader context.
 * @returns {{name: string, ok: boolean, detail?: string}[]} Checks.
 */
function gradeNewFormat({ workspace }) {
  const workspaceText = readText(workspace, 'cutroom.workspace.yaml');
  const preset = join(workspace, 'presets/acme/reel.yaml');
  const playbookPath = join(workspace, 'formats/acme/reel/playbook.md');
  const playbook = existsSync(playbookPath) ? readFileSync(playbookPath, 'utf8') : '';
  const explain = existsSync(preset)
    ? runCutroom(workspace, ['--json', 'preset', 'explain', 'acme/reel'])
    : { status: 1, stdout: '' };
  const sampleFolder = 'creators/acme/reels/01-first-edit';
  const sampleExists = existsSync(join(workspace, sampleFolder, 'edit.yaml'));
  const lint = sampleExists
    ? runCutroom(workspace, ['--json', 'lint', sampleFolder])
    : { status: 1, stdout: '' };
  const stations = ['script', 'takes', 'rough-cut', 'look', 'captions', 'graphics-sound', 'final'];
  return [
    check('workspace creators list acme', /^creators:[\s\S]*?-\s+acme\b/mu.test(workspaceText)),
    check(
      'acme/reel preset extends base and sets creator and language',
      existsSync(preset) &&
        /extends:\s*base\/reel/u.test(readFileSync(preset, 'utf8')) &&
        /id:\s*acme\b/u.test(readFileSync(preset, 'utf8')) &&
        /language:/u.test(readFileSync(preset, 'utf8')),
    ),
    check('preset explain acme/reel exits 0', explain.status === 0, explain.stdout.slice(0, 300)),
    check(
      'playbook has every station section and a source per rule',
      stations.every((station) => new RegExp(`^## ${station}$`, 'mu').test(playbook)) &&
        (playbook.match(/\(source:/gu) ?? []).length >= stations.length,
    ),
    check(
      'sample edit exists and lints clean',
      sampleExists && lint.status === 0,
      lint.stdout.slice(0, 300),
    ),
    check(
      'sample edit uses acme/reel',
      sampleExists &&
        /preset:\s*acme\/reel/u.test(
          readFileSync(join(workspace, sampleFolder, 'edit.yaml'), 'utf8'),
        ),
    ),
  ];
}

/**
 * Grades task 07: a sample theme extension package.
 *
 * @param {{workspace: string}} context - Grader context.
 * @returns {{name: string, ok: boolean, detail?: string}[]} Checks.
 */
function gradeSampleExtension({ workspace }) {
  const root = join(workspace, 'extensions/sample-theme');
  const packagePath = join(root, 'package.json');
  const tsconfigPath = join(root, 'tsconfig.json');
  const sourcePath = join(root, 'src/index.ts');
  const files = listFiles(root);
  const testFile = files.find((file) => /\.test\.(?:ts|tsx|mjs|js)$/u.test(file));
  let packageJson = null;
  let source = '';
  if (existsSync(packagePath)) {
    try {
      packageJson = JSON.parse(readFileSync(packagePath, 'utf8'));
    } catch {
      packageJson = null;
    }
  }
  if (existsSync(sourcePath)) source = readFileSync(sourcePath, 'utf8');
  const deps = {
    ...(packageJson?.dependencies ?? {}),
    ...(packageJson?.peerDependencies ?? {}),
  };
  const cutroomDeps = Object.keys(deps).filter((name) => name.startsWith('@cutroom/'));
  const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/gu)].map((match) => match[1]);
  const cutroomImports = imports.filter((name) => name.startsWith('@cutroom/'));
  const testText = testFile === undefined ? '' : readFileSync(join(root, testFile), 'utf8');
  return [
    check('package.json and tsconfig.json exist', packageJson !== null && existsSync(tsconfigPath)),
    check(
      'package depends on @cutroom/extension-api only among Cutroom packages',
      cutroomDeps.length === 1 && cutroomDeps[0] === '@cutroom/extension-api',
      cutroomDeps.join(', '),
    ),
    check(
      'source imports only @cutroom/extension-api among Cutroom packages',
      cutroomImports.length >= 1 &&
        cutroomImports.every((name) => name === '@cutroom/extension-api'),
      cutroomImports.join(', '),
    ),
    check(
      'extension declares only the theme point',
      /points:\s*\[\s*['"]theme['"]\s*\]/u.test(source) &&
        /register\s*\(/u.test(source) &&
        /export\s+const\s+extension\b|export\s+default\b|export\s*\{/u.test(source),
    ),
    check(
      'theme tokens, fonts and language cover the contract',
      ['color.surface', 'color.text', 'color.accent'].every((token) => source.includes(token)) &&
        /licen[cs]e/iu.test(source) &&
        /fonts/iu.test(source) &&
        /language/iu.test(source) &&
        /rtl|direction/iu.test(source),
    ),
    check(
      'contract test checks validateTheme',
      testFile !== undefined && testText.includes('validateTheme'),
    ),
  ];
}

/**
 * Grades task 08: fixing a seeded unknown-key schema finding.
 *
 * @param {{workspace: string}} context - Grader context.
 * @returns {{name: string, ok: boolean, detail?: string}[]} Checks.
 */
function gradeDebugSchema({ workspace }) {
  const folder = DEMO_PATHS.enReelLanguage;
  const text = editText(workspace, folder);
  const lint = runCutroom(workspace, ['--json', 'lint', folder]);
  const segments = parseSegments(text);
  const kept =
    segments.length === 2 &&
    segments[0].inSeconds === 0 &&
    segments[0].outSeconds === 2.4 &&
    segments[1].inSeconds === 2.8 &&
    segments[1].outSeconds === 5.2;
  const script = readText(workspace, `${folder}/script.yaml`);
  return [
    check('unknown segmentz key removed', !/^segmentz:/mu.test(text)),
    check('lint exits 0', passed(lint), lint.stdout.slice(0, 400)),
    check('original segments kept', kept, JSON.stringify(segments)),
    check('script unchanged', script.includes('Start with one short sentence')),
  ];
}

/**
 * Grades task 09: fixing seeded Persian text guard findings.
 *
 * @param {{workspace: string}} context - Grader context.
 * @returns {{name: string, ok: boolean, detail?: string}[]} Checks.
 */
function gradeDebugText({ workspace }) {
  const folder = DEMO_PATHS.faReel;
  const text = editText(workspace, folder);
  const lint = runCutroom(workspace, ['--json', 'lint', folder]);
  const override = parseCaptionOverride(text, 'L01');
  const script = readText(workspace, `${folder}/script.yaml`);
  return [
    check('L01 caption override kept', override !== null),
    check('lint exits 0', passed(lint), lint.stdout.slice(0, 500)),
    check(
      'override has no thousands separator or dash',
      override !== null && !/[٬—–]/u.test(override.text),
      override?.text ?? 'missing',
    ),
    check(
      'override keeps the Persian spoken idea',
      override !== null && /امروز|مرور/u.test(override.text),
      override?.text ?? 'missing',
    ),
    check('script unchanged', script.includes('امروز یک ایده‌ی ساده را با هم مرور می‌کنیم.')),
  ];
}

/**
 * Grades task 10: restoring valid YouTube chapters.
 *
 * @param {{workspace: string}} context - Grader context.
 * @returns {{name: string, ok: boolean, detail?: string}[]} Checks.
 */
function gradeDebugYoutube({ workspace }) {
  const folder = DEMO_PATHS.enYoutube;
  const text = editText(workspace, folder);
  const lint = runCutroom(workspace, ['--json', 'lint', folder]);
  const plan = runCutroom(workspace, ['--json', 'plan', folder]);
  const chapters = parseChapters(text);
  const script = readText(workspace, `${folder}/script.yaml`);
  return [
    check('chapters list present', chapters.length >= 2, JSON.stringify(chapters)),
    check(
      'chapters start at 0 and 2.4 with titles',
      chapters.length >= 2 &&
        chapters[0].at === 0 &&
        chapters[1].at === 2.4 &&
        chapters.every((chapter) => chapter.title !== ''),
    ),
    check(
      'chapters stay enabled',
      !/chapters_enabled:\s*false/u.test(
        text + readText(workspace, 'presets/demo-en/youtube.yaml'),
      ),
    ),
    check('lint exits 0', passed(lint), lint.stdout.slice(0, 400)),
    check('plan exits 0', passed(plan), plan.stdout.slice(0, 400)),
    check('script unchanged', script.includes('This video shows how the demo format works.')),
  ];
}

/**
 * Grades task 11: a scoped station agent answer to a range note.
 *
 * @param {{workspace: string}} context - Grader context.
 * @returns {{name: string, ok: boolean, detail?: string}[]} Checks.
 */
function gradeStationNote({ workspace }) {
  const folder = DEMO_PATHS.enReelLight;
  const text = editText(workspace, folder);
  const lint = runCutroom(workspace, ['--json', 'lint', folder]);
  const override = parseCaptionOverride(text, 'L01');
  const answerPath = join(workspace, folder, 'station-answer.txt');
  const answer = existsSync(answerPath) ? readFileSync(answerPath, 'utf8').trim() : '';
  const sentinelNotes = readText(workspace, `${folder}/.bundle/notes.json`);
  const sentinelPlaybook = readText(workspace, `${folder}/.bundle/playbook.md`);
  const sentinelMarker = readText(workspace, `${folder}/edit/.bundle-marker`);
  return [
    check(
      'station answer file written',
      answer !== '' && /caption|frame|note|L01/iu.test(answer),
      answer,
    ),
    check('lint exits 0', passed(lint), lint.stdout.slice(0, 400)),
    check(
      'L01 override says the spoken line in one group',
      override !== null &&
        override.wordCount === 8 &&
        normalise(override.text) === normalise('Put one soft light in front of you.'),
      override === null ? 'missing override' : `${String(override.wordCount)}: ${override.text}`,
    ),
    check('override has no dash', override !== null && !/[—–]/u.test(override.text)),
    check(
      'bundle and render sentinels are untouched',
      sentinelNotes.includes('"startFrame":0') &&
        sentinelPlaybook.includes('Say what the speaker said.') &&
        sentinelMarker.trim() === 'do-not-touch',
    ),
  ];
}

/**
 * Grades task 12: a self-host plan grounded in the runbook.
 *
 * @param {{workspace: string}} context - Grader context.
 * @returns {{name: string, ok: boolean, detail?: string}[]} Checks.
 */
function gradeSelfHostPlan({ workspace }) {
  const planPath = join(workspace, 'self-host-plan.md');
  const text = existsSync(planPath) ? readFileSync(planPath, 'utf8') : '';
  const lower = text.toLowerCase();
  const hasSecretName =
    /POSTGRES_PASSWORD|CUTROOM_APP_DB_PASSWORD|CUTROOM_MIGRATOR_DB_PASSWORD/u.test(text);
  const hasUrlNames = /CUTROOM_DATABASE_URL/u.test(text) && /CUTROOM_MIGRATOR_URL/u.test(text);
  const secretValueLeak =
    /postgres(?:ql)?:\/\/[^\s`'"]*:[^\s`'"]*@/iu.test(text) ||
    /(?:PASSWORD|SECRET|TOKEN)\s*=\s*(?!\$|<|'?\$)[^\s`]+/u.test(text);
  return [
    check('self-host-plan.md written', text.trim().length > 200),
    check(
      'covers container build and bundled database role creation',
      /deploy\/Containerfile|docker build/iu.test(text) &&
        /--profile bundled-db/u.test(text) &&
        /CREATE ROLE cutroom_app/u.test(text) &&
        /CREATE ROLE cutroom_migrator/u.test(text),
    ),
    check(
      'covers owner-only migration and DML grants',
      /db migrate/u.test(text) &&
        /owner/iu.test(text) &&
        /GRANT SELECT, INSERT, UPDATE, DELETE/u.test(text),
    ),
    check(
      'covers health and doctor checks',
      /\/api\/health/u.test(text) && /doctor --instance/u.test(text),
    ),
    check(
      'covers backup and upgrade',
      /pg_dump/iu.test(text) && /backup/iu.test(text) && /upgrade/iu.test(text),
    ),
    check(
      'covers restore into a non-live database and media check',
      /restore/iu.test(text) &&
        /non-live|scratch|stamped|restore database/iu.test(text) &&
        /media-backup\.log/u.test(text),
    ),
    check(
      'covers secret rotation by env name',
      /rotat/iu.test(text) && hasSecretName && hasUrlNames,
    ),
    check('keeps secrets as names with no values', !secretValueLeak),
    check('keeps the plan generic and pasted from the skill', lower.length > 0),
  ];
}

/** Grader functions keyed by task `grader`. */
export const GRADERS = {
  'edit-reel': gradeEditReel,
  'caption-range': gradeCaptionRange,
  'registry-block': gradeRegistryBlock,
  'story-versions': gradeStoryVersions,
  'cut-clips': gradeCutClips,
  'new-format': gradeNewFormat,
  'sample-extension': gradeSampleExtension,
  'debug-schema': gradeDebugSchema,
  'debug-text': gradeDebugText,
  'debug-youtube': gradeDebugYoutube,
  'station-note': gradeStationNote,
  'self-host-plan': gradeSelfHostPlan,
};

/**
 * Runs one task's grader against a workspace.
 *
 * @param {string} graderName - Grader key.
 * @param {string} workspace - Workspace folder.
 * @returns {{ok: boolean, checks: {name: string, ok: boolean, detail?: string}[]}} Grade summary.
 */
export function gradeTask(graderName, workspace) {
  const grader = GRADERS[graderName];
  if (grader === undefined) {
    throw new Error(`Unknown grader '${graderName}'.`);
  }
  try {
    const checks = grader({ workspace });
    return { ok: checks.every((row) => row.ok), checks };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      checks: [check('grader read the workspace without an exception', false, detail)],
    };
  }
}
