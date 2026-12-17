import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { buildCreditsText, hashFileSha256, runOpenverseBridge } from '@cutwright/nodes';
import { z } from 'zod';

import type {
  CommandContext,
  CommandOutcome,
  SoundBridgeOptions,
  SoundBridgeRunner,
} from '../render.js';
import {
  copyFileAtomically,
  readBridgeJson,
  resolveWorkspaceDir,
  runStagedBridgeOperation,
  toolOutputFinding,
} from '../render.js';

/**
 * `cutwright sound search "<query>" [--licence cc0,by]` and
 * `cutwright sound fetch <id>` (task P6.10, feature F-59), backed by the
 * Python `openverse` bridge tool. Search prints each hit with its
 * licence and credit; fetch lands the recording in the workspace
 * `sound/sfx/` library (the folder the sfx node resolves sounds in)
 * and appends its credit line to that folder's `credits.txt` once, so
 * the fetched file is credited exactly where the mix looks for it.
 *
 * Outputs cross from the tool as files (a `hits.json` document, the
 * audio, a `source-record.json`), so each is parsed with a zod schema
 * at this boundary before any field is trusted. The bridge call goes
 * through the nodes package re-export: this package declares no
 * bridge dependency, and nodes already wires every bridge tool.
 */

/** Finding code for a malformed command line (exit 2 through the envelope). */
const USAGE_CODE = 'CR-E8001';
/** Finding code for a workspace or saved-results file that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a library file that cannot be written. */
const FILE_IO_CODE = 'CR-E8004';
/** Hint on every tool-output finding: the fix belongs to the tool log. */
const TOOL_LOG_HINT = 'Read the openverse tool log for this command, fix the tool, and run again.';

/** Bridge tool directory name of the Openverse tool. */
const SOUND_TOOL = 'openverse';
/** Licence codes kept when `--licence` is absent: CC0 and CC BY. */
const DEFAULT_LICENCES: readonly string[] = ['cc0', 'by'];
/** Hits asked for and printed when no limit flag exists yet. */
const SEARCH_LIMIT = 10;
/** Workspace library folder, relative to the workspace root. */
const LIBRARY_RELATIVE_DIR = join('sound', 'sfx');
/** The library folder as written in results and messages. */
const LIBRARY_DISPLAY_DIR = 'sound/sfx';
/** Edits-library credits file name the sfx node looks up first. */
const LIBRARY_CREDITS_NAME = 'credits.txt';

/**
 * One search hit as the Openverse tool writes it to `hits.json`.
 * `url` is the landing page; `fileUrl` is the direct file to
 * download, and a hit saved by `sound search` carries it so a later
 * `sound fetch --from <file>` can download without the record
 * endpoint.
 */
const SoundHitSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string(),
  author: z.string(),
  licence: z.string(),
  licenceUrl: z.string(),
  credit: z.string(),
  url: z.string(),
  fileUrl: z.string(),
  durationSeconds: z.number().nullable(),
  tags: z.array(z.string()),
  filetype: z.string(),
});

/** Inferred search-hit type. */
type SoundHit = z.infer<typeof SoundHitSchema>;

/** The whole `hits.json` document: a list of search hits. */
const SoundHitsFileSchema = z.array(SoundHitSchema);

/** The source record a fetch writes next to the audio file. */
const SourceRecordSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string(),
  path: z.string().min(1),
  kind: z.literal('sfx'),
  url: z.string(),
  fileUrl: z.string(),
  author: z.string(),
  licence: z.string(),
  licenceUrl: z.string(),
  credit: z.string(),
});

/** Inferred source-record type. */
type SourceRecord = z.infer<typeof SourceRecordSchema>;

/**
 * The real Openverse runner, seen through the CLI's minimal bridge
 * shape: the nodes package owns the bridge dependency, this package
 * only names the folders and params.
 */
const defaultSoundRunner: SoundBridgeRunner = (options: SoundBridgeOptions) =>
  runOpenverseBridge(options);

/**
 * Parses one `--licence` flag value into normalized licence codes.
 *
 * @param raw - Flag value as given, or undefined when absent.
 * @param command - Command name for the envelope, such as `sound search`.
 * @returns The codes, or the usage findings that refuse the value.
 */
function parseLicences(
  raw: string | undefined,
  command: string,
): { licences: string[] } | { findings: Finding[] } {
  if (raw === undefined) {
    return { licences: [...DEFAULT_LICENCES] };
  }
  const codes: string[] = [];
  for (const token of raw.split(',')) {
    const code = token.trim().toLowerCase();
    if (code === '' || !/^[a-z0-9][a-z0-9-]*$/.test(code)) {
      return {
        findings: [
          finding(USAGE_CODE, {
            message: `Licence list '${raw}' is not a comma separated list of licence codes.`,
            hint: 'Pass --licence with codes such as cc0,by.',
            data: { licence: raw, command },
          }),
        ],
      };
    }
    if (!codes.includes(code)) {
      codes.push(code);
    }
  }
  return { licences: codes };
}

/**
 * Formats one hit duration for the human lines, mirroring the old
 * tool's fixed-width seconds column.
 *
 * @param hit - One search hit.
 * @returns The duration column text, such as `  3.16s`.
 */
function formatHitDuration(hit: SoundHit): string {
  if (hit.durationSeconds === null) {
    return '   n/a';
  }
  return `${hit.durationSeconds.toFixed(2).padStart(6)}s`;
}

/**
 * Runs `cutwright sound search "<query>" [--licence cc0,by]`: asks the
 * Openverse tool for openly licensed audio and prints each hit with
 * its licence, author credit and id to fetch.
 *
 * @param args - Query words and the optional licence list as flags.
 * @param context - Run context (cwd, workspace, runner override).
 * @returns The outcome: the hits envelope, or usage/tool findings.
 */
export async function soundSearchCommand(
  args: { query: string; licence?: string },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'sound search';
  const query = args.query.trim();
  if (query === '') {
    return {
      command,
      findings: [
        finding(USAGE_CODE, {
          message: 'Search query is empty.',
          hint: 'Pass words to search for, such as cutwright sound search whoosh.',
          data: { query: args.query },
        }),
      ],
    };
  }
  const parsedLicences = parseLicences(args.licence, command);
  if ('findings' in parsedLicences) {
    return { command, findings: parsedLicences.findings };
  }
  const run = await runStagedBridgeOperation(
    context,
    context.soundRunner ?? defaultSoundRunner,
    SOUND_TOOL,
    'search',
    { query, licences: parsedLicences.licences, limit: SEARCH_LIMIT },
    {},
    'cutwright-sound-',
  );
  if ('findings' in run) {
    return { command, findings: run.findings };
  }
  try {
    const { result } = run;
    if (!result.ok) {
      return {
        command,
        findings:
          result.findings.length > 0
            ? result.findings
            : [
                toolOutputFinding('The openverse search failed without a finding.', TOOL_LOG_HINT, {
                  reason: 'no-finding',
                }),
              ],
      };
    }
    const hitsPath = result.outputs.hits;
    if (hitsPath === undefined) {
      return {
        command,
        findings: [
          toolOutputFinding(
            'The openverse tool reported success without a hits file.',
            TOOL_LOG_HINT,
            {
              reason: 'missing-output',
              output: 'hits',
            },
          ),
        ],
      };
    }
    const hitsRead = await readBridgeJson(hitsPath, SoundHitsFileSchema, SOUND_TOOL, 'hits');
    if ('findings' in hitsRead) {
      return { command, findings: hitsRead.findings };
    }
    const hits: SoundHit[] = hitsRead.value;
    const humanLines =
      hits.length === 0
        ? [`No ${parsedLicences.licences.join(', ')} hits for "${query}".`]
        : hits.flatMap((hit) => [
            `${hit.id}  ${formatHitDuration(hit)}  ${hit.licence.toUpperCase()} ${hit.title}`,
            `    ${hit.credit}`,
          ]);
    return {
      command,
      result: { query, licences: parsedLicences.licences, hits },
      findings: [],
      humanLines,
    };
  } finally {
    await run.cleanup();
  }
}

/**
 * Runs `cutwright sound fetch <id> [--licence cc0,by] [--from <file>]`:
 * downloads one Openverse recording into the workspace `sound/sfx/`
 * library and appends its credit line to the library `credits.txt`
 * (once per file). `--from` takes a saved search result (the hits a
 * `sound search` printed, or its `--json` envelope) so the fetch
 * needs no record endpoint; the tool accepts that shape and the raw
 * API records. A licence the tool refuses, a missing workspace,
 * or a library file holding different bytes writes nothing.
 *
 * @param args - Recording id, optional licence list and saved-search file.
 * @param context - Run context (cwd, workspace, runner override).
 * @returns The outcome: the landed file and its source record.
 */
export async function soundFetchCommand(
  args: { id: string; licence?: string; from?: string },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'sound fetch';
  const id = args.id.trim();
  if (id === '') {
    return {
      command,
      findings: [
        finding(USAGE_CODE, {
          message: 'Fetch id is empty.',
          hint: 'Pass a recording id from cutwright sound search, such as cutwright sound fetch <id>.',
          data: { id: args.id },
        }),
      ],
    };
  }
  const parsedLicences = parseLicences(args.licence, command);
  if ('findings' in parsedLicences) {
    return { command, findings: parsedLicences.findings };
  }
  const workspaceLoad = resolveWorkspaceDir(context);
  if ('findings' in workspaceLoad) {
    return { command, findings: workspaceLoad.findings };
  }
  const workspaceDir = workspaceLoad.workspaceDir;
  let inputs: Record<string, string> = {};
  if (args.from !== undefined) {
    const fromPath = resolve(context.cwd, args.from);
    if (!existsSync(fromPath)) {
      return {
        command,
        findings: [
          finding(PATH_NOT_FOUND_CODE, {
            message: `Saved search results file was not found: ${fromPath}.`,
            hint: 'Save a search result first with cutwright sound search, then pass --from <file>.',
            location: { file: fromPath },
            data: { path: fromPath, reason: 'from-file-missing' },
          }),
        ],
      };
    }
    inputs = { hits: fromPath };
  }
  const run = await runStagedBridgeOperation(
    context,
    context.soundRunner ?? defaultSoundRunner,
    SOUND_TOOL,
    'fetch',
    { id, licences: parsedLicences.licences },
    inputs,
    'cutwright-sound-',
  );
  if ('findings' in run) {
    return { command, findings: run.findings };
  }
  try {
    const { result } = run;
    if (!result.ok) {
      return {
        command,
        findings:
          result.findings.length > 0
            ? result.findings
            : [
                toolOutputFinding('The openverse fetch failed without a finding.', TOOL_LOG_HINT, {
                  reason: 'no-finding',
                }),
              ],
      };
    }
    const filePath = result.outputs.file;
    const recordPath = result.outputs.record;
    if (filePath === undefined || recordPath === undefined) {
      return {
        command,
        findings: [
          toolOutputFinding(
            'The openverse tool reported success without its file or record.',
            TOOL_LOG_HINT,
            {
              reason: 'missing-output',
              output: filePath === undefined ? 'file' : 'record',
            },
          ),
        ],
      };
    }
    const recordRead = await readBridgeJson(recordPath, SourceRecordSchema, SOUND_TOOL, 'record');
    if ('findings' in recordRead) {
      return { command, findings: recordRead.findings };
    }
    const record: SourceRecord = recordRead.value;
    // The library name is the record file name's basename only: a tool
    // (or a hostile record) must never land a file outside sound/sfx.
    const fileName = basename(record.path);
    const libraryDir = join(workspaceDir, LIBRARY_RELATIVE_DIR);
    const destinationPath = join(libraryDir, fileName);
    let createdDestination = false;
    try {
      if (existsSync(destinationPath)) {
        const [sourceHash, existingHash] = await Promise.all([
          hashFileSha256(filePath),
          hashFileSha256(destinationPath),
        ]);
        if (sourceHash.sha256 !== existingHash.sha256) {
          return {
            command,
            findings: [
              finding(FILE_IO_CODE, {
                message: `The library file ${LIBRARY_DISPLAY_DIR}/${fileName} already exists with different content.`,
                hint: 'Rename the library file or choose another recording; the existing file was left unchanged.',
                location: { file: destinationPath },
                data: { path: destinationPath, id, reason: 'library-file-differs' },
              }),
            ],
          };
        }
      } else {
        // Copy to a temp sibling first and rename into place (the shared
        // atomic copy), so an interrupted fetch never leaves a partial
        // file in the library.
        await mkdir(libraryDir, { recursive: true });
        await copyFileAtomically(filePath, destinationPath);
        createdDestination = true;
      }
      // One credit line per file, built by the same credits writer the
      // final uses, so the library line and credits.txt never drift.
      const creditLine = buildCreditsText(
        [{ path: fileName, kind: 'sfx' }],
        [
          {
            path: record.path,
            kind: 'sfx',
            url: record.url,
            author: record.author,
            licence: record.licence,
            credit: record.credit,
            licenceUrl: record.licenceUrl,
          },
        ],
      ).trimEnd();
      const creditsPath = join(libraryDir, LIBRARY_CREDITS_NAME);
      let existingCredits = '';
      try {
        existingCredits = await readFile(creditsPath, 'utf8');
      } catch {
        existingCredits = '';
      }
      const prefix = `${fileName} | `;
      const alreadyCredited = existingCredits.split('\n').some((line) => line.startsWith(prefix));
      if (!alreadyCredited) {
        const separator = existingCredits === '' || existingCredits.endsWith('\n') ? '' : '\n';
        await appendFile(creditsPath, `${separator}${creditLine}\n`, 'utf8');
      }
    } catch (error) {
      if (createdDestination) {
        await rm(destinationPath, { force: true }).catch(() => undefined);
      }
      if (error instanceof CutwrightError) {
        return { command, findings: [error.finding] };
      }
      return {
        command,
        findings: [
          finding(FILE_IO_CODE, {
            message: `Could not write the fetched recording into ${LIBRARY_DISPLAY_DIR}/${fileName}.`,
            hint: 'Check that the workspace sound/sfx folder exists, is writable and has enough free space.',
            location: { file: destinationPath },
            data: { path: destinationPath, id, reason: 'library-write-failed' },
          }),
        ],
      };
    }
    return {
      command,
      result: {
        id: record.id,
        file: `${LIBRARY_DISPLAY_DIR}/${fileName}`,
        path: destinationPath,
        creditsFile: `${LIBRARY_DISPLAY_DIR}/${LIBRARY_CREDITS_NAME}`,
        source: record,
      },
      findings: [],
      humanLines: [
        `Downloaded ${LIBRARY_DISPLAY_DIR}/${fileName}`,
        `Credits: ${LIBRARY_DISPLAY_DIR}/${LIBRARY_CREDITS_NAME}`,
      ],
    };
  } finally {
    await run.cleanup();
  }
}
