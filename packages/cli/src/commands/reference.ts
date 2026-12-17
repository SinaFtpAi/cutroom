import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { runToolBridge } from '@cutwright/nodes';
import { z } from 'zod';

import type { CommandContext, CommandOutcome, ToolBridgeRunner } from '../render.js';
import {
  copyFileAtomically,
  parseNumberFlag,
  readBridgeJson,
  resolveWorkspaceDir,
  runStagedBridgeOperation,
  toolOutputFinding,
  usageFinding,
} from '../render.js';

/**
 * `cutwright reference fetch <url>` and `cutwright reference measure <file>`
 * (task P7.12, feature F-69), backed by the Python `reference` bridge
 * tool. Fetch lands one video with its metadata and thumbnail in the
 * workspace `references/` folder, never inside an edit, and refuses to
 * overwrite; measure reports cut frames, motion energy, audio onsets
 * and label alignment for studying pacing. Outputs cross from the tool
 * as files, so each is parsed with a zod schema at this boundary.
 */

/** Finding code for a workspace or input file that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a reference file that cannot be written. */
const FILE_IO_CODE = 'CR-E8004';

/** Bridge tool directory name of the reference tool. */
const REFERENCE_TOOL = 'reference';
/** Workspace folder fetched references land in, relative to the workspace. */
const REFERENCES_RELATIVE_DIR = 'references';
/** Maximum length of a `--name` file stem, matching the Python tool. */
const MAX_NAME_LENGTH = 120;
/** Safe file-stem pattern, matching the Python tool's `safe_name`. */
const SAFE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The record a fetch writes next to the downloaded files (basenames only). */
const ReferenceRecordSchema = z.strictObject({
  url: z.string().min(1),
  name: z.string().min(1),
  video: z.string().min(1),
  metadata: z.string().nullable(),
  thumbnail: z.string().nullable(),
});

/** Inferred reference-record type. */
type ReferenceRecord = z.infer<typeof ReferenceRecordSchema>;

/** One measured shot cut in the measure report. */
const CutSchema = z.strictObject({
  frame: z.number().int().nonnegative(),
  time: z.number(),
});

/** One motion-energy sample in the measure report. */
const MotionSampleSchema = z.strictObject({
  frame: z.number().int().nonnegative(),
  time: z.number(),
  energy: z.number(),
});

/** One audio onset in the measure report. */
const AudioOnsetSchema = z.strictObject({
  frame: z.number().int().nonnegative(),
  time: z.number(),
  rmsDb: z.number(),
});

/** One manual-label comparison in the measure report. */
const LabelComparisonSchema = z.strictObject({
  label: z.string(),
  expectedTime: z.number(),
  expectedFrame: z.number().int().nonnegative(),
  status: z.string(),
  observedTime: z.number().nullable(),
  observedFrame: z.number().int().nonnegative().nullable(),
  errorFrames: z.number().int().nullable(),
  note: z.string(),
});

/** The whole measure report the Python tool writes to `report.json`. */
const MeasureReportSchema = z.strictObject({
  file: z.string(),
  video: z.strictObject({
    width: z.number().int().nonnegative(),
    height: z.number().int().nonnegative(),
    fps: z.number().nonnegative(),
    duration: z.number().nonnegative(),
    hasAudio: z.boolean(),
  }),
  cuts: z.array(CutSchema),
  motionEnergy: z.array(MotionSampleSchema),
  audioOnsets: z.array(AudioOnsetSchema),
  labels: z.array(LabelComparisonSchema),
  previews: z.array(z.string()),
});

/** Inferred measure-report type. */
type MeasureReport = z.infer<typeof MeasureReportSchema>;

/**
 * The real reference runner, seen through the CLI's minimal bridge
 * shape: the nodes package owns the bridge dependency, this package
 * only names the tool folder and params.
 */
const defaultToolRunner: ToolBridgeRunner = (options) => runToolBridge(options);

/**
 * Parses a `--crop x,y,w,h` value into four whole numbers.
 *
 * @param raw - Flag value as given.
 * @param command - Command name for the envelope.
 * @returns The crop, or the usage finding that refuses the value.
 */
function parseCropFlag(
  raw: string,
  command: string,
): { crop: [number, number, number, number] } | { findings: Finding[] } {
  const parts = raw.split(',').map((part) => part.trim());
  const numbers = parts.map((part) => Number(part));
  const valid =
    parts.length === 4 &&
    parts.every((part) => /^[0-9]+$/.test(part)) &&
    numbers.every((value) => Number.isSafeInteger(value));
  if (!valid) {
    return {
      findings: [
        usageFinding(
          command,
          `Crop '${raw}' is not x,y,width,height whole numbers.`,
          'Pass --crop as four whole numbers, such as --crop 8,8,32,32.',
          { crop: raw },
        ),
      ],
    };
  }
  const [cropX, cropY, cropWidth, cropHeight] = numbers as [number, number, number, number];
  // The Python tool rejects a crop whose width or height is below 1, so
  // refuse it here as a usage error instead of a generic tool failure.
  if (cropWidth < 1 || cropHeight < 1) {
    return {
      findings: [
        usageFinding(
          command,
          `Crop '${raw}' needs a width and height of at least 1.`,
          'Pass --crop with width and height of 1 or more, such as --crop 8,8,32,32.',
          { crop: raw },
        ),
      ],
    };
  }
  return { crop: [cropX, cropY, cropWidth, cropHeight] };
}

/**
 * Runs `cutwright reference fetch <url> [--name <stem>]
 * [--max-height <n>]`: downloads one video with its metadata and
 * thumbnail into the workspace `references/` folder. The tool stages
 * the download; this command refuses to overwrite any landed file and
 * copies each file in only after checking every destination.
 *
 * @param args - Reference link and optional name and height cap.
 * @param context - Run context (cwd, workspace, runner override).
 * @returns The outcome: the landed files, or usage/tool findings.
 */
export async function referenceFetchCommand(
  args: { url: string; name?: string; maxHeight?: string },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'reference fetch';
  const url = args.url.trim();
  let parsedUrl: URL | undefined;
  try {
    parsedUrl = new URL(url);
  } catch {
    parsedUrl = undefined;
  }
  if (
    parsedUrl === undefined ||
    (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
    parsedUrl.host === ''
  ) {
    return {
      command,
      findings: [
        usageFinding(
          command,
          `Reference link '${args.url}' is not an absolute http or https link.`,
          'Pass a link such as cutwright reference fetch https://example.com/reel/ABC123.',
          { url: args.url },
        ),
      ],
    };
  }
  let stem: string | undefined;
  if (args.name !== undefined) {
    stem = args.name.trim();
    if (stem.length > MAX_NAME_LENGTH || !SAFE_NAME_PATTERN.test(stem)) {
      return {
        command,
        findings: [
          usageFinding(
            command,
            `Reference name '${args.name}' cannot be a safe file stem.`,
            'Pass --name with letters, digits, dot, dash or underscore, starting with a letter or digit.',
            { name: args.name },
          ),
        ],
      };
    }
  }
  let maxHeight: number | undefined;
  if (args.maxHeight !== undefined) {
    const parsed = parseNumberFlag(args.maxHeight, '--max-height', command, '720');
    if ('findings' in parsed) {
      return { command, findings: parsed.findings };
    }
    if (!Number.isInteger(parsed.value) || parsed.value < 1) {
      return {
        command,
        findings: [
          usageFinding(
            command,
            `Flag --max-height needs a positive whole number; got '${args.maxHeight}'.`,
            'Pass --max-height with a whole number such as 720 or 1080.',
            { maxHeight: args.maxHeight },
          ),
        ],
      };
    }
    maxHeight = parsed.value;
  }
  const workspaceLoad = resolveWorkspaceDir(context);
  if ('findings' in workspaceLoad) {
    return { command, findings: workspaceLoad.findings };
  }
  const runner = context.toolRunner ?? defaultToolRunner;
  const run = await runStagedBridgeOperation(
    context,
    runner,
    REFERENCE_TOOL,
    'fetch',
    {
      url,
      ...(stem !== undefined ? { name: stem } : {}),
      ...(maxHeight !== undefined ? { maxHeight } : {}),
    },
    {},
    'cutwright-reference-',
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
                  'The reference fetch failed without a finding.',
                  'Read the reference tool log for this command, fix the tool, and run again.',
                  { reason: 'no-finding' },
                ),
              ],
      };
    }
    const videoPath = result.outputs.video;
    const recordPath = result.outputs.record;
    if (videoPath === undefined || recordPath === undefined) {
      return {
        command,
        findings: [
          toolOutputFinding(
            'The reference tool reported success without its video or record.',
            'Read the reference tool log for this command, fix the tool, and run again.',
            { reason: 'missing-output', output: videoPath === undefined ? 'video' : 'record' },
          ),
        ],
      };
    }
    const recordRead = await readBridgeJson(
      recordPath,
      ReferenceRecordSchema,
      REFERENCE_TOOL,
      'record',
    );
    if ('findings' in recordRead) {
      return { command, findings: recordRead.findings };
    }
    const record: ReferenceRecord = recordRead.value;
    // File names are basenames only: a tool (or a hostile record) must
    // never land a file outside the workspace references folder.
    const planned: { outputName: string; fileName: string; sourcePath: string }[] = [
      { outputName: 'video', fileName: basename(record.video), sourcePath: videoPath },
    ];
    for (const outputName of ['metadata', 'thumbnail'] as const) {
      const sourcePath = result.outputs[outputName];
      const recordedName = record[outputName];
      if (sourcePath !== undefined) {
        planned.push({ outputName, fileName: basename(sourcePath), sourcePath });
      } else if (recordedName !== null) {
        // The record promises a file the tool did not hand over: surface
        // it as a tool failure instead of silently landing fewer files.
        return {
          command,
          findings: [
            toolOutputFinding(
              `The reference fetch record names a ${outputName} file the tool did not return.`,
              'Read the reference tool log for this command, fix the tool, and run again.',
              { reason: 'record-output-mismatch', output: outputName },
            ),
          ],
        };
      }
    }
    const referencesDir = join(workspaceLoad.workspaceDir, REFERENCES_RELATIVE_DIR);
    for (const item of planned) {
      const destinationPath = join(referencesDir, item.fileName);
      if (existsSync(destinationPath)) {
        return {
          command,
          findings: [
            finding(FILE_IO_CODE, {
              message: `The reference file ${REFERENCES_RELATIVE_DIR}/${item.fileName} already exists.`,
              hint: 'Choose another --name, or remove the existing file; nothing was downloaded over it.',
              location: { file: destinationPath },
              data: { path: destinationPath, reason: 'reference-exists' },
            }),
          ],
        };
      }
    }
    const created: string[] = [];
    try {
      await mkdir(referencesDir, { recursive: true });
      for (const item of planned) {
        const destinationPath = join(referencesDir, item.fileName);
        await copyFileAtomically(item.sourcePath, destinationPath);
        created.push(destinationPath);
      }
    } catch (error) {
      for (const createdPath of created) {
        await rm(createdPath, { force: true }).catch(() => undefined);
      }
      if (error instanceof CutwrightError) {
        return { command, findings: [error.finding] };
      }
      return {
        command,
        findings: [
          finding(FILE_IO_CODE, {
            message: 'A fetched reference file could not be written into references/.',
            hint: 'Check that the workspace references folder exists, is writable and has enough free space.',
            location: { file: referencesDir },
            data: { path: referencesDir, reason: 'reference-write-failed' },
          }),
        ],
      };
    }
    const landed = (outputName: string): string | null => {
      const item = planned.find((entry) => entry.outputName === outputName);
      return item === undefined ? null : `${REFERENCES_RELATIVE_DIR}/${item.fileName}`;
    };
    const landedVideo = landed('video') ?? '';
    const landedMetadata = landed('metadata');
    const landedThumbnail = landed('thumbnail');
    return {
      command,
      result: {
        url: record.url,
        name: record.name,
        file: landedVideo,
        metadata: landedMetadata,
        thumbnail: landedThumbnail,
      },
      findings: [],
      humanLines: [
        `Downloaded ${landedVideo}`,
        ...(landedMetadata === null ? [] : [`Metadata: ${landedMetadata}`]),
        ...(landedThumbnail === null ? [] : [`Thumbnail: ${landedThumbnail}`]),
      ],
    };
  } finally {
    await run.cleanup();
  }
}

/**
 * Runs `cutwright reference measure <file> [--labels <file>]
 * [--crop x,y,w,h] [--scene-threshold <n>] [--onset-db <n>]
 * [--window <n>] [--previews <dir>]`: measures cut timing, motion
 * energy, audio onsets and label alignment of one local video for
 * studying pacing. Preview stills land in `--previews` when given.
 *
 * @param args - Video file and optional measure flags.
 * @param context - Run context (cwd, workspace, runner override).
 * @returns The outcome: the measure report, or usage/tool findings.
 */
export async function referenceMeasureCommand(
  args: {
    file: string;
    labels?: string;
    crop?: string;
    sceneThreshold?: string;
    onsetDb?: string;
    windowSeconds?: string;
    previews?: string;
  },
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'reference measure';
  if (args.file.trim() === '') {
    return {
      command,
      findings: [
        usageFinding(
          command,
          'Measure file is empty.',
          'Pass a video file, such as cutwright reference measure refs/reel.mp4.',
          { file: args.file },
        ),
      ],
    };
  }
  const videoPath = resolve(context.cwd, args.file);
  if (!existsSync(videoPath)) {
    // The video is the command's one positional argument, so a missing
    // file is a malformed command line (exit 2) as well as a missing
    // path; the path finding stays for scripts that match codes.
    return {
      command,
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `Video file was not found: ${videoPath}.`,
          hint: 'Pass a video file that exists, such as one fetched into references/.',
          location: { file: videoPath },
          data: { path: videoPath, reason: 'video-missing' },
        }),
      ],
      exitCode: 2,
    };
  }
  const inputs: Record<string, string> = { video: videoPath };
  if (args.labels !== undefined) {
    const labelsPath = resolve(context.cwd, args.labels);
    if (!existsSync(labelsPath)) {
      return {
        command,
        findings: [
          finding(PATH_NOT_FOUND_CODE, {
            message: `Labels file was not found: ${labelsPath}.`,
            hint: 'Pass a labels file that exists, or drop --labels to measure without labels.',
            location: { file: labelsPath },
            data: { path: labelsPath, reason: 'labels-missing' },
          }),
        ],
      };
    }
    inputs.labels = labelsPath;
  }
  const params: Record<string, unknown> = {};
  if (args.crop !== undefined) {
    const parsedCrop = parseCropFlag(args.crop, command);
    if ('findings' in parsedCrop) {
      return { command, findings: parsedCrop.findings };
    }
    params.crop = [...parsedCrop.crop];
  }
  const numberFlags: [string | undefined, string, string, string][] = [
    [args.sceneThreshold, '--scene-threshold', 'sceneThreshold', '0.3'],
    [args.onsetDb, '--onset-db', 'onsetDb', '-40'],
    [args.windowSeconds, '--window', 'windowSeconds', '0.06'],
  ];
  for (const [raw, flagName, paramName, example] of numberFlags) {
    if (raw === undefined) {
      continue;
    }
    const parsed = parseNumberFlag(raw, flagName, command, example);
    if ('findings' in parsed) {
      return { command, findings: parsed.findings };
    }
    // Mirror the Python model bounds here, so an out-of-range value is
    // a usage error (CR-E8001, exit 2), not a generic tool failure.
    if (flagName === '--scene-threshold' && (parsed.value < 0 || parsed.value > 1)) {
      return {
        command,
        findings: [
          usageFinding(
            command,
            `Flag --scene-threshold needs a number from 0 to 1; got '${raw}'.`,
            'Pass --scene-threshold with a number from 0 to 1, such as --scene-threshold 0.3.',
            { sceneThreshold: raw },
          ),
        ],
      };
    }
    if (flagName === '--window' && parsed.value <= 0) {
      return {
        command,
        findings: [
          usageFinding(
            command,
            `Flag --window needs a positive number; got '${raw}'.`,
            'Pass --window with seconds above 0, such as --window 0.06.',
            { windowSeconds: raw },
          ),
        ],
      };
    }
    params[paramName] = parsed.value;
  }
  params.previews = args.previews !== undefined;
  const runner = context.toolRunner ?? defaultToolRunner;
  const run = await runStagedBridgeOperation(
    context,
    runner,
    REFERENCE_TOOL,
    'measure',
    params,
    inputs,
    'cutwright-reference-',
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
                  'The reference measure failed without a finding.',
                  'Read the reference tool log for this command, fix the tool, and run again.',
                  { reason: 'no-finding' },
                ),
              ],
      };
    }
    const reportPath = result.outputs.report;
    if (reportPath === undefined) {
      return {
        command,
        findings: [
          toolOutputFinding(
            'The reference tool reported success without a report file.',
            'Read the reference tool log for this command, fix the tool, and run again.',
            { reason: 'missing-output', output: 'report' },
          ),
        ],
      };
    }
    const reportRead = await readBridgeJson(
      reportPath,
      MeasureReportSchema,
      REFERENCE_TOOL,
      'report',
    );
    if ('findings' in reportRead) {
      return { command, findings: reportRead.findings };
    }
    const report: MeasureReport = reportRead.value;
    if (args.previews !== undefined && report.previews.length > 0) {
      const previewsSourceDir = result.outputs.previewsDir;
      if (previewsSourceDir === undefined) {
        return {
          command,
          findings: [
            toolOutputFinding(
              'The reference tool reported previews without a previews folder.',
              'Read the reference tool log for this command, fix the tool, and run again.',
              { reason: 'missing-output', output: 'previewsDir' },
            ),
          ],
        };
      }
      const previewsDir = resolve(context.cwd, args.previews);
      try {
        await mkdir(previewsDir, { recursive: true });
        for (const previewName of report.previews) {
          await copyFileAtomically(
            join(previewsSourceDir, basename(previewName)),
            join(previewsDir, basename(previewName)),
          );
        }
      } catch {
        return {
          command,
          findings: [
            finding(FILE_IO_CODE, {
              message: 'A preview still could not be written into the previews folder.',
              hint: 'Check that the previews folder is writable and has enough free space.',
              location: { file: previewsDir },
              data: { path: previewsDir, reason: 'previews-write-failed' },
            }),
          ],
        };
      }
    }
    return {
      command,
      result: report,
      findings: [],
      humanLines: [
        ...report.cuts.map((cut) => `Cut at frame ${String(cut.frame)} (${cut.time.toFixed(3)}s)`),
        `Motion samples: ${String(report.motionEnergy.length)}` +
          ` | Audio onsets: ${String(report.audioOnsets.length)}` +
          ` | Labels: ${String(report.labels.length)}`,
      ],
    };
  } finally {
    await run.cleanup();
  }
}
