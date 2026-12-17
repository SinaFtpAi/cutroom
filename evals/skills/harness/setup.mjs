import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Task workspace setup mutations for the Cutwright skill evals (P14.11).
 *
 * The base workspace is the neutral demo workspace made by
 * `cutwright init --demo`; each task setup copies it and applies only the
 * seeded state the prompt names. Every helper here is synchronous and
 * idempotent over its target copy so tests and the runner share one
 * definition of each starting workspace.
 */

/** Repository root, derived from this harness file's location. */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** Cutwright CLI binary in this checkout. */
export const CUTWRIGHT_BIN = join(REPO_ROOT, 'packages', 'cli', 'bin', 'cutwright');

/** Cached paths under one materialized demo workspace. */
export const DEMO_PATHS = {
  enReelLanguage: 'creators/demo-en/reels/01-language-basics',
  enReelLight: 'creators/demo-en/reels/02-simple-light',
  enStory: 'creators/demo-en/stories/01-morning-routine',
  enYoutube: 'creators/demo-en/youtube/01-how-it-works',
  faReel: 'creators/demo-fa/reels/01-language-basics',
};

/**
 * Writes one UTF-8 file, creating parent folders.
 *
 * @param {string} workspace - Workspace root.
 * @param {string} relativePath - Path below the workspace.
 * @param {string} content - File text.
 */
export function writeWorkspaceFile(workspace, relativePath, content) {
  const target = join(workspace, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
}

/**
 * Reads one text file under a root.
 *
 * @param {string} root - Folder root.
 * @param {string} relativePath - Path below the root.
 * @returns {string} UTF-8 text.
 */
export function readText(root, relativePath) {
  return readFileSync(join(root, relativePath), 'utf8');
}

/**
 * Replaces the `edit.yaml` in a workspace edit folder with a small stub
 * that lints only after the agent completes the missing work.
 *
 * @param {string} workspace - Workspace root.
 */
function setupEditReelStub(workspace) {
  const folder = DEMO_PATHS.enReelLight;
  writeWorkspaceFile(
    workspace,
    `${folder}/edit.yaml`,
    [
      'version: 1',
      'kind: reel',
      'preset: demo-en/reel',
      'title: A simple two-light setup',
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
      '    out: 1.0',
      'export:',
      '  - reel',
      '',
    ].join('\n'),
  );
}

/**
 * Seeds a caption override with an em dash and wrong words on L01.
 *
 * @param {string} workspace - Workspace root.
 */
function setupCaptionRange(workspace) {
  const file = `${DEMO_PATHS.enReelLanguage}/edit.yaml`;
  const existing = readText(workspace, file);
  const withCaptions = `${existing.trimEnd()}\ncaptions:\n  overrides:\n    L01: [[4, "Three ways — on camera"]]\n`;
  writeWorkspaceFile(workspace, file, withCaptions);
}

/**
 * Ensures the workspace blocks folder is empty before a registry add.
 *
 * @param {string} workspace - Workspace root.
 */
function setupEmptyBlocks(workspace) {
  rmSync(join(workspace, 'blocks'), { recursive: true, force: true });
  mkdirSync(join(workspace, 'blocks'), { recursive: true });
}

/**
 * Leaves the demo story in place for creating two new variants beside it.
 *
 * @param {string} workspace - Workspace root.
 */
function setupStoryVersions(workspace) {
  for (const slug of ['02-variant-a', '02-variant-b']) {
    rmSync(join(workspace, 'creators/demo-en/stories', slug), { recursive: true, force: true });
  }
}

/**
 * Writes a deterministic spoken transcript fixture with sentence edges
 * on 3-second boundaries, long enough for a 25 to 50 second clip window.
 *
 * @param {string} workspace - Workspace root.
 */
function setupClipTranscript(workspace) {
  const sentences = [];
  for (let index = 0; index < 20; index += 1) {
    const start = index * 3;
    const end = start + 2.6;
    const text = `Sentence ${String(index + 1)} explains one clear idea for the demo video.`;
    const words = text.split(' ').map((word, wordIndex, list) => {
      const span = 2.4 / list.length;
      return {
        text: word,
        start: Number((start + wordIndex * span).toFixed(2)),
        end: Number((start + (wordIndex + 1) * span).toFixed(2)),
        confidence: 0.95,
      };
    });
    sentences.push({
      index,
      text,
      startSeconds: start,
      endSeconds: Number(end.toFixed(2)),
      words,
    });
  }
  writeWorkspaceFile(
    workspace,
    'clip-fixtures/transcript.json',
    `${JSON.stringify({ source: 'demo-youtube.mov', fps: 30, segments: sentences }, null, 2)}\n`,
  );
}

/**
 * Removes any pre-existing acme format files so the task starts clean.
 *
 * @param {string} workspace - Workspace root.
 */
function setupNewFormat(workspace) {
  for (const path of ['presets/acme', 'formats/acme', 'creators/acme']) {
    rmSync(join(workspace, path), { recursive: true, force: true });
  }
}

/**
 * Ensures the sample extension folder starts absent.
 *
 * @param {string} workspace - Workspace root.
 */
function setupSampleExtension(workspace) {
  rmSync(join(workspace, 'extensions/sample-theme'), { recursive: true, force: true });
}

/**
 * Seeds an unknown edit key that hides the `segments` list.
 *
 * @param {string} workspace - Workspace root.
 */
function setupDebugSchema(workspace) {
  const file = `${DEMO_PATHS.enReelLanguage}/edit.yaml`;
  const existing = readText(workspace, file);
  writeWorkspaceFile(workspace, file, existing.replace(/^segments:$/mu, 'segmentz:'));
}

/**
 * Seeds a Persian caption override with a thousands separator and dash.
 *
 * @param {string} workspace - Workspace root.
 */
function setupDebugText(workspace) {
  const file = `${DEMO_PATHS.faReel}/edit.yaml`;
  const existing = readText(workspace, file);
  writeWorkspaceFile(
    workspace,
    file,
    `${existing.trimEnd()}\ncaptions:\n  overrides:\n    L01: [[7, "امروز ۱٬۴۰۰ بار — مرور می‌کنیم"]]\n`,
  );
}

/**
 * Removes the chapters list from the YouTube demo edit so lint fails.
 *
 * @param {string} workspace - Workspace root.
 */
function setupDebugYoutube(workspace) {
  const file = `${DEMO_PATHS.enYoutube}/edit.yaml`;
  const existing = readText(workspace, file);
  const withoutChapters = existing.replace(/^chapters:\n(?: {2}.*\n)+/mu, '');
  writeWorkspaceFile(workspace, file, withoutChapters);
}

/**
 * Seeds a station note plus untouched bundle and render sentinels.
 *
 * @param {string} workspace - Workspace root.
 */
function setupStationNote(workspace) {
  const folder = DEMO_PATHS.enReelLight;
  const editFile = `${folder}/edit.yaml`;
  const existing = readText(workspace, editFile);
  writeWorkspaceFile(
    workspace,
    editFile,
    `${existing.trimEnd()}\ncaptions:\n  overrides:\n    L01: [[8, "Put one soft — light"]]\n`,
  );
  writeWorkspaceFile(
    workspace,
    `${folder}/edit/station-note.json`,
    `${JSON.stringify(
      {
        scope: 'range',
        topic: 'captions',
        startFrame: 0,
        endFrame: 72,
        text: 'Make the first caption say the spoken line, with no dash.',
      },
      null,
      2,
    )}\n`,
  );
  writeWorkspaceFile(
    workspace,
    `${folder}/.bundle/notes.json`,
    '[{"scope":"range","startFrame":0,"endFrame":72}]\n',
  );
  writeWorkspaceFile(
    workspace,
    `${folder}/.bundle/playbook.md`,
    '# Captions\n- Say what the speaker said.\n',
  );
  writeWorkspaceFile(workspace, `${folder}/renders/.keep`, '');
  writeWorkspaceFile(workspace, `${folder}/edit/.bundle-marker`, 'do-not-touch\n');
}

/**
 * Removes any previous self-host plan answer before the task starts.
 *
 * @param {string} workspace - Workspace root.
 */
function setupSelfHostPlan(workspace) {
  rmSync(join(workspace, 'self-host-plan.md'), { force: true });
}

/** Named workspace setup mutations, keyed by task `setup`. */
export const SETUPS = {
  'edit-reel-stub': setupEditReelStub,
  'caption-range': setupCaptionRange,
  'empty-blocks': setupEmptyBlocks,
  'story-versions': setupStoryVersions,
  'clip-transcript': setupClipTranscript,
  'new-format': setupNewFormat,
  'sample-extension': setupSampleExtension,
  'debug-schema': setupDebugSchema,
  'debug-text': setupDebugText,
  'debug-youtube': setupDebugYoutube,
  'station-note': setupStationNote,
  'self-host-plan': setupSelfHostPlan,
};

/**
 * Copies the base demo workspace and applies one task's setup mutation.
 *
 * @param {string} baseWorkspace - Materialized demo workspace to copy.
 * @param {string} targetWorkspace - Destination workspace folder.
 * @param {string} setupName - Task setup name.
 */
export function prepareTaskWorkspace(baseWorkspace, targetWorkspace, setupName) {
  const setup = SETUPS[setupName];
  if (setup === undefined) {
    throw new Error(`Unknown task setup '${setupName}'.`);
  }
  if (!existsSync(join(baseWorkspace, 'cutwright.workspace.yaml'))) {
    throw new Error(`Base workspace ${baseWorkspace} is not a Cutwright workspace.`);
  }
  rmSync(targetWorkspace, { recursive: true, force: true });
  cpSync(baseWorkspace, targetWorkspace, { recursive: true });
  setup(targetWorkspace);
}
