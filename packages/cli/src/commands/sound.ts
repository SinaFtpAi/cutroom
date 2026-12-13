import { existsSync } from 'node:fs';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { buildCreditsText, hashFileSha256, runOpenverseBridge } from '@cutroom/nodes';
import { z } from 'zod';

import type {
  CommandContext,
  CommandOutcome,
  SoundBridgeOptions,
  SoundBridgeResult,
  SoundBridgeRunner,
} from '../render.js';
import { findWorkspace } from './preset.js';

/**
 * `cutroom sound search "<query>" [--licence cc0,by]` and
 * `cutroom sound fetch <id>` (task P6.10, feature F-59), backed by the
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
/** Finding code for a tool run that produced no usable output. */
const PROCESS_CODE = 'CR-E2001';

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
 * Builds the process finding for a tool success that carried no usable
 * output file: the tool ran, so the fix belongs to the tool or its log,
 * not to the user's words.
 *
 * @param message - One sentence naming what is missing.
 * @param data - Machine-readable details attached to the finding.
 * @returns The finding.
 */
function toolOutputFinding(message: string, data: Record<string, unknown>): Finding {
  return finding(PROCESS_CODE, {
    message,
    hint: 'Read the openverse tool log for this command, fix the tool, and run again.',
    data,
  });
}

/**
 * Runs one Openverse operation in a fresh staging folder and reads its
 * result before the staging folder is removed. A thrown
 * `CutroomError` from the runner (a crash, a timeout) becomes its
 * finding; any other throw becomes a generic process finding, because
 * raw exception text must not reach the envelope.
 *
 * @param context - Run context carrying the runner override and signal.
 * @param operation - Bridge operation, such as `search`.
 * @param params - Operation params the tool's model validates.
 * @param inputs - Input files by port name (a saved search for fetch).
 * @returns The bridge result, or the findings that stopped the call.
 */
async function runSoundOperation(
  context: CommandContext,
  operation: string,
  params: Record<string, unknown>,
  inputs: Record<string, string>,
): Promise<{ result: SoundBridgeResult; cleanup: () => Promise<void> } | { findings: Finding[] }> {
  let stagingDir: string;
  try {
    stagingDir = await mkdtemp(join(tmpdir(), 'cutroom-sound-'));
  } catch {
    return {
      findings: [
        toolOutputFinding('Could not create a staging folder for the sound request.', {
          operation,
          reason: 'staging-unwritable',
        }),
      ],
    };
  }
  const cleanup = async (): Promise<void> => {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  };
  const outDir = join(stagingDir, 'out');
  const tmpDir = join(stagingDir, 'tmp');
  const runner = context.soundRunner ?? defaultSoundRunner;
  try {
    await mkdir(outDir, { recursive: true });
    await mkdir(tmpDir, { recursive: true });
    const result = await runner({
      tool: SOUND_TOOL,
      operation,
      params,
      inputs,
      outDir,
      tmpDir,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    });
    return { result, cleanup };
  } catch (error) {
    await cleanup();
    if (error instanceof CutroomError) {
      return { findings: [error.finding] };
    }
    return {
      findings: [
        toolOutputFinding(`The openverse ${operation} operation failed to run.`, {
          operation,
          reason: 'runner-threw',
        }),
      ],
    };
  }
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
 * Runs `cutroom sound search "<query>" [--licence cc0,by]`: asks the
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
          hint: 'Pass words to search for, such as cutroom sound search whoosh.',
          data: { query: args.query },
        }),
      ],
    };
  }
  const parsedLicences = parseLicences(args.licence, command);
  if ('findings' in parsedLicences) {
    return { command, findings: parsedLicences.findings };
  }
  const run = await runSoundOperation(
    context,
    'search',
    { query, licences: parsedLicences.licences, limit: SEARCH_LIMIT },
    {},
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
                toolOutputFinding('The openverse search failed without a finding.', {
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
          toolOutputFinding('The openverse tool reported success without a hits file.', {
            reason: 'missing-output',
            output: 'hits',
          }),
        ],
      };
    }
    let hits: SoundHit[];
    try {
      const parsedHits: unknown = JSON.parse(await readFile(hitsPath, 'utf8')) as unknown;
      const validated = SoundHitsFileSchema.safeParse(parsedHits);
      if (!validated.success) {
        return {
          command,
          findings: [
            toolOutputFinding('The openverse hits file is not a list of search hits.', {
              reason: 'invalid-hits-file',
              path: hitsPath,
            }),
          ],
        };
      }
      hits = validated.data;
    } catch {
      return {
        command,
        findings: [
          toolOutputFinding('The openverse hits file could not be read.', {
            reason: 'hits-unreadable',
            path: hitsPath,
          }),
        ],
      };
    }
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
 * Reads and validates one JSON output file of a sound operation. A
 * missing or malformed file is a tool failure, never a user error:
 * the message names the output so the tool log has somewhere to go.
 *
 * @param path - Absolute output file path from the bridge result.
 * @param schema - Boundary schema the parsed JSON must satisfy.
 * @param outputName - Output port name for messages, such as `record`.
 * @returns The parsed value, or the finding that stops the command.
 */
async function readToolJson<T>(
  path: string,
  schema: z.ZodType<T>,
  outputName: string,
): Promise<{ value: T } | { findings: Finding[] }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch {
    return {
      findings: [
        toolOutputFinding(`The openverse ${outputName} output could not be read.`, {
          reason: 'output-unreadable',
          output: outputName,
          path,
        }),
      ],
    };
  }
  const validated = schema.safeParse(parsed);
  if (!validated.success) {
    return {
      findings: [
        toolOutputFinding(`The openverse ${outputName} output is malformed.`, {
          reason: 'output-malformed',
          output: outputName,
          path,
        }),
      ],
    };
  }
  return { value: validated.data };
}

/**
 * Runs `cutroom sound fetch <id> [--licence cc0,by] [--from <file>]`:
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
          hint: 'Pass a recording id from cutroom sound search, such as cutroom sound fetch <id>.',
          data: { id: args.id },
        }),
      ],
    };
  }
  const parsedLicences = parseLicences(args.licence, command);
  if ('findings' in parsedLicences) {
    return { command, findings: parsedLicences.findings };
  }
  const explicitDir =
    context.workspaceDir === undefined ? undefined : resolve(context.cwd, context.workspaceDir);
  const workspaceLoad = findWorkspace(context.cwd, explicitDir, context.env);
  if (!workspaceLoad.ok) {
    return { command, findings: workspaceLoad.findings };
  }
  const { workspace } = workspaceLoad;
  let inputs: Record<string, string> = {};
  if (args.from !== undefined) {
    const fromPath = resolve(context.cwd, args.from);
    if (!existsSync(fromPath)) {
      return {
        command,
        findings: [
          finding(PATH_NOT_FOUND_CODE, {
            message: `Saved search results file was not found: ${fromPath}.`,
            hint: 'Save a search result first with cutroom sound search, then pass --from <file>.',
            location: { file: fromPath },
            data: { path: fromPath, reason: 'from-file-missing' },
          }),
        ],
      };
    }
    inputs = { hits: fromPath };
  }
  const run = await runSoundOperation(
    context,
    'fetch',
    { id, licences: parsedLicences.licences },
    inputs,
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
                toolOutputFinding('The openverse fetch failed without a finding.', {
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
          toolOutputFinding('The openverse tool reported success without its file or record.', {
            reason: 'missing-output',
            output: filePath === undefined ? 'file' : 'record',
          }),
        ],
      };
    }
    const recordRead = await readToolJson(recordPath, SourceRecordSchema, 'record');
    if ('findings' in recordRead) {
      return { command, findings: recordRead.findings };
    }
    const record: SourceRecord = recordRead.value;
    // The library name is the record file name's basename only: a tool
    // (or a hostile record) must never land a file outside sound/sfx.
    const fileName = basename(record.path);
    const libraryDir = join(workspace.dir, LIBRARY_RELATIVE_DIR);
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
        // Copy to a temp sibling first and rename into place, so an
        // interrupted fetch never leaves a partial file in the library.
        await mkdir(libraryDir, { recursive: true });
        const tempPath = join(libraryDir, `.${fileName}.tmp-${String(process.pid)}`);
        try {
          await copyFile(filePath, tempPath);
          await rename(tempPath, destinationPath);
          createdDestination = true;
        } finally {
          await rm(tempPath, { force: true }).catch(() => undefined);
        }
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
      if (error instanceof CutroomError) {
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
