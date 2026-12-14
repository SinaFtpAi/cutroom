import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

import { finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { runToolBridge } from '@cutroom/nodes';
import { z } from 'zod';

import type { CommandContext, CommandOutcome, ToolBridgeRunner } from '../render.js';
import {
  copyFileAtomically,
  readBridgeJson,
  resolveWorkspaceDir,
  runStagedBridgeOperation,
  toolOutputFinding,
} from '../render.js';

/**
 * `cutroom broll index <folders>` and `cutroom broll search "<query>"`
 * (task P7.12, feature F-69), backed by the Python `broll` bridge tool.
 * Index scans the given folders read-only and saves the rights-cleared
 * library to `<workspace>/.cutroom/broll-index.json`; search is
 * read-only, returns only rights-cleared candidates with their licence,
 * and lists media excluded for missing rights, so an item without rights
 * can never be added to an edit (feature F-59). Tool outputs cross as
 * JSON files, so each is validated with a zod schema at this boundary.
 */

/** Finding code for a malformed command line (exit 2 through the envelope). */
const USAGE_CODE = 'CR-E8001';
/** Finding code for a workspace, folder or file that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for an index file that cannot be written. */
const FILE_IO_CODE = 'CR-E8004';

/** Bridge tool directory name of the broll tool. */
const BROLL_TOOL = 'broll';
/** Workspace folder holding machine files, relative to the workspace. */
const CUTROOM_RELATIVE_DIR = '.cutroom';
/** Saved library file name inside the workspace `.cutroom` folder. */
const INDEX_FILE_NAME = 'broll-index.json';
/** Saved library path as written in results and messages. */
const INDEX_DISPLAY_PATH = `${CUTROOM_RELATIVE_DIR}/${INDEX_FILE_NAME}`;

/** One rights-cleared asset as the index document holds it. */
const IndexedAssetSchema = z.strictObject({
  path: z.string().min(1),
  root: z.string().min(1),
  license: z.string().min(1),
  source: z.string(),
  tags: z.array(z.string()),
  description: z.string(),
  duration: z.number().nonnegative().nullable(),
});

/** One media file the index excluded, with its reason. */
const ExcludedItemSchema = z.strictObject({
  path: z.string().min(1),
  reason: z.string().min(1),
});

/** The index document the Python tool writes to `index.json`. */
const BrollIndexSchema = z.strictObject({
  tool: z.string().min(1),
  toolVersion: z.string().min(1),
  roots: z.array(z.string()),
  indexedCount: z.number().int().nonnegative(),
  excluded: z.array(ExcludedItemSchema),
  assets: z.array(IndexedAssetSchema),
});

/** Inferred index-document type. */
type BrollIndex = z.infer<typeof BrollIndexSchema>;

/** One search candidate with its licence and trim window. */
const CandidateSchema = z.strictObject({
  path: z.string().min(1),
  score: z.number(),
  matchedTerms: z.array(z.string()),
  trimStart: z.number().nonnegative(),
  trimEnd: z.number().nonnegative(),
  license: z.string().min(1),
  source: z.string(),
  tags: z.array(z.string()),
  description: z.string(),
  duration: z.number().nonnegative().nullable(),
});

/** The search document the Python tool writes to `search.json`. */
const BrollSearchSchema = z.strictObject({
  query: z.string(),
  indexedCount: z.number().int().nonnegative(),
  excluded: z.array(ExcludedItemSchema),
  candidates: z.array(CandidateSchema),
});

/** Inferred search-document type. */
type BrollSearch = z.infer<typeof BrollSearchSchema>;

/**
 * The real broll runner, seen through the CLI's minimal bridge shape:
 * the nodes package owns the bridge dependency, this package only names
 * the tool folder and params.
 */
const defaultToolRunner: ToolBridgeRunner = (options) => runToolBridge(options);

/**
 * Builds one usage finding for a flag value the command refuses.
 *
 * @param command - Command name for the envelope, such as `broll search`.
 * @param message - One sentence saying what is wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The finding.
 */
function usageFinding(
  command: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): Finding {
  return finding(USAGE_CODE, { message, hint, data: { ...data, command } });
}

/**
 * Resolves one folder argument against the working directory and checks
 * that it is an existing folder, so a typo fails before the tool scans.
 *
 * @param folder - Folder as given on the command line.
 * @param context - Run context (cwd for relative paths).
 * @param command - Command name for the envelope.
 * @returns The absolute folder, or the findings that refuse the run.
 */
function resolveFolder(
  folder: string,
  context: CommandContext,
  command: string,
): { folderDir: string } | { findings: Finding[] } {
  const trimmed = folder.trim();
  if (trimmed === '') {
    return {
      findings: [
        usageFinding(command, 'B-roll folder is empty.', 'Pass a folder that holds media files.', {
          folder,
        }),
      ],
    };
  }
  const folderDir = resolve(context.cwd, trimmed);
  if (!existsSync(folderDir)) {
    return {
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `B-roll folder was not found: ${folderDir}.`,
          hint: 'Pass a folder that exists, such as cutroom broll index library.',
          location: { file: folderDir },
          data: { path: folderDir, reason: 'folder-missing' },
        }),
      ],
    };
  }
  return { folderDir };
}

/**
 * Parses one numeric flag value, refusing empty, non-finite or negative
 * text.
 *
 * @param raw - Flag value as given.
 * @param flagName - Flag spelling for messages, such as `--top`.
 * @param command - Command name for the envelope.
 * @returns The number, or the usage finding that refuses the value.
 */
function parseNumberFlag(
  raw: string,
  flagName: string,
  command: string,
): { value: number } | { findings: Finding[] } {
  const value = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(value) || value < 0) {
    return {
      findings: [
        usageFinding(
          command,
          `Flag ${flagName} needs a number; got '${raw}'.`,
          `Pass ${flagName} with a number, such as ${flagName} 3.`,
          { flag: flagName, value: raw },
        ),
      ],
    };
  }
  return { value };
}

/**
 * Saves one validated index document into the workspace `.cutroom`
 * folder by temp sibling and rename, so an interrupted write never
 * leaves a half-written index under its final name.
 *
 * @param sourcePath - Staged `index.json` from the tool output folder.
 * @param workspaceDir - Workspace root the `.cutroom` folder sits under.
 * @returns The absolute saved index path, or the finding that stops the command.
 */
async function saveIndex(
  sourcePath: string,
  workspaceDir: string,
): Promise<{ indexPath: string } | { findings: Finding[] }> {
  const cutroomDir = join(workspaceDir, CUTROOM_RELATIVE_DIR);
  const indexPath = join(cutroomDir, INDEX_FILE_NAME);
  try {
    await mkdir(cutroomDir, { recursive: true });
    await copyFileAtomically(sourcePath, indexPath);
  } catch {
    return {
      findings: [
        finding(FILE_IO_CODE, {
          message: `The B-roll index could not be written to ${INDEX_DISPLAY_PATH}.`,
          hint: 'Check that the workspace folder is writable and has enough free space.',
          location: { file: indexPath },
          data: { path: indexPath, reason: 'index-write-failed' },
        }),
      ],
    };
  }
  return { indexPath };
}

/**
 * Runs `cutroom broll index <folders>`: scans the given folders
 * read-only, keeps only media with a rights sidecar, and saves the
 * library with every excluded file and reason in the workspace.
 *
 * @param args - Folders to scan.
 * @param context - Run context (cwd, workspace, runner override).
 * @returns The outcome: the saved index counts, or usage/tool findings.
 */
export async function brollIndexCommand(
  args: { folders: readonly string[] },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'broll index';
  if (args.folders.length === 0) {
    return {
      command,
      findings: [
        usageFinding(
          command,
          'B-roll index needs at least one folder.',
          'Pass one or more folders, such as cutroom broll index library assets.',
          { folders: [] },
        ),
      ],
    };
  }
  const roots: string[] = [];
  for (const folder of args.folders) {
    const resolved = resolveFolder(folder, context, command);
    if ('findings' in resolved) {
      return { command, findings: resolved.findings };
    }
    roots.push(resolved.folderDir);
  }
  const workspaceLoad = resolveWorkspaceDir(context);
  if ('findings' in workspaceLoad) {
    return { command, findings: workspaceLoad.findings };
  }
  const runner = context.toolRunner ?? defaultToolRunner;
  const run = await runStagedBridgeOperation(
    context,
    runner,
    BROLL_TOOL,
    'index',
    { roots },
    {},
    'cutroom-broll-',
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
                toolOutputFinding(
                  'The broll index failed without a finding.',
                  'Read the broll tool log for this command, fix the tool, and run again.',
                  { reason: 'no-finding' },
                ),
              ],
      };
    }
    const sourcePath = result.outputs.index;
    if (sourcePath === undefined) {
      return {
        command,
        findings: [
          toolOutputFinding(
            'The broll tool reported success without an index file.',
            'Read the broll tool log for this command, fix the tool, and run again.',
            { reason: 'missing-output', output: 'index' },
          ),
        ],
      };
    }
    const indexRead = await readBridgeJson(sourcePath, BrollIndexSchema, BROLL_TOOL, 'index');
    if ('findings' in indexRead) {
      return { command, findings: indexRead.findings };
    }
    const index: BrollIndex = indexRead.value;
    const saved = await saveIndex(sourcePath, workspaceLoad.workspaceDir);
    if ('findings' in saved) {
      return { command, findings: saved.findings };
    }
    return {
      command,
      result: {
        indexFile: INDEX_DISPLAY_PATH,
        indexedCount: index.indexedCount,
        excludedCount: index.excluded.length,
      },
      findings: [],
      humanLines: [
        `Indexed ${String(index.indexedCount)} rights-cleared assets from ` +
          `${String(roots.length)} ${roots.length === 1 ? 'folder' : 'folders'} into ${INDEX_DISPLAY_PATH}.`,
        `Excluded ${String(index.excluded.length)} media files without cleared rights.`,
      ],
    };
  } finally {
    await run.cleanup();
  }
}

/**
 * Runs `cutroom broll search "<query>" [--folder <dir>]... [--top <n>]
 * [--duration <seconds>]`: ranks rights-cleared media for the query,
 * either over folders given now or over the saved workspace index. The
 * search never writes media and never returns an item without rights.
 *
 * @param args - Query, optional folders, candidate count and trim length.
 * @param context - Run context (cwd, workspace, runner override).
 * @returns The outcome: candidates with licences and exclusions, or findings.
 */
export async function brollSearchCommand(
  args: {
    query: string;
    folders?: readonly string[];
    top?: string;
    duration?: string;
  },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'broll search';
  const query = args.query.trim();
  if (query === '') {
    return {
      command,
      findings: [
        usageFinding(
          command,
          'B-roll search query is empty.',
          'Pass words to search for, such as cutroom broll search "typing keyboard".',
          { query: args.query },
        ),
      ],
    };
  }
  const roots: string[] = [];
  for (const folder of args.folders ?? []) {
    const resolved = resolveFolder(folder, context, command);
    if ('findings' in resolved) {
      return { command, findings: resolved.findings };
    }
    roots.push(resolved.folderDir);
  }
  const params: Record<string, unknown> = { query, roots };
  if (args.top !== undefined) {
    const parsedTop = parseNumberFlag(args.top, '--top', command);
    if ('findings' in parsedTop) {
      return { command, findings: parsedTop.findings };
    }
    if (!Number.isInteger(parsedTop.value) || parsedTop.value < 1) {
      return {
        command,
        findings: [
          usageFinding(
            command,
            `Flag --top needs a positive whole number; got '${args.top}'.`,
            'Pass --top with a whole number such as 3.',
            { top: args.top },
          ),
        ],
      };
    }
    params.topK = parsedTop.value;
  }
  if (args.duration !== undefined) {
    const parsedDuration = parseNumberFlag(args.duration, '--duration', command);
    if ('findings' in parsedDuration) {
      return { command, findings: parsedDuration.findings };
    }
    if (parsedDuration.value <= 0) {
      return {
        command,
        findings: [
          usageFinding(
            command,
            `Flag --duration needs a positive number; got '${args.duration}'.`,
            'Pass --duration with seconds such as 3.',
            { duration: args.duration },
          ),
        ],
      };
    }
    params.desiredDurationSeconds = parsedDuration.value;
  }
  const inputs: Record<string, string> = {};
  if (roots.length === 0) {
    // No folders: search the saved library, and name the missing index
    // as a path problem rather than a tool failure.
    const workspaceLoad = resolveWorkspaceDir(context);
    if ('findings' in workspaceLoad) {
      return { command, findings: workspaceLoad.findings };
    }
    const indexPath = join(workspaceLoad.workspaceDir, CUTROOM_RELATIVE_DIR, INDEX_FILE_NAME);
    if (!existsSync(indexPath)) {
      return {
        command,
        findings: [
          finding(PATH_NOT_FOUND_CODE, {
            message: `No saved B-roll index at ${indexPath}.`,
            hint: `Run cutroom broll index <folders> first, then run search again.`,
            location: { file: indexPath },
            data: { path: indexPath, reason: 'index-missing' },
          }),
        ],
      };
    }
    inputs.index = indexPath;
  }
  const runner = context.toolRunner ?? defaultToolRunner;
  const run = await runStagedBridgeOperation(
    context,
    runner,
    BROLL_TOOL,
    'search',
    params,
    inputs,
    'cutroom-broll-',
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
                toolOutputFinding(
                  'The broll search failed without a finding.',
                  'Read the broll tool log for this command, fix the tool, and run again.',
                  { reason: 'no-finding' },
                ),
              ],
      };
    }
    const resultsPath = result.outputs.results;
    if (resultsPath === undefined) {
      return {
        command,
        findings: [
          toolOutputFinding(
            'The broll tool reported success without a results file.',
            'Read the broll tool log for this command, fix the tool, and run again.',
            { reason: 'missing-output', output: 'results' },
          ),
        ],
      };
    }
    const searchRead = await readBridgeJson(
      resultsPath,
      BrollSearchSchema,
      BROLL_TOOL,
      'search results',
    );
    if ('findings' in searchRead) {
      return { command, findings: searchRead.findings };
    }
    const search: BrollSearch = searchRead.value;
    return {
      command,
      result: {
        query: search.query,
        indexedCount: search.indexedCount,
        candidates: search.candidates,
        excluded: search.excluded,
      },
      findings: [],
      humanLines: [
        ...search.candidates.map(
          (candidate) =>
            `${basename(candidate.path)} (${candidate.license}) ` +
            `score ${String(candidate.score)} trim ${String(candidate.trimEnd)}s`,
        ),
        ...(search.candidates.length === 0 ? ['No rights-cleared match for this query.'] : []),
        ...search.excluded.map((item) => `Excluded ${basename(item.path)}: ${item.reason}`),
      ],
    };
  } finally {
    await run.cleanup();
  }
}
