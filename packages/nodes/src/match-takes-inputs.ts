import { readFile } from 'node:fs/promises';

import type { Asset, NodeContext } from '@cutwright/core';
import { expandScriptLines, normalizeScriptEntries } from '@cutwright/schema';
import type { ScriptLine } from '@cutwright/schema';
import { parseAlignedWords, parseScriptYaml } from '@cutwright/takes';
import type { TimedWord } from '@cutwright/takes';

import { errorDetail } from './internal/bridge-helpers.js';
import { matchInputFailure } from './match-takes-silence.js';
import type { MatchTakesParams } from './match-takes-params.js';

/**
 * Input loading of the `match-takes` node (task P4.01): the script
 * lines (from `scriptPath` or inline entries) and the aligned words
 * asset, read and parsed at the node boundary so impossible inputs
 * fail with `CR-E3701` before any bridge work starts.
 */

/**
 * Resolves the script lines of one run: the compiler's `scriptPath`
 * wins over inline entries, and both expand split parts to picker
 * lines. The script file is parsed through the shared schema loader
 * with its file name, so loader locations name the file.
 *
 * @param ctx - The node context of the run.
 * @returns The flat script lines.
 * @throws {CutwrightError} `CR-E3701` when no script is named or the file cannot be read.
 */
export async function resolveScriptLines(
  ctx: NodeContext<MatchTakesParams>,
): Promise<ScriptLine[]> {
  if (ctx.params.scriptPath !== undefined) {
    let scriptText: string;
    try {
      scriptText = await readFile(ctx.params.scriptPath, 'utf8');
    } catch (error) {
      throw matchInputFailure(
        `Could not read the script file ${ctx.params.scriptPath}.`,
        'Check that the script file named by scriptPath exists and is readable.',
        { path: ctx.params.scriptPath, detail: errorDetail(error) },
        error,
      );
    }
    return parseScriptYaml(scriptText, ctx.params.scriptPath);
  }
  if (ctx.params.script !== undefined) {
    return expandScriptLines(normalizeScriptEntries(ctx.params.script));
  }
  throw matchInputFailure(
    'The match-takes node has no script to match.',
    'Set scriptPath to the edit script file, or pass the script lines inline.',
    { reason: 'missing-script' },
  );
}

/**
 * Reads and parses the aligned-words asset of one run.
 *
 * @param wordsAsset - The words input asset.
 * @returns The timed words.
 * @throws {CutwrightError} `CR-E3701` when the file is unreadable, not JSON, or not a transcript.
 */
export async function loadAlignedWords(wordsAsset: Asset): Promise<TimedWord[]> {
  let wordsText: string;
  try {
    wordsText = await readFile(wordsAsset.path, 'utf8');
  } catch (error) {
    throw matchInputFailure(
      `Could not read the words file ${wordsAsset.path}.`,
      'Check that the words asset finished writing, or re-run the align node.',
      { path: wordsAsset.path, detail: errorDetail(error) },
      error,
    );
  }
  let wordsValue: unknown;
  try {
    wordsValue = JSON.parse(wordsText) as unknown;
  } catch (error) {
    throw matchInputFailure(
      `The words file ${wordsAsset.path} is not valid JSON.`,
      'Re-run the align node so the words file is rewritten as JSON.',
      { path: wordsAsset.path, detail: errorDetail(error) },
      error,
    );
  }
  return parseAlignedWords(wordsValue);
}
